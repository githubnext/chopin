import { z } from "zod";
import { capabilities, ExperimentError, limits, sourceSchema } from "@chopin/experiment";
import { publicInvestigation } from "@chopin/experiment/records";
import type { Investigation, InvestigationProvenance } from "@chopin/experiment/records";
import type { HostedAuth } from "../auth/routes";
import { AdmissionDenied } from "../auth/admission";
import { ownOrigin } from "../auth/config";
import { MachineCutoffError, MachineError } from "../auth/machines";
import type {
	GitHubInstallation,
	GitHubTokenGrant,
	InstallationPage,
	Repository,
	RepositoryPage,
} from "../github/client";
import { machineUser } from "../storage/model";
import type { ChannelRecord, StoredMachine } from "../storage/model";
import type { AuthenticatedSession } from "../auth/session";
import type { Router } from "../http/router";
import { canonical as canonicalReport } from "../mcp/create";
import { parse } from "@chopin/dialect";
import {
	AGENT_KINDS,
	AGENT_MEMORY_RESERVE_MIB,
	AGENT_SIZES,
	agentSizeFits,
	BUILDS_MAX,
	CONNECTOR_AGENT_HEADER,
	CONNECTOR_AGENT_VERSION_HEADER,
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_DRAINING_HEADER,
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_HOST_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
	CONNECTOR_PLANNER_HEADER,
	CONNECTOR_PLATFORM_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_SERVICE_HEADER,
	CONNECTOR_STORE_PROBLEM_HEADER,
	CONNECTOR_UPDATE_REQUIRED,
	CONNECTOR_VERSION_HEADER,
	limitRanges,
	limitsFit,
	MIB_PER_GIB,
	parseCapabilities,
	parseResourcesReport,
	parseSandboxReport,
	POOL_CHOICE,
	runsAgentsApart,
	SANDBOX_TEXT_LIMIT,
} from "@chopin/protocol/connector";
import type { Session } from "@chopin/protocol";
import type {
	PlannerAssignment,
	PlannerControl,
	ResourceLimits,
	ResourcesReport,
} from "@chopin/protocol/connector";
import { chopinWords } from "@chopin/protocol/agent-failure";
import { NO_CAPABLE } from "../tasks/build-reasons";
import { classifyIncoming } from "../incoming-reasons";
import { textOutput } from "../chat/activity";
import {
	checkedHow,
	isStartFailureKind,
	startFailureKind,
	startFailureSaid,
} from "@chopin/protocol/planner-start";
import { documentsPath } from "@chopin/protocol/document-url";
import { documentUrl } from "../channels/document-url";
import { isChannelId } from "../channels/id";
import type { PlannerAttachments } from "../harness/remote/attachments";
import { attachedLink } from "../harness/remote/registry";
import { PLANNER_CREDENTIAL_KEPT_MS, signedOut } from "../harness/remote/machine-planners";
import type { MachinePlanners } from "../harness/remote/machine-planners";
import {
	ANY_REPOSITORY_PROTOCOL,
	checkoutOf,
	connectionOwner,
	Connections,
	isPool,
	NVX_PROTOCOL,
	NVX_RELEASE,
	POOL_LOGIN,
	POOL_OWNER,
	serves,
	takesGuests,
} from "./connections";
import { under } from "./fair-share";
import type { Caps } from "./fair-share";
import { launchRepository, withRepositoryReader } from "./launch-reader";
import {
	AttestationRefused,
	attestedMachine,
	TenantKeys,
	virtualMachine,
} from "./pool-attestation";
import { checkedNeeds, lacking, poolNeeds } from "./needs";
import { plannerItem, PoolQueue } from "./pool-queue";
import type { PoolItem } from "./pool-queue";
import { launchGitHubToken, machineGitHubToken, refuseUnadmitted } from "./machine-github";
import type { Admitted, GitHubIdentity, LaunchRun, PlannerHolder } from "./machine-github";
import { issuedTokens } from "./issued-tokens";
import { credentialDigest, liveMcpLaunch, liveRun, McpTokens, mintMcpToken } from "./mcp-token";
import { AiCredentialError } from "../ai/credentials";
import { AiLaunchRefused, handOut, RUN_AI_LAUNCH_MS } from "../ai/launches";
import { AI_ACCOUNT_UNCHECKED_RUN, NO_AI_ACCOUNT_RUN } from "@chopin/protocol/ai-credentials";
import type { AiCredentials } from "../ai/credentials";
import type { HostedCaller } from "../mcp/hosted";
import type { GitHubApp } from "../github/app";
import type { About, Connection } from "./connections";
import type { Source } from "@chopin/experiment";
import type { BuildRequest, PlanSource } from "@chopin/protocol/implementation";
import { PairingKeys } from "./pairing-keys";
import { REPOSITORY_LOGIN } from "../machine-store/names";
import { MachineStoreRefusal } from "../machine-store/server";
import { StorageError } from "../storage/errors";
import type { MachineStores } from "../machine-store/service";
import type { RepositoryLaunch, RepositoryStores } from "../machine-store/repositories";
import {
	MACHINE_STORE_REASON_LIMIT,
	type MachineStoreStatus,
} from "@chopin/protocol/machine-store";
import { Experiments, fail } from "./service";
import { datasetCsv } from "./export";
import { investigationSummary } from "./document";
import { ARCHIVED, implementationSchemas } from "../tasks/connector";
import type { ImplementationConnector } from "../tasks/connector";
import { connectorSchemas } from "./mcp-schema";
import type { Lease } from "../storage/model";
import { createHash, randomBytes } from "node:crypto";
import { GitHubError } from "../github/client";
import { imagePath } from "../images/format";
import { MACHINES_PATH } from "../http/machines-path";
import { MAX_IMAGE_REQUEST_BYTES, prepareImage } from "../mcp/image";
import { spikeReport, spikeSubmissionSchema } from "./spikes";

export type ExperimentRuntime = ReturnType<typeof registerExperimentRoutes>;
type Options = {
	/** People's AI credentials, from which a run on a paired machine is handed stand-ins. */
	ai?: () => AiCredentials | undefined;
	machineStores?: MachineStores;
	/** Launches' logins to their repositories' databases; set with the machine store. */
	repositoryStores?: RepositoryStores;
	implementations?: () => ImplementationConnector | undefined;
	lease: () => Lease;
	context: (id: string) => Promise<{ source: string; revision: number } | undefined>;
	changed: (id: string) => void;
	canMutate?: (id: string) => Promise<boolean>;
	/**
	 * One of an owner's paired machines connected for a repository, or for every repository they
	 * can push to (undefined).
	 */
	connected?: (repositoryId: string | undefined, owner: string) => void;
	place?: (
		documentId: string,
		experiment: string,
		view: string,
		decision: string,
		remove: boolean,
	) => Promise<void>;
	/** The chopin release this server recommends, which `chopin update` installs by default. */
	connectorVersion?: string;
	/** Planner credentials for paired machines; set only under HARNESS=remote with AGENT on. */
	planners?: MachinePlanners;
	/** The Entra tenant's signing keys pool machines' attestations are checked with; read from it unless given. */
	tenantKeys?: Pick<TenantKeys, "key">;
	/** The GitHub App acting as itself, when the server has its key: it mints machines' tokens. */
	app?: GitHubApp;
	/** Who holds each document's Planner under HARNESS=remote, which a chosen machine's backend joins. */
	attachments?: () => PlannerAttachments | undefined;
	/** A person chose a machine for a document, or went back to automatic. */
	chosen?: (documentId: string, userId: string) => void;
	/** Whether someone has a document open in Chopin now, or one of its children. */
	documentOpen?: (documentId: string) => boolean;
	/** Who may start a document's Planner changed, so what Chat says about it may have. */
	plannerStatus?: (documentId: string) => void;
	/** What one person may run at once on a machine that isn't theirs; no cap unless set. */
	caps?: Caps;
	/** POOL_DEFAULT_NEEDS: what a pool launch needs of its OS when its document names none. */
	poolDefaultNeeds?: string[];
};

/**
 * One launch on a machine as its owner sees it on the Machines page: what it is and its own id (a
 * build's, an investigation's, or a Planner's document's), whom it runs for (null when Chopin
 * doesn't know), its document, and, while it waits, its place among the machine's waiting builds,
 * or waiting investigations, from 1. A teammate's document is named only while the owner can push
 * to its repository; otherwise `document` is absent.
 */
export type MachineWork = {
	kind: "build" | "investigation" | "planner";
	id: string;
	login: string | null;
	document?: { id: string; title: string; url: string };
	waiting?: number;
};

/**
 * What a connector holds of its own pool that Chopin didn't place there (a session it couldn't end,
 * a copy being stopped), which leaves that much less room.
 */
type HeldResources = { held?: { builds?: number; planners?: number; memoryMib?: number } };

/**
 * Why no pool machine can take a launch whose document needs `needs`: it lacks `missing` (or has
 * them only apart from each other), and how to go on.
 */
export function noCapableMessage(needs: readonly string[], missing: readonly string[]) {
	let named = (labels: readonly string[]) => labels.join(" and ");
	let extra = needs.filter(need => !missing.includes(need));
	return `No pool machine has ${named(missing)}${extra.length ? ` for ${named(extra)}` : ""}. `
		+ "Remove what this document doesn't need from its needs, or ask an operator for a machine "
		+ "that has it.";
}

/** What a one-time pool pairing key and a pool status token start with. */
export const POOL_KEY_PREFIX = "chopin_pk_";
export const POOL_STATUS_PREFIX = "chopin_ps_";
export const POOL_SCALER_PREFIX = "chopin_sc_";

function sha256(value: string): Uint8Array {
	return new Uint8Array(createHash("sha256").update(value).digest());
}

/** Whom an investigation runs for: whoever pressed Run, else whoever asked for it. */
export function requesterOf(value: Pick<Investigation, "input" | "requester">) {
	return value.input?.authorizer ?? value.requester;
}

/** What a person is told when the machine they chose for a document cannot take its work. */
export function offlineMessage(label = "The machine you chose") {
	return `${label} is offline. Start chopin connect on it, or choose another machine.`;
}

/**
 * What a person is told when the teammate's shared machine they chose for a document no longer
 * takes their builds, runs or investigations: its owner stopped sharing it or can't push to the
 * repository.
 */
export function unavailableMessage(label: string) {
	return `${label} no longer takes this work: its owner stopped sharing it or can't push to this `
		+ "repository. Choose another machine.";
}

/**
 * What a person is told when the teammate's shared machine they chose is connected but takes no
 * teammate's work now: its chopin is older than guest launches, or it is draining.
 */
export function guestsRefusedMessage(label: string, draining: boolean) {
	return draining
		? `${label} is finishing its work and takes nothing new now. Choose another machine.`
		: `${label} needs a newer chopin to run teammates' work apart from its owner's. Ask its owner `
			+ "to update it, or choose another machine.";
}

/** What a person is told while their machine choices cannot be read; their work is refused. */
export const CHOICE_UNAVAILABLE = "Can't read your machine choice right now. Try again.";
/** Reads of the stored machine choices one request makes before refusing, and their spacing. */
const CHOICE_READS = 3;
const CHOICE_RETRY_MS = 100;

const OSES = new Set(["linux", "darwin", "win32"]);
const ARCHES = new Set(["x64", "arm64"]);
const agentSchema = z.object({
	name: z.string().trim().min(1).max(100).regex(/^[\x20-\x7e]+$/),
	version: z.string().trim().min(1).max(50).regex(/^[\w.+-]+$/).optional(),
}).strict();

/** What a connector says about its machine as it connects; anything unexpected is dropped. */
function aboutMachine(request: Request): About {
	let header = (name: string) => request.headers.get(name) ?? undefined;
	let hostname = header(CONNECTOR_HOST_HEADER);
	let [os, arch, extra] = (header(CONNECTOR_PLATFORM_HEADER) ?? "").split(" ");
	let agent = agentSchema.safeParse({
		name: header(CONNECTOR_AGENT_HEADER),
		version: header(CONNECTOR_AGENT_VERSION_HEADER),
	});
	let sandbox = parseSandboxReport(header);
	let resources = parseResourcesReport(header);
	let capabilities = parseCapabilities(header(CONNECTOR_CAPABILITIES_HEADER));
	let storeProblem = plainText(header(CONNECTOR_STORE_PROBLEM_HEADER) ?? "")
		.slice(0, MACHINE_STORE_REASON_LIMIT);
	return {
		...(hostname && /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(hostname) ? { hostname } : {}),
		...(os && arch && !extra && OSES.has(os) && ARCHES.has(arch) ? { platform: { os, arch } } : {}),
		service: header(CONNECTOR_SERVICE_HEADER) === "1",
		planner: header(CONNECTOR_PLANNER_HEADER) === "1",
		plannerCommand: header(CONNECTOR_PLANNER_COMMAND_HEADER) === "1",
		...(header(CONNECTOR_GUESTS_HEADER) === "1" ? { guests: true } : {}),
		...(header(CONNECTOR_DRAINING_HEADER) === "1" ? { draining: true } : {}),
		...(capabilities ? { capabilities } : {}),
		...(agent.success ? { agent: agent.data } : {}),
		...(sandbox ? { sandbox } : {}),
		...(storeProblem ? { storeProblem } : {}),
		...(resources ? { resources } : {}),
	};
}

/** A report of a machine's resources as one line, whatever order storage keeps its fields in. */
function resourcesLine(report: ResourcesReport | undefined) {
	if (!report) return "";
	let { host, applied } = report;
	return [
		host.processors,
		host.memoryMib,
		host.multiVcpu,
		...applied
			? [
				applied.cpus,
				applied.memoryMib,
				applied.capped,
				applied.agentProcessors,
				applied.agentMemoryMib,
				applied.uncapped ?? "",
				...AGENT_KINDS.flatMap(kind =>
					applied.sizes ? [applied.sizes[kind].processors, applied.sizes[kind].memoryMib] : []
				),
				applied.builds ?? "",
			]
			: [],
	].join();
}

/** Whether two reports of a machine's resources say the same. */
function sameResources(a: ResourcesReport | undefined, b: ResourcesReport | undefined) {
	return resourcesLine(a) === resourcesLine(b);
}

/**
 * The limits, sizes and builds at once a machine's owner saved, `{}` while none are, each in one
 * order, so that two saves of the same read the same whatever order storage keeps them in.
 */
function savedLimits(machine: Pick<StoredMachine, "resourceLimits">): ResourceLimits {
	let { cpus, memoryMib, builds, ...sizes } = machine.resourceLimits ?? {};
	return {
		...(cpus !== undefined ? { cpus } : {}),
		...(memoryMib !== undefined ? { memoryMib } : {}),
		...Object.fromEntries(
			AGENT_KINDS.flatMap(kind => {
				let size = sizes[kind];
				return size ? [[kind, { processors: size.processors, memoryMib: size.memoryMib }]] : [];
			}),
		),
		...(builds !== undefined ? { builds } : {}),
	};
}

/**
 * What the Machines page shows of a machine's resources: its host's size and the limits its
 * connector applies, as it last reported them, and what its owner saved. Null until a connector
 * that reports its host connects it.
 */
function resourcesShown(machine: Pick<StoredMachine, "resourceLimits" | "resourceReport">) {
	let report = machine.resourceReport;
	return report
		? { host: report.host, saved: savedLimits(machine), applied: report.applied ?? null }
		: null;
}

const label = z.string().trim().min(1).max(100);
/** A name a person gives a machine: one line of at most 64 characters. */
const machineLabel = z.string().trim().min(1).max(64).regex(/^[^\p{Cc}]+$/u);
/**
 * `chopin pair` names a checkout only when it runs inside one. With a pairing key it pairs at
 * once, as the key's owner.
 */
const pairingSchema = z.object({
	label,
	repository: sourceSchema.shape.repository.optional(),
	commit: sourceSchema.shape.commit.optional(),
	branch: sourceSchema.shape.branch,
	key: z.string().max(100).optional(),
	/** A pool machine an operator's one-time key pairs, with no owner and no checkout. */
	pool: z.literal(true).optional(),
}).strict().refine(value => !value.repository === !value.commit, "invalid checkout")
	.refine(value => !value.pool || !value.repository, "a pool machine has no checkout");
/** A pool machine pairing with its Azure managed identity's token, its label the VM's name. */
const attestedPairingSchema = z.object({
	pool: z.literal(true),
	attestation: z.string().min(1).max(16_384),
	label: label.optional(),
}).strict();
const checkoutSchema = sourceSchema.omit({ repositoryId: true });
/**
 * What a connector says as it connects: its machine's label and the checkouts it has. Protocol 5
 * names any number of checkouts, none included; an older connector names its one checkout.
 */
const connectionSchema = z.union([
	checkoutSchema.extend({ label }).strict().transform(({ label, ...checkout }) => ({
		label,
		checkouts: [checkout],
	})),
	z.object({ label, checkouts: z.array(checkoutSchema.strict()).max(100) }).strict(),
]);

/** A repository as GitHub names it, for the checks of whether someone can push to it. */
type ReachRepository = { id: string; owner: string; name: string };

/** The key of a held push check: who was asked, a machine or `viewer:` and a person, and what. */
function reachKey(who: string, repositoryId: string) {
	return `${who}\n${repositoryId}`;
}

/** The repository as GitHub names it when `access` lets its account push to it, else none. */
function pushing(access: Repository | undefined, repository: ReachRepository) {
	return access && access.id === repository.id && access.permissions.pull
			&& (access.permissions.push || access.permissions.admin)
		? { id: access.id, owner: access.owner, name: access.name }
		: undefined;
}

/** The repository a checkout names as `owner/name`, with its id; none when it names no owner. */
function named(repository: string, id: string): ReachRepository[] {
	let [owner, name] = repository.split("/");
	return owner && name ? [{ id, owner, name }] : [];
}

/** Whoever a GitHub repository check runs for: a browser login or a paired machine. */
type Caller = {
	userId: string;
	use: <T>(operation: (token: string) => Promise<T>) => Promise<T>;
};

function bearer(request: Request) {
	return (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
}

const MAX_BODY_BYTES = limits.resultBytes + 64 * 1024;
/** A spike is a quick prototype; one still running this long after its claim is interrupted. */
export const SPIKE_DEADLINE_MS = 20 * 60_000;
/** Screenshots an investigation may upload; distinct images, so a repeated upload is free. */
export const MAX_INVESTIGATION_IMAGES = 3;
/**
 * A document on Default machine has its Planner run on its creator's machine while someone uses
 * it: it is open in Chopin, its Planner waits on a question, or either was so within this long.
 */
export const PLANNER_IDLE_MS = 30 * 60_000;
/**
 * How long a Planner the pool placed must have been idle (no turn running, no question it waits
 * on) before it gives its room to work waiting for a pool machine.
 */
export const POOL_PLANNER_YIELD_MS = 5 * 60_000;
/**
 * How long after a start a pool machine that held a Planner has to connect again to keep it,
 * before its copy there is ended and the Planner may start on another.
 */
export const POOL_RECOVERY_MS = 2 * 60_000;
/**
 * How long a check that a shared machine's owner can push to a document's repository holds: a
 * pass for this long, a refusal for a minute, before Default machine asks GitHub again.
 */
export const SHARED_REACH_MS = 10 * 60_000;
const SHARED_RETRY_MS = 60_000;
/** How many of a machine's checkouts the Machines page checks with GitHub at once. */
const SHARED_CHECKED_AT_ONCE = 8;
/** How long the Machines page remembers the repositories a person can push to. */
const SHARED_VIEWER_MS = 60_000;
/**
 * How long Chopin relies on having vouched for whom a launch acts as before its MCP calls and
 * tokens ask again, as a sign-in's admission is relied on.
 */
const VOUCHED_MS = 30_000;
/** The pages of installations, and of repositories in each, a list of what someone can push to reads. */
const LISTED_PAGES = 100;
/** Why a machine that is no longer shared stopped a teammate's Planner, told to its connector. */
function stoppedSharing(login: string) {
	return (label: string) =>
		`${login} stopped sharing ${label} with teammates, so it stopped running this document's Planner.`;
}
/**
 * The connector protocols this server speaks; a connector outside them must update first.
 * Protocol 2 pairs a machine once and connects checkouts with its stored token. Protocol 4 polls
 * `wait_for_work` with the Planners it runs, and is answered with the ones its owner chose it for
 * and those Default machine gives it.
 * Protocol 5 connects the machine rather than one checkout: it takes work in any repository its
 * owner can push to. An older connector still connects, for its one checkout's repository.
 * Protocol 6 keeps the claimed document ID on build renewals and reports after assignment cleanup.
 * Protocol 7 says what each GitHub token is for, takes the App's installation token for one
 * repository and the bot and starter it names, and stops a launch Chopin gives no token.
 * Protocol 8 runs every agent in an NVX microVM of its own, and says so on each request. An older
 * connector still pairs, but no connection of one is taken and it is handed no credential (see
 * `microvmsOnly`), so it stops.
 */
export const CONNECTOR_PROTOCOLS: { min: number; max: number } = { min: 2, max: 8 };

/** A document's people read why a Planner backend keeps failing from this launch in a row on. */
export const PLANNER_FAILURE_SHOWN_AT = 2;
/**
 * The first chopin release whose connector tells Chopin why a Planner backend keeps exiting before
 * it attaches (`/api/connector/planner/failure`). A machine on an older one cannot, so Chopin says
 * what it saw of that machine itself, and that updating it shows why.
 */
export const PLANNER_REPORTS_FROM = "0.0.23";
/**
 * How long a machine asked to run a document's Planner may go without one attaching before the
 * document's people are told it is not answering, whatever its connector says or cannot say: long
 * enough for a first start that clones a repository and builds what the backend needs.
 */
export const PLANNER_PATIENCE_MS = 2 * 60_000;
/** The longest reason shown, in characters. */
const START_REASON_CHARS = 300;

/** What a machine's connector last said about its Planner backend failing to start. */
type StartFailure = { attempts: number; reason: string; at: number };

/**
 * What Chopin saw itself of a machine starting a document's Planner, which needs nothing from its
 * connector: when it began to wait, and each time the connector asked for a credential to launch
 * the backend with. A launch that attached ends it, so more than one without that is a backend
 * that exited before it attached.
 */
type StartTrail = { since: number; launches: number; lastLaunch?: number; stalled?: boolean };

/** Whether the release `version` is older than `minimum`; a version that is not known is not. */
function olderThan(version: string | undefined, minimum: string): boolean {
	if (!version) return false;
	let [have, need] = [version, minimum].map(value =>
		value.split(/[-+]/, 1)[0]!.split(".").map(Number)
	);
	for (let index = 0; index < 3; index++) {
		let difference = (have![index] ?? 0) - (need![index] ?? 0);
		if (difference) return difference < 0;
	}
	return false;
}

/**
 * The release a connector is told to install: the one this server recommends, or, where that one
 * is older than `NVX_RELEASE`, that one, since this server takes no work from a connector before it.
 * Undefined where it recommends none, and `chopin update` then installs the newest release.
 */
function releaseToInstall(recommended: string | undefined): string | undefined {
	return recommended && olderThan(recommended, NVX_RELEASE) ? NVX_RELEASE : recommended;
}

/**
 * Why a machine asked to run a Planner has not attached one, from what Chopin itself saw: `launches`
 * is how many times it asked for a credential to start a backend with. A connector that cannot say
 * why a backend exited (releases before `PLANNER_REPORTS_FROM`) is named with what to update.
 */
function silentReason(launches: number, version: string | undefined): string {
	let why = launches >= 2
		? "It started and stopped again before it connected"
		: launches === 1
		? "It started but hasn't connected yet"
		: "It hasn't answered yet";
	return olderThan(version, PLANNER_REPORTS_FROM)
		? `${why}. It runs chopin ${version}, which can't say why: run \`chopin update\` on it`
		: why;
}

/** Text from a connector, safe to show: no control characters, one line, short. */
function plainText(text: string): string {
	let line = text
		// oxlint-disable-next-line no-control-regex
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
		// oxlint-disable-next-line no-control-regex
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return line.length > START_REASON_CHARS ? `${line.slice(0, START_REASON_CHARS - 1)}…` : line;
}

/** The chopin release a connector says it runs; a script or source run has none. */
function releaseVersion(request: Request): string | undefined {
	let version = request.headers.get(CONNECTOR_VERSION_HEADER) ?? "";
	return /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(version) ? version : undefined;
}

/** The connector protocol a compatible request says it speaks; one without the header speaks 1. */
function protocolOf(request: Request): number {
	let header = request.headers.get(CONNECTOR_PROTOCOL_HEADER);
	return header && /^\d{1,9}$/.test(header) ? Number(header) : 1;
}

/**
 * Refuse a connector speaking a protocol outside CONNECTOR_PROTOCOLS, naming what fixes it. One
 * without the header is a `/connector.js` from before the check, which speaks protocol 1.
 */
function compatible(
	request: Request,
	origin: string,
	recommended: string | undefined,
	agent = false,
) {
	let header = request.headers.get(CONNECTOR_PROTOCOL_HEADER);
	// A coding agent reaches its run over HTTP MCP with only the run token, which a connector
	// speaking a supported protocol claimed for it.
	if (header === null && agent) return;
	header ??= "1";
	if (!/^\d{1,9}$/.test(header)) fail("invalid-request");
	let protocol = Number(header);
	let { min, max } = CONNECTOR_PROTOCOLS;
	if (protocol >= min && protocol <= max) return;
	// Only a release version is echoed.
	let release = releaseVersion(request);
	let fix = !release
		? "Download the connector again: mkdir -p ~/.chopin && curl -fsSL "
			+ `${origin}/connector.js -o ~/.chopin/connector.js`
		: recommended
		? `Run \`chopin update ${recommended}\`, then connect again.`
		: protocol < min
		? "Run `chopin update` to install the newest chopin, then connect again."
		: "Install an older chopin with `chopin update <version>`, or ask whoever runs this Chopin "
			+ "server to update it.";
	fail(
		CONNECTOR_UPDATE_REQUIRED,
		`${release ? `chopin ${release}` : "This connector"} speaks connector protocol ${protocol}, `
			+ `but ${origin} needs protocol ${min === max ? min : `${min} to ${max}`}. ${fix}`,
	);
}

/**
 * Refuse a connection, a launch's credential or a machine's login to a connector that would start
 * agents outside a microVM. One speaking a protocol before `NVX_PROTOCOL` ran them in the system's
 * process sandbox, or none, whatever it says of them: it is told to update, which stops it without
 * retrying. A current one must say it runs each agent apart: in an NVX microVM, or a Windows session.
 */
function microvmsOnly(request: Request, origin: string, recommended: string | undefined) {
	if (protocolOf(request) >= NVX_PROTOCOL) {
		let sandbox = parseSandboxReport(name => request.headers.get(name) ?? undefined);
		if (runsAgentsApart(sandbox)) return;
		fail(
			"microvm-required",
			`This machine can't run Chopin's work: Chopin runs each agent apart, in a sandbox of its own. ${
				sandbox?.engine === "none" ? sandbox.reason : "Its connector didn't say it runs them."
			}`,
		);
	}
	let release = releaseVersion(request);
	fail(
		CONNECTOR_UPDATE_REQUIRED,
		`${release ? `chopin ${release}` : "This connector"} runs agents outside a microVM, and `
			+ `${origin} runs each agent in its own NVX microVM. ${
				recommended
					? `Run \`chopin update ${recommended}\`, then connect again.`
					: "Run `chopin update` to install the newest chopin, then connect again."
			}`,
	);
}

async function raw(request: Request, max: number) {
	let size = 0;
	let chunks: Uint8Array[] = [];
	if (!request.body) fail("invalid-request");
	for await (let chunk of request.body) {
		size += chunk.length;
		if (size > max) fail("request-too-large");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}
async function body(request: Request, max = MAX_BODY_BYTES) {
	return JSON.parse((await raw(request, max)).toString("utf8"));
}
function json(value: unknown, status = 200) {
	return Response.json(value, {
		status,
		headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
	});
}

function machineStore(
	status: MachineStoreStatus | undefined,
	live: Connection[],
): MachineStoreStatus | null {
	if (!status) return null;
	let problem = live.at(-1)?.about?.storeProblem;
	return status.state !== "failed" && problem ? { state: "failed", reason: problem } : status;
}

/**
 * A machine's newest connection's account of it; null where none said. Where its agents run is its
 * connection's word, else why its connector last said it can't run them, which lasts while it is
 * away.
 */
function described(live: Connection[], machine?: Pick<StoredMachine, "vmProblem">) {
	let about = live.at(-1)?.about ?? {};
	let problem = machine?.vmProblem;
	return {
		hostname: about.hostname ?? null,
		platform: about.platform ?? null,
		agent: live.map(value => value.about?.agent).findLast(Boolean) ?? null,
		service: live.some(value => value.about?.service),
		planner: live.some(value => value.about?.planner),
		sandbox: about.sandbox
			?? (problem
				? {
					engine: "none" as const,
					reason: problem.reason,
					...problem.fix ? { fix: problem.fix } : {},
				}
				: null),
	};
}

export function registerExperimentRoutes(router: Router, auth: HostedAuth, options: Options) {
	let connections = new Connections(undefined, auth.config.encryptionKey);
	if (options.caps) connections.caps = options.caps;
	/**
	 * The caps operators set for people on the pool, by person, in place of the server's; read from
	 * storage as the server starts, and kept as an operator sets them.
	 */
	let poolCaps = new Map<string, Caps>();
	void auth.storage.pool.caps().then(
		rows => {
			for (let { userId, planners, runs } of rows) {
				if (!poolCaps.has(userId)) poolCaps.set(userId, { planners, runs });
			}
		},
		error => console.error("chopin: could not read the pool's caps -", error),
	);
	/**
	 * The pool, as the place a launch is asked for until a pool machine admits it: no machine, so
	 * nothing is offered to it and nothing reads GitHub as it.
	 */
	let poolPlace: Connection = {
		id: POOL_CHOICE,
		owner: POOL_OWNER,
		login: POOL_LOGIN,
		machineId: POOL_CHOICE,
		label: POOL_LOGIN,
		checkouts: [],
		anyRepository: true,
		expiresAt: Number.MAX_SAFE_INTEGER,
		about: { guests: true },
	};
	/** Every pool machine's Planners, builds and investigations in one line (`PoolQueue`). */
	let poolQueue = new PoolQueue({
		room: (machineId, item, admitted) => poolRoom(machineId, item, admitted),
		live: machineId =>
			connections.machine(machineId).some(value => isPool(value) && takesGuests(value)),
		capabilities: machineId => connections.newest(machineId)?.about?.capabilities,
	}, userId => poolCaps.get(userId) ?? connections.caps);
	/**
	 * Whether a pool machine has room for `item` beside what it was admitted, as its connector
	 * reports its own pool, less what it holds that Chopin didn't place there (`held`): an
	 * investigation runs alone; a build takes one of its build slots; and every launch takes its
	 * agent's memory and the reserve beside it within the machine's memory limit. The connector's
	 * own admission still decides last.
	 */
	function poolRoom(machineId: string, item: PoolItem, placed: readonly PoolItem[]) {
		// A copy the pool took from this machine but couldn't end yet still holds its room there.
		let admitted = [
			...placed,
			...[...poolCopies.values()].filter(value => value.machineId === machineId)
				.map(value => value.item),
		];
		let applied = connections.newest(machineId)?.about?.resources?.applied;
		let held = (applied as HeldResources | undefined)?.held;
		let runs = admitted.filter(value => value.kind === "run");
		if (item.kind === "run") {
			if (item.alone ? runs.length > 0 : runs.some(value => value.alone)) return false;
			if (!item.alone && runs.length + (held?.builds ?? 0) >= connections.capacity(machineId)) {
				return false;
			}
		}
		// A connector from before resources sizes nothing: one Planner and its build slots.
		if (!applied) return item.kind === "run" || !admitted.some(value => value.kind === "planner");
		let memory = (value: PoolItem) =>
			(value.kind === "planner" ? applied.sizes?.planner : applied.sizes?.build)?.memoryMib
				?? applied.agentMemoryMib;
		let used = admitted.reduce((sum, value) => sum + memory(value) + AGENT_MEMORY_RESERVE_MIB, 0);
		return used + (held?.memoryMib ?? 0) + memory(item) + AGENT_MEMORY_RESERVE_MIB
			<= applied.memoryMib;
	}
	/** A build of a document as the pool's line holds it. */
	async function buildItem(build: BuildRequest, documentId: string): Promise<PoolItem> {
		let channel = await auth.storage.channels.get(documentId);
		return {
			id: build.id,
			kind: "run",
			userId: build.user,
			documentId,
			repositoryId: build.repositoryId,
			at: Date.parse(build.createdAt),
			needs: needsOnPool(channel?.needs),
		};
	}
	/** What every refusal, the Machines page and `chopin update` name: never a release too old. */
	let recommended = releaseToInstall(options.connectorVersion);
	/**
	 * The stored machine choices, read before any work is routed. A read that fails is retried a
	 * few times, then refuses the work with `machine-choice-unavailable`; it is never taken to mean
	 * nobody chose a machine. The next request, connection or sweep reads again.
	 */
	let reading: Promise<void> | undefined;
	function readChoices(): Promise<void> {
		if (connections.choicesRead) return Promise.resolve();
		reading ??= (async () => {
			for (let attempt = 1;; attempt++) {
				try {
					connections.restore(
						await auth.storage.machines.choices(),
						await auth.storage.machines.favorites(),
					);
					return;
				} catch (error) {
					if (attempt >= CHOICE_READS) {
						console.error("chopin: could not read machine choices -", error);
						fail("machine-choice-unavailable", CHOICE_UNAVAILABLE);
					}
					await Bun.sleep(CHOICE_RETRY_MS * attempt);
				}
			}
		})().finally(() => {
			reading = undefined;
		});
		return reading;
	}
	connections.unread();
	void readChoices().catch(() => {});
	/**
	 * Changes to a machine's favorites run one at a time per machine: setting or clearing one,
	 * stopping sharing the machine and revoking it. Each is stored and then published to
	 * `connections` without another in between, so the favorite a request stored cannot be
	 * published after the unshare or revoke that cleared it, and memory never outlives storage.
	 */
	let favoriteChanges = new Map<string, Promise<void>>();
	function changingFavorites<T>(machineId: string, change: () => Promise<T>): Promise<T> {
		let result = (favoriteChanges.get(machineId) ?? Promise.resolve()).then(change);
		let settled = result.then(() => {}, () => {});
		favoriteChanges.set(machineId, settled);
		void settled.then(() => {
			if (favoriteChanges.get(machineId) === settled) favoriteChanges.delete(machineId);
		});
		return result;
	}
	/** Revoke a machine, and forget everyone's favorite of it with the revocation. */
	function revokeMachine(machineId: string, userId: string) {
		return changingFavorites(machineId, async () => {
			let revoked = await auth.machines.revoke(machineId, userId).catch((error: unknown) => {
				if (error instanceof MachineCutoffError) return error;
				throw error;
			});
			if (revoked) connections.unfavor(machineId);
			return revoked;
		});
	}
	function cutoffIncomplete(error: MachineCutoffError, again: string) {
		return json({
			error: "machine-store-unavailable",
			message: "The machine is disconnected, but Chopin couldn't turn off its database login yet ("
				+ `${error.reason}). Chopin keeps trying; ${again} to check now.`,
		}, 503);
	}
	let keys = new PairingKeys(() => auth.clock().getTime());
	auth.pairings.authorized = (userId, sessionId, grant) => keys.authorize(userId, sessionId, grant);
	auth.pairings.ended = sessionId => keys.ended(sessionId);
	let changed = (id: string) => {
		void auth.storage.channels.get(id).then(
			channel => channel && connections.wake(channel.repositoryId),
			() => {},
		);
		options.changed(id);
	};
	let service = new Experiments(auth.storage.experiments, options.lease, changed);
	/** Image hashes each spike run uploaded; a run may only cite its own screenshots. */
	let uploads = new Map<string, Set<string>>();
	function browser(session: AuthenticatedSession): Caller {
		return {
			userId: session.user.id,
			use: async operation => (await auth.sessions.use(session, operation)).value,
		};
	}
	/**
	 * A paired machine checks repositories with its own GitHub authorization. Under
	 * AUTH_MODE=local machines hold none, so they borrow the owner's live login. A pool machine has
	 * neither: nothing is read as it, and what reads a repository for one of its launches reads it
	 * with the App's reader (`poolTarget`, `sourceFor`).
	 */
	async function machineCaller(machine: StoredMachine): Promise<Caller> {
		let owner = machineUser(machine);
		if (owner === undefined) {
			return { userId: POOL_OWNER, use: () => fail("repository-forbidden") };
		}
		if (auth.machines.durable) {
			return {
				userId: owner,
				use: operation => machineRefusal(() => auth.machines.use(machine, operation)),
			};
		}
		let session = await auth.sessions.forUser(owner);
		if (!session) fail("owner-sign-in-required");
		return browser(session);
	}
	async function machineRefusal<T>(action: () => Promise<T>): Promise<T> {
		try {
			return await action();
		} catch (error) {
			if (error instanceof MachineError) fail(error.code);
			throw error;
		}
	}
	async function access(session: AuthenticatedSession | undefined, id: string, write: boolean) {
		if (!session) fail("authentication-required");
		return { ...await documentAccess(browser(session), id, write), session };
	}
	async function documentAccess(caller: Caller, id: string, write: boolean) {
		let channel = await auth.storage.channels.get(id);
		if (!channel) fail("not-found");
		let repository = await caller.use(
			token => auth.github.repositoryAccess(token, channel.repositoryOwner, channel.repositoryName),
		);
		if (
			!repository || repository.id !== channel.repositoryId || !repository.permissions.pull
			|| write && !(repository.permissions.push || repository.permissions.admin)
		) fail("repository-forbidden");
		if (write && channel.archivedAt) fail("document-archived");
		return { channel, repository };
	}
	/** Push or admin on a repository named by a checkout. */
	async function repositoryWrite(caller: Caller, fullName: string) {
		let [owner, name] = fullName.split("/");
		let repository = await caller.use(token => auth.github.repositoryAccess(token, owner, name));
		if (!repository || !(repository.permissions.push || repository.permissions.admin)) {
			fail("repository-forbidden");
		}
		return repository;
	}
	/**
	 * Whether a machine its owner shares may take a document's work: its owner can push to the
	 * repository, as Default machine requires.
	 */
	async function sharedReaches(machineId: string, documentId: string) {
		let channel = await auth.storage.channels.get(documentId);
		return !!channel && await ownerReaches(machineId, {
			id: channel.repositoryId,
			owner: channel.repositoryOwner,
			name: channel.repositoryName,
		});
	}
	/**
	 * Whether a connection may take `person`'s work on a document now: one of their own machines,
	 * or the teammate's shared machine they chose, or made their favorite where they chose none,
	 * while its owner still shares it and can push, its connector takes guest launches, and it has
	 * every capability the document needs.
	 */
	async function mayTake(connection: Connection, person: string, documentId: string) {
		if (connection.owner === person) return true;
		// A pool machine takes the work the pool admitted to it, while it takes guest launches and
		// has what the work needs.
		if (isPool(connection)) return takesGuests(connection) && await covers(connection, documentId);
		return !!connection.shared && takesGuests(connection)
			&& (connections.chosen(documentId, person) ?? connections.favorite(person))
				=== connection.machineId
			&& await covers(connection, documentId)
			&& await sharedReaches(connection.machineId, documentId);
	}
	/** Whether a connection's machine has every capability a document needs. */
	async function covers(connection: Connection, documentId: string) {
		let channel = await auth.storage.channels.get(documentId);
		let needs = isPool(connection) ? needsOnPool(channel?.needs) : channel?.needs ?? [];
		return !!channel && !lacking(connection.about?.capabilities, needs).length;
	}
	/** What a pool launch of a document with `needs` needs: theirs and the pool's default OS. */
	function needsOnPool(needs: readonly string[] | undefined) {
		return poolNeeds(needs, options.poolDefaultNeeds);
	}
	/**
	 * Whether the work `owner` asks for on a document goes to the pool: they chose the pool for it,
	 * or made the pool their favorite and chose no machine, or they chose none and have no machine
	 * connected that takes it, of their own or the teammate's they favor (D2).
	 */
	function toPool(owner: string, repositoryId: string, documentId: string) {
		let chosen = connections.chosen(documentId, owner);
		if (chosen) return chosen === POOL_CHOICE;
		if (connections.favorite(owner) === POOL_CHOICE) return true;
		return !connections.candidates(repositoryId, owner, documentId).length
			&& !connections.favoriteShared(repositoryId, owner, documentId).length;
	}
	/**
	 * The pool for a document's launch, when a pool machine that is paired has every capability it
	 * needs, connected or not, so it waits there for one; else refused up front with
	 * `no-capable-machine`, naming what no pool machine has. None where there is no pool at all and
	 * the person didn't ask for it (`quiet`): they have no machine anywhere.
	 */
	async function poolFor(documentId: string, quiet: boolean): Promise<Connection[]> {
		let machines = await auth.storage.machines.pool();
		if (!machines.length && quiet) return [];
		let channel = await auth.storage.channels.get(documentId);
		if (!channel) fail("not-found");
		let needs = needsOnPool(channel.needs);
		if (machines.some(machine => !lacking(machine.capabilities, needs).length)) return [poolPlace];
		let missing = needs.filter(need =>
			!machines.some(machine => machine.capabilities?.includes(need))
		);
		fail("no-capable-machine", noCapableMessage(needs, missing.length ? missing : needs));
	}
	/**
	 * The live connections that may take the work `owner` asks for on a document: their own, and the
	 * teammate's shared machine they chose or favor. Work Chopin starts by itself never reaches a
	 * teammate's machine.
	 */
	async function takers(owner: string, repositoryId: string, documentId: string) {
		if (toPool(owner, repositoryId, documentId)) {
			let chosen = connections.chosen(documentId, owner) ?? connections.favorite(owner);
			let pool = await poolFor(documentId, chosen !== POOL_CHOICE);
			if (pool.length) return pool;
		}
		let found: Connection[] = [];
		for (let connection of connections.requested(repositoryId, owner, documentId)) {
			if (await mayTake(connection, owner, documentId)) found.push(connection);
		}
		return found;
	}
	/** Work only ever runs on a live connection of the machine the clicker chose, or their own. */
	async function busy(connection: Connection) {
		return (await service.store.active()).some(item =>
			item.connectionId === connection.id && ["running", "publishing"].includes(item.state)
		) || !!await options.implementations?.()?.busy(connection);
	}
	/**
	 * The clicker's idle connection, preferring the one last used for this document. When every
	 * connection is busy the work queues behind the first.
	 */
	async function choose(owner: string, repositoryId: string, documentId: string) {
		await readChoices();
		let live = await takers(owner, repositoryId, documentId);
		if (!live.length) await refuseOffline(owner, documentId);
		for (let connection of live) if (!await busy(connection)) return connection;
		return live[0];
	}
	/**
	 * Nothing can take the work: `machine-offline`, naming the machine, when the person chose one,
	 * `machine-unavailable` when it is a teammate's that is online but no longer takes their work,
	 * or one, theirs or chosen, that drains, else `no-workspace`; `machine-choice-unavailable` while
	 * their choice cannot be read. A chosen machine is never silently replaced by another.
	 */
	async function refuseOffline(owner: string, documentId: string): Promise<never> {
		await readChoices();
		let chosen = connections.chosen(documentId, owner);
		if (!chosen) {
			// Their own machines are all draining: say which, rather than that they have none.
			let channel = await auth.storage.channels.get(documentId);
			let draining = channel
				&& connections.list(channel.repositoryId, owner).find(value => value.about?.draining);
			if (draining) {
				let label = (await auth.storage.machines.get(draining.machineId))?.label ?? draining.label;
				fail("machine-unavailable", guestsRefusedMessage(label, true));
			}
			fail("no-workspace");
		}
		let machine = await auth.storage.machines.get(chosen);
		let live = machine ? connections.machine(machine.id) : [];
		if (machine && live.length && live.every(value => value.about?.draining)) {
			fail("machine-unavailable", guestsRefusedMessage(machine.label, true));
		}
		if (machine && machineUser(machine) !== owner && live.length) {
			if (machine.shared && !live.some(takesGuests)) {
				fail(
					"machine-unavailable",
					guestsRefusedMessage(machine.label, live.some(value => value.about?.draining)),
				);
			}
			fail("machine-unavailable", unavailableMessage(machine.label));
		}
		fail("machine-offline", offlineMessage(machine?.label));
	}
	/**
	 * The documents whose Planner each paired machine was told to run, by machine id, each with its
	 * repository. A document leaves only once the machine's credentials for it are withdrawn, so a
	 * backend it was told to stop cannot attach later. Forgotten with a restart, which also forgets
	 * every credential and releases every Planner.
	 */
	let dispatched = new Map<string, Map<string, string>>();
	/**
	 * The documents whose teammate's Planner Chopin withdrew from a machine, as `<machine>\0<document>`,
	 * until Chopin places that Planner on the machine again: none of their credentials goes to the
	 * machine's owner meanwhile. Forgotten with a restart.
	 */
	let withdrawnGuests = new Set<string>();
	/**
	 * The documents whose Planner a machine was last asked to run as a teammate's, as
	 * `<machine>\0<document>`, whether or not its connector has asked for a credential yet.
	 * Forgotten with a restart, as `dispatched` is.
	 */
	let guestDispatched = new Set<string>();
	/** The tenant's keys pool machines' attestations are checked with, read once asked for. */
	let tenantKeys: Pick<TenantKeys, "key"> | undefined;
	/** Why each machine stopped running a document's Planner, told to its connector once. */
	let stopReasons = new Map<string, Map<string, string>>();
	/**
	 * The address each connection was last told for each document whose Planner it runs, by
	 * connection id, so a rename reaches the connector: its Planner poll names documents by id.
	 */
	let toldUrls = new Map<string, Map<string, string>>();
	/**
	 * The documents whose Planner a person asked a machine to start again now, by machine id, with
	 * when. The next answer to that machine's Planner poll lists them, once, and one nobody polled
	 * for within `RETRY_FRESH_MS` is forgotten: it was asked for then, not now. Forgotten with a
	 * restart.
	 */
	let retryAsked = new Map<string, Map<string, number>>();
	const RETRY_FRESH_MS = 60_000;
	function takeRetries(machineId: string, listed: Set<string>) {
		let asked = retryAsked.get(machineId);
		if (!asked) return [];
		let now = auth.clock().getTime();
		let ids: string[] = [];
		for (let [id, at] of asked) {
			if (now - at > RETRY_FRESH_MS) asked.delete(id);
			else if (listed.has(id)) {
				ids.push(id);
				asked.delete(id);
			}
		}
		if (!asked.size) retryAsked.delete(machineId);
		return ids;
	}
	/**
	 * Whether a connection can run its owner's Planners on request: it has a Planner command, speaks
	 * protocol 4, and this server runs the remote Planner with machines' own GitHub authorization.
	 */
	function runsPlanners(connection: Connection) {
		return !!options.planners && auth.machines.durable && !!connection.about?.plannerCommand
			&& (connection.protocol ?? 1) >= 4;
	}
	/**
	 * Documents someone uses, by id, with when they last were seen in use: open in Chopin, their
	 * Planner asked for, or their Planner waiting on a question. On Default machine
	 * their creator's machine runs their Planner until one goes PLANNER_IDLE_MS unused. Forgotten
	 * with a restart.
	 */
	let inUse = new Map<string, number>();
	/**
	 * The machine Default machine gave each document's Planner to, kept while that machine can run
	 * it, so a working Planner never moves just because another machine came online.
	 */
	let defaults = new Map<string, string>();
	/**
	 * Why each machine's Planner backend keeps failing to start, as its connector last said, by
	 * document id and then machine id. A document's people read it from the second launch in a
	 * row, while the connector is still trying; the backend attaching, the connector saying it
	 * stays up, or the machine no longer being asked for the document forgets it. Forgotten with a
	 * restart.
	 */
	let startFailures = new Map<string, Map<string, StartFailure>>();
	/**
	 * What Chopin saw of each machine starting each document's Planner, by document id and then
	 * machine id, for a connector that cannot say (see `StartTrail`). Forgotten as a failure is, and
	 * when the document's machine is another: a machine that was waited on is not waited on again
	 * from where it left off. Forgotten with a restart.
	 */
	let startTrails = new Map<string, Map<string, StartTrail>>();
	function forgetStartFailure(documentId: string, machineId?: string) {
		for (let known of [startFailures, startTrails] as Array<Map<string, Map<string, unknown>>>) {
			let machines = known.get(documentId);
			if (!machines) continue;
			if (machineId === undefined) machines.clear();
			else machines.delete(machineId);
			if (!machines.size) known.delete(documentId);
		}
	}
	/** The trail of `machineId` starting `documentId`'s Planner, begun now if none was, and no other machine's. */
	function startTrail(documentId: string, machineId: string): StartTrail {
		let trails = startTrails.get(documentId) ?? new Map<string, StartTrail>();
		startTrails.set(documentId, trails);
		for (let other of trails.keys()) if (other !== machineId) trails.delete(other);
		let trail = trails.get(machineId) ?? { since: auth.clock().getTime(), launches: 0 };
		trails.set(machineId, trail);
		return trail;
	}
	/** Whether a machine has been waited on for `PLANNER_PATIENCE_MS` without attaching. */
	function stalled(trail: StartTrail) {
		return auth.clock().getTime() - trail.since >= PLANNER_PATIENCE_MS;
	}
	/** Tells the rooms of the documents a machine has now waited on for its patience, once each. */
	function announceStalled() {
		for (let [documentId, trails] of startTrails) {
			for (let trail of trails.values()) {
				if (trail.stalled || !stalled(trail)) continue;
				trail.stalled = true;
				options.plannerStatus?.(documentId);
			}
		}
	}
	/**
	 * Whether someone can push to a repository, by who was asked and the repository id, as GitHub
	 * last said: each shared machine's owner, with the machine's own token (a machine shared with
	 * teammates runs only the Planners of documents its owner could work on themselves), and a
	 * person the Machines page asks about with their own login, with the repository's name.
	 */
	let reach = new Map<string, { ok: boolean; until: number; repository?: ReachRepository }>();
	let reaching = new Map<string, Promise<ReachRepository | undefined>>();
	/**
	 * Machines whose owner stopped sharing them while teammates' Planners on them were mid-work, by
	 * machine id: who stopped, and those documents. Each keeps its Planner there until its work
	 * finishes (a reply, an open question, a live run), then stops; no new teammate document
	 * comes to the machine meanwhile. Forgotten with a restart, which ends every Planner anyway.
	 */
	let finishing = new Map<string, { login: string; documents: Set<string> }>();
	/** The creator's own machine that can run the document's Planner now: the one builds would use. */
	function ownPlannerMachine(channel: ChannelRecord) {
		return connections.candidates(channel.repositoryId, channel.createdBy, channel.id, null)
			.find(runsPlanners)?.machineId;
	}
	/** A teammate's shared machine that can run the document's Planner now, and whose owner can push. */
	function sharedPlannerMachine(channel: ChannelRecord) {
		return connections.shared(channel.repositoryId, channel.createdBy).find(value =>
			runsPlanners(value) && reach.get(reachKey(value.machineId, channel.repositoryId))?.ok
		)?.machineId;
	}
	/** The teammate's shared machine the creator favors, when it can run the document's Planner now and its owner can push. */
	function favoritePlannerMachine(channel: ChannelRecord) {
		let favorite = connections.favorite(channel.createdBy);
		return connections.shared(channel.repositoryId, channel.createdBy).find(value =>
			value.machineId === favorite && runsPlanners(value)
			&& reach.get(reachKey(value.machineId, channel.repositoryId))?.ok
		)?.machineId;
	}
	/**
	 * Whether a machine can run a document's Planner for `user` (its creator unless said): their
	 * own, one shared with them whose connector takes guest launches, or one that stopped being
	 * shared while finishing this document's work.
	 */
	function readyFor(machineId: string, channel: ChannelRecord, user = channel.createdBy) {
		let finishes = !!finishing.get(machineId)?.documents.has(channel.id);
		return connections.machine(machineId).some(value =>
			serves(value, channel.repositoryId) && runsPlanners(value)
			// A machine that drains takes no Planner, and keeps one only while it is busy there.
			&& (!value.about?.draining || drainingKeeps(machineId, channel.id))
			&& (value.owner === user || finishes
				|| isPool(value) && poolQueue.machineOf(plannerItem(channel.id)) === machineId
					&& poolRunsPlanner(machineId, channel)
				|| !!value.shared && !!value.about?.guests
					&& !!reach.get(reachKey(machineId, channel.repositoryId))?.ok)
		);
	}
	/**
	 * Whether a draining machine keeps a document's Planner: it runs there now and is busy, replying
	 * or waiting on a question it asked. Once it is idle, it moves.
	 */
	function drainingKeeps(machineId: string, documentId: string) {
		let attached = options.attachments?.();
		return attached?.holding(documentId)?.machineId === machineId && !!attached.busy(documentId);
	}
	/**
	 * Stop the teammates' Planners a machine that is no longer shared kept while they were mid-work,
	 * once each has finished or no longer runs there.
	 */
	async function finishShared() {
		for (let [machineId, { login, documents }] of finishing) {
			for (let documentId of documents) {
				let runsThere = defaults.get(documentId) === machineId;
				if (runsThere && options.attachments?.()?.busy(documentId)) continue;
				documents.delete(documentId);
				let channel = runsThere ? await auth.storage.channels.get(documentId) : undefined;
				if (channel) await redefault(channel, stoppedSharing(login));
			}
			if (!documents.size) finishing.delete(machineId);
		}
	}
	/**
	 * The machine Default machine runs a document's Planner on, while someone uses it and its
	 * creator chose no machine for it: the machine it already runs on while that one can, else the
	 * machine the creator's builds would go to (their favorite, then the one last used for the
	 * document, then any of theirs), counting only machines that can run Planners; a teammate's
	 * shared machine the creator favors comes before all of them while it can run it. A creator
	 * with none gets a teammate's machine shared with teammates, its owner's favorite first. Once
	 * the creator has a machine of their own, a Planner on a teammate's machine other than their
	 * favorite moves to it unless it is attached there. None while a member's stored choice places
	 * it on a machine that can run it now (see placesElsewhere()).
	 */
	function defaultMachine(channel: ChannelRecord): string | undefined {
		if (
			!inUse.has(channel.id) || channel.archivedAt || channel.parentChannelId
			|| !connections.choicesRead || connections.chosen(channel.id, channel.createdBy)
			|| placesElsewhere(channel)
		) {
			defaults.delete(channel.id);
			return undefined;
		}
		// A Planner whose connection dropped with its work kept stays on its machine, however long
		// that machine is away: another machine taking the document over would end that work.
		let disconnected = options.attachments?.()?.holding(channel.id);
		if (disconnected?.disconnected && disconnected.machineId) {
			defaults.set(channel.id, disconnected.machineId);
			return disconnected.machineId;
		}
		let own = ownPlannerMachine(channel);
		let kept = defaults.get(channel.id);
		// A member's choice of the pool places it there, as a choice of a machine would; one attached
		// where it runs now stays until it ends.
		let chooser = poolChooser(channel);
		if (chooser !== undefined) {
			let holder = options.attachments?.()?.holding(channel.id);
			if (kept && holder?.attached && holder.machineId === kept && readyFor(kept, channel)) {
				return kept;
			}
			let pooled = poolPlannerMachine(channel, chooser);
			if (pooled) defaults.set(channel.id, pooled);
			else defaults.delete(channel.id);
			return pooled;
		}
		if (kept && readyFor(kept, channel)) {
			let teammates = connections.machine(kept)[0]?.owner !== channel.createdBy;
			if (!teammates || !own || options.attachments?.()?.holding(channel.id)) return kept;
		}
		// A creator who favors the pool, or has no machine that can run it, has it on the pool.
		let favorsPool = connections.favorite(channel.createdBy) === POOL_CHOICE;
		let next = favorsPool
			? poolPlannerMachine(channel, channel.createdBy)
			: favoritePlannerMachine(channel) ?? own ?? sharedPlannerMachine(channel)
				?? poolPlannerMachine(channel, channel.createdBy);
		if (next) defaults.set(channel.id, next);
		else defaults.delete(channel.id);
		return next;
	}
	/**
	 * Whether a document's Planner runs on the pool for `userId`: they chose the pool for it, and
	 * their choice places it; or it is in use on Default machine and its creator favors the pool, or
	 * has no machine, of their own or a teammate's, that can run it.
	 */
	function wantsPoolPlanner(channel: ChannelRecord, userId: string) {
		if (channel.archivedAt || channel.parentChannelId) return false;
		let chosen = connections.chosen(channel.id, userId);
		if (chosen) return chosen === POOL_CHOICE && placesPlanner(channel, userId);
		if (userId !== channel.createdBy || !inUse.has(channel.id) || placesElsewhere(channel)) {
			return false;
		}
		return connections.favorite(userId) === POOL_CHOICE
			|| !favoritePlannerMachine(channel) && !ownPlannerMachine(channel)
				&& !sharedPlannerMachine(channel);
	}
	/** Why an investigation ended when the pool machine running it was lost. */
	const POOL_INVESTIGATION_LOST =
		"The pool machine running this stopped. Propose a new attempt to retry.";
	/** Why a Planner stopped on a pool machine that was lost. */
	const poolLostReason =
		"The pool machine running this document's Planner stopped; another takes it.";
	/**
	 * Since when each Planner the pool placed has been idle (no turn running, no question it waits
	 * on), by pool item, so one idle `POOL_PLANNER_YIELD_MS` may give its room to what waits.
	 */
	let poolIdle = new Map<string, number>();
	/**
	 * Whether any pool machine is paired, connected or not, as storage last said (at start, at each
	 * sweep, and as one connects): a Planner waits in the pool's line only where there is a pool.
	 */
	let poolPaired = false;
	let readPoolPaired = () =>
		auth.storage.machines.pool().then(
			machines => {
				poolPaired = machines.length > 0;
			},
			() => {},
		);
	void readPoolPaired();
	/**
	 * The pool machine running a document's Planner for `userId`, its requester: the one the pool
	 * admitted it to, while it can run it there. Otherwise it waits in the pool's line, asked for
	 * now, where there are pool machines, for the next pool machine with room, and none runs it yet.
	 */
	function poolPlannerMachine(channel: ChannelRecord, userId: string): string | undefined {
		let id = plannerItem(channel.id);
		let machineId = poolQueue.machineOf(id);
		if (machineId && poolRunsPlanner(machineId, channel)) return machineId;
		let admitted = machineId && poolQueue.admittedTo(machineId).find(value => value.id === id);
		if (machineId && admitted) movePoolPlanner(admitted, machineId);
		// Nor while the copy a machine it left holds isn't ended, or while a machine that held it
		// before a start may still come back (`recoverPool`, which nothing is admitted before).
		if (poolCopies.has(id) || poolUnclaimed.has(id)) return undefined;
		if (!poolRecovery) void recoverPool().catch(() => {});
		// It waits even while no pool machine is connected, so the pool's demand shows it.
		if (!poolPaired && !connections.pooled().length) return undefined;
		// It waits for whoever places it now, at the place it had.
		let placer = poolPlacer(channel, userId);
		let waiting = poolQueue.waiting().find(value => value.id === id);
		if (waiting && waiting.userId !== placer) poolQueue.cancel(id);
		poolQueue.enqueue({
			id,
			kind: "planner",
			userId: placer,
			documentId: channel.id,
			repositoryId: channel.repositoryId,
			at: waiting?.at ?? auth.clock().getTime(),
			needs: needsOnPool(channel.needs),
		});
		connections.wakePool();
		return undefined;
	}
	/**
	 * A Planner the pool admitted to a machine that can no longer run it (it drains and the Planner
	 * is idle, it lacks what the document now needs, or takes no guest launches) leaves it: its
	 * copy there ends (`settlePool`) before it waits in line again, for another machine.
	 */
	function movePoolPlanner(item: PoolItem, machineId: string) {
		poolQueue.release(item.id);
		poolIdle.delete(item.id);
		if (defaults.get(item.documentId) === machineId) defaults.delete(item.documentId);
		poolCopies.set(item.id, { machineId, item, after: "move" });
		connections.wakePool();
	}
	/**
	 * Whom a document's Planner on the pool runs for: the member whose choice of the pool places it
	 * (`placesPlanner`; its creator, else the first by user id), else `userId`, who has it there by
	 * Default machine.
	 */
	function poolPlacer(channel: ChannelRecord, userId: string) {
		return poolChooser(channel) ?? userId;
	}
	/** The member whose choice of the pool places a document's Planner, if one does. */
	function poolChooser(channel: ChannelRecord) {
		return connections.choosing(POOL_CHOICE)
			.filter(value => value.documentId === channel.id && placesPlanner(channel, value.owner))
			.map(value => value.owner)
			.sort((a, b) =>
				Number(b === channel.createdBy) - Number(a === channel.createdBy)
				|| (a < b ? -1 : a > b ? 1 : 0)
			)[0];
	}
	/**
	 * Whether a pool machine can run a document's Planner the pool admitted to it: connected, able
	 * to run Planners, taking guest launches (or draining, while it keeps a busy one), and with every
	 * capability the document needs.
	 */
	function poolRunsPlanner(machineId: string, channel: ChannelRecord) {
		return connections.machine(machineId).some(value =>
			isPool(value) && runsPlanners(value) && !!value.about?.guests
			&& (!value.about.draining || drainingKeeps(machineId, channel.id))
			&& !lacking(value.about.capabilities, needsOnPool(channel.needs)).length
		);
	}
	/**
	 * What GitHub last said of `key`'s push check (the repository as it names it, when they can),
	 * asked again once SHARED_REACH_MS (a pass) or a minute (a refusal, a failed check included) is
	 * up; however many ask at once, it is asked once.
	 */
	async function reached(
		key: string,
		ask: () => Promise<ReachRepository | undefined>,
	): Promise<ReachRepository | undefined> {
		let known = reach.get(key);
		let now = auth.clock().getTime();
		if (known && known.until > now) return known.repository;
		let pending = reaching.get(key);
		if (pending) return pending;
		let asked = ask().then(repository => {
			reach.set(key, {
				ok: !!repository,
				until: now + (repository ? SHARED_REACH_MS : SHARED_RETRY_MS),
				...repository ? { repository } : {},
			});
			return repository;
		}).finally(() => reaching.delete(key));
		reaching.set(key, asked);
		return asked;
	}
	/**
	 * Whether a shared machine's owner can push to a repository, as GitHub last said with the
	 * machine's own token.
	 */
	async function ownerReaches(
		machineId: string,
		repository: ReachRepository,
	): Promise<boolean> {
		return !!await reached(reachKey(machineId, repository.id), async () => {
			try {
				let machine = await auth.machines.current(machineId);
				return pushing(
					await (await machineCaller(machine)).use(token =>
						auth.github.repositoryAccess(token, repository.owner, repository.name)
					),
					repository,
				);
			} catch (error) {
				if (!(error instanceof ExperimentError || error instanceof MachineError)) {
					console.error("chopin: could not check a shared machine's repository access -", error);
				}
				return undefined;
			}
		});
	}
	/**
	 * Ask GitHub, with each shared machine's own token, whether its owner can push to a document's
	 * repository, for a document whose creator has no machine of their own that can run its
	 * Planner, and for a machine someone chose for it or its creator favors. Whether any answer
	 * changed.
	 */
	async function reachShared(channel: ChannelRecord): Promise<boolean> {
		if (!options.planners || !auth.machines.durable || channel.parentChannelId) return false;
		let chosen = new Set(connections.chosenFor(channel.id));
		let favorite = connections.favorite(channel.createdBy);
		let own = !!ownPlannerMachine(channel);
		let changed = false;
		let asked = new Set<string>();
		for (let connection of connections.shared(channel.repositoryId, channel.createdBy)) {
			if (!runsPlanners(connection) || asked.has(connection.machineId)) continue;
			if (own && !chosen.has(connection.machineId) && connection.machineId !== favorite) continue;
			asked.add(connection.machineId);
			let known = reach.get(reachKey(connection.machineId, channel.repositoryId));
			let ok = await ownerReaches(connection.machineId, {
				id: channel.repositoryId,
				owner: channel.repositoryOwner,
				name: channel.repositoryName,
			});
			if (ok !== known?.ok) changed = true;
		}
		return changed;
	}
	/**
	 * The machines their owners share with teammates that are not `viewer`'s: those a person may
	 * see and choose, for their builds and runs wherever Chopin has machines, and for their Planner
	 * where it runs Planners on them. Checking a repository takes the machine's own token, which a
	 * machine borrows from its owner's live login under AUTH_MODE=local, so one that needs its
	 * GitHub authorization renewed is none of them.
	 */
	async function sharedByOthers(viewer: string) {
		return (await auth.machines.shared()).filter(machine =>
			machineUser(machine) !== viewer && !machine.reauthorizeAt
		);
	}
	/**
	 * Which of `machines` serve work, and where: one that is connected serves the repositories its
	 * connections say (every repository, from connector protocol 5 on, whatever checkouts it has or
	 * none), one that is not may serve any, and its owner must be able to push to the repository,
	 * as Default machine requires. A repository `candidates` names for a machine is checked with
	 * GitHub, SHARED_CHECKED_AT_ONCE at a time: `viewer`, when given, must be able to push there
	 * too and gives the repository's name. A machine that serves every repository also serves those
	 * `together` names, which both can push to already.
	 */
	async function sharedServing(
		machines: StoredMachine[],
		candidates: (machine: StoredMachine) => Promise<ReachRepository[]>,
		viewer?: (repository: ReachRepository) => Promise<ReachRepository | undefined>,
		together?: (machine: StoredMachine) => Promise<ReachRepository[]>,
	) {
		let found: Array<{ machine: StoredMachine; repositories: string[] }> = [];
		for (let machine of machines) {
			let live = connections.machine(machine.id);
			let names: string[] = [];
			let looked = await candidates(machine);
			for (let first = 0; first < looked.length; first += SHARED_CHECKED_AT_ONCE) {
				let checked = await Promise.all(
					looked.slice(first, first + SHARED_CHECKED_AT_ONCE).map(async candidate => {
						let repository = viewer ? await viewer(candidate) : candidate;
						if (!repository || live.length && !live.some(value => serves(value, repository.id))) {
							return undefined;
						}
						return await ownerReaches(machine.id, repository)
							? `${repository.owner}/${repository.name}`
							: undefined;
					}),
				);
				names.push(...checked.filter(name => name !== undefined));
			}
			if (together && (!live.length || live.some(value => value.anyRepository))) {
				names = [
					...new Set([
						...names,
						...(await together(machine)).map(value => `${value.owner}/${value.name}`),
					]),
				];
			}
			if (names.length) found.push({ machine, repositories: names });
		}
		return found;
	}
	/**
	 * What a teammate may know of a machine shared with them: its name, its owner, when it was
	 * paired (the order machines are listed in), its release and whether it is a server. Not its
	 * host, system or agent, nor anything its owner alone sets.
	 */
	async function teammateFacts(machine: StoredMachine) {
		let live = connections.machine(machine.id);
		let ownerId = connectionOwner(machine);
		let owner = await auth.storage.users.get(ownerId);
		return {
			id: machine.id,
			label: machine.label,
			teammate: true as const,
			owner: { login: owner?.login ?? ownerId, avatarUrl: owner?.avatarUrl ?? "" },
			createdAt: machine.createdAt.getTime(),
			lastSeenAt: machine.lastSeenAt.getTime(),
			version: live.find(value => value.version)?.version ?? null,
			// An offline machine keeps its server or computer icon.
			service: live.length
				? live.some(value => value.about?.service)
				: !!connections.about(machine.id)?.service,
		};
	}
	/**
	 * Whether a member's own choice places a document's Planner. A document has one Planner, so its
	 * creator's choice decides where it runs: another member's choice counts only while the creator
	 * chose no machine, and never keeps the Planner from a machine its creator chose.
	 */
	function placesPlanner(channel: ChannelRecord, userId: string) {
		return userId === channel.createdBy || !connections.chosen(channel.id, channel.createdBy);
	}
	/** The machines some member chose for a document that may run its Planner for them now. */
	function ableChoices(channel: ChannelRecord) {
		return [...new Set(connections.chosenFor(channel.id))].filter(machineId =>
			connections.choosing(machineId).some(value =>
				value.documentId === channel.id && readyFor(machineId, channel, value.owner)
			)
		);
	}
	/** Those of them that place a document's Planner: the creator's choice, else any member's. */
	function placedChoices(channel: ChannelRecord) {
		let creators = connections.chosen(channel.id, channel.createdBy);
		return ableChoices(channel).filter(machineId => !creators || machineId === creators);
	}
	/**
	 * Whether a member's stored choice places a document's Planner, while its creator chose no
	 * machine, on a machine that can run it now: Default machine is then asked for none, so the
	 * choice, which survives a restart, decides it however the machines connect afterwards. The
	 * exception is a Planner already attached (or kept with its work) on another machine: it
	 * stays there and is never interrupted by a machine that merely became able; the chosen one is
	 * asked once it ends.
	 */
	function placesElsewhere(channel: ChannelRecord) {
		let placed = placedChoices(channel);
		if (!placed.length) return false;
		let holder = options.attachments?.()?.holding(channel.id);
		return !(holder?.machineId && !placed.includes(holder.machineId));
	}
	/** The machine that runs a document's Planner for `userId`: the one they chose, else Default's. */
	function plannerMachine(channel: ChannelRecord, userId: string) {
		if (!placesPlanner(channel, userId)) return undefined;
		let chosen = connections.chosen(channel.id, userId);
		// The pool, chosen, runs it on whichever pool machine admitted it.
		if (chosen === POOL_CHOICE) {
			let machineId = poolPlannerMachine(channel, userId);
			if (machineId) defaults.set(channel.id, machineId);
			return machineId;
		}
		return chosen ?? (userId === channel.createdBy ? defaultMachine(channel) : undefined);
	}
	/**
	 * The documents whose Planner waits on a machine because a cap holds its person back there, by
	 * document: the machine, and its place among that person's that wait there.
	 */
	let plannerWaiting = new Map<string, { machineId: string; place: number }>();
	/**
	 * The person a document's Planner on a machine runs for, its requester: whoever holds it there
	 * now, else whoever the pool admitted it to a pool machine for, else the member whose stored
	 * choice of the machine places it (see `placesPlanner`), else its creator when Default machine
	 * gave it the machine. Undefined when the machine isn't asked to
	 * run it. A requester who isn't the machine's owner makes it a guest launch.
	 */
	function plannerRequester(machineId: string, channel: ChannelRecord): string | undefined {
		let holder = options.attachments?.()?.holding(channel.id);
		if (holder?.machineId === machineId) return holder.userId;
		// On a pool machine, whoever the pool admitted it there for: its choices are the pool's.
		let pooled = poolQueue.admittedTo(machineId).find(value =>
			value.id === plannerItem(channel.id)
		);
		if (pooled) return pooled.userId;
		// Of the members whose choice of the machine places it and who it may run it for, the
		// creator, else the machine's owner, else the first by user id: the same one every time.
		let owner = connections.machine(machineId)[0]?.owner;
		let placing = connections.choosing(machineId)
			.filter(value =>
				value.documentId === channel.id && placesPlanner(channel, value.owner)
				&& readyFor(machineId, channel, value.owner)
			)
			.map(value => value.owner)
			.sort((a, b) =>
				Number(b === channel.createdBy) - Number(a === channel.createdBy)
				|| Number(b === owner) - Number(a === owner) || (a < b ? -1 : a > b ? 1 : 0)
			);
		if (placing.length) return placing[0];
		return defaults.get(channel.id) === machineId ? channel.createdBy : undefined;
	}
	/**
	 * The documents whose Planner a connection should run, in the repositories it serves: those its
	 * owner chose its machine for, and those Default machine gives it (its owner's, or a teammate's
	 * when its owner shares it), except one whose Planner another account holds, which is never
	 * taken over, and a teammate's past their `caps.planners` there, where that is set.
	 */
	async function plannerDocuments(connection: Connection): Promise<PlannerAssignment[]> {
		if (!runsPlanners(connection)) return [];
		await readChoices();
		let documents: Array<PlannerAssignment & { repositoryId: string; requester: string }> = [];
		let seen = new Set<string>();
		/** Ask for a document's Planner, placed here for `requester`: whose choice or Default it is. */
		let add = async (channel: ChannelRecord, requester: string) => {
			if (seen.has(channel.id)) return;
			seen.add(channel.id);
			documents.push({
				id: channel.id,
				url: new URL(await documentUrl(channel, auth.storage.channels), auth.config.origin).href,
				repositoryId: channel.repositoryId,
				// Whose it is here, as its credentials will say.
				requester: plannerRequester(connection.machineId, channel) ?? requester,
			});
		};
		for (let { documentId, owner } of connections.choosing(connection.machineId)) {
			let channel = await auth.storage.channels.get(documentId);
			if (!channel || channel.archivedAt || !serves(connection, channel.repositoryId)) continue;
			// A teammate's choice of this machine counts only while its owner shares it and can push.
			if (owner !== connection.owner && !readyFor(connection.machineId, channel, owner)) continue;
			// A member's choice yields to the creator's, which keeps its own machine asked instead.
			if (!placesPlanner(channel, owner)) continue;
			// It runs for whoever chose the machine: another account holding it is never taken over.
			let holder = options.attachments?.()?.holding(documentId);
			if (holder && holder.userId !== owner) continue;
			// Nor one whose Planner dropped with its work kept on another machine, until it is back.
			if (holder?.disconnected && holder.machineId !== connection.machineId) continue;
			await add(channel, owner);
		}
		for (let documentId of inUse.keys()) {
			let channel = await auth.storage.channels.get(documentId);
			if (
				!channel || !serves(connection, channel.repositoryId)
				|| defaultMachine(channel) !== connection.machineId
			) continue;
			// It runs for the creator: nor one another account holds, or the creator's Planner is
			// attached to elsewhere, until that one lets go.
			let holder = options.attachments?.()?.holding(documentId);
			if (
				holder
				&& (holder.userId !== channel.createdBy
					|| (holder.attached || holder.disconnected)
						&& holder.machineId !== connection.machineId)
			) continue;
			await add(channel, channel.createdBy);
		}
		// A pool machine runs the Planners the pool admitted to it, for whoever placed each.
		for (let item of isPool(connection) ? poolQueue.admittedTo(connection.machineId) : []) {
			if (item.kind !== "planner") continue;
			let channel = await auth.storage.channels.get(item.documentId);
			if (!channel || plannerMachine(channel, item.userId) !== connection.machineId) continue;
			let holder = options.attachments?.()?.holding(item.documentId);
			if (holder && (holder.userId !== item.userId || holder.machineId !== connection.machineId)) {
				continue;
			}
			await add(channel, item.userId);
		}
		for (let documentId of options.attachments?.()?.parkedForMachine(connection.machineId) ?? []) {
			if (seen.has(documentId)) continue;
			let channel = await auth.storage.channels.get(documentId);
			if (!channel || channel.archivedAt || !serves(connection, channel.repositoryId)) continue;
			// Held for this machine by its owner, or by the teammate it runs for there.
			let holder = options.attachments?.()?.holding(documentId);
			if (
				holder && holder.userId !== connection.owner && holder.machineId !== connection.machineId
			) {
				continue;
			}
			if (holder?.disconnected && holder.machineId !== connection.machineId) continue;
			// A teammate's Planner held for the machine goes back to it only while it takes guests.
			let owners = channel.createdBy === connection.owner
				|| connections.chosen(documentId, connection.owner) === connection.machineId;
			if (!owners && !takesGuests(connection)) continue;
			await add(channel, holder?.userId ?? channel.createdBy);
		}
		// A machine that drains starts no Planner, and keeps one only while it is busy there.
		if (connection.about?.draining) {
			documents = documents.filter(document => drainingKeeps(connection.machineId, document.id));
		}
		let told = new Map(dispatched.get(connection.machineId));
		// Where `caps.planners` is set, a teammate runs at most that many Planners on a machine that
		// isn't theirs: those it runs already keep running, and another waits, told its place among
		// theirs (`plannerWaiting`), until one of theirs stops.
		let placed = new Map<string, number>();
		let held = new Map<string, number>();
		let capped = new Map<string, number>();
		for (
			let document of documents.toSorted((a, b) => Number(told.has(b.id)) - Number(told.has(a.id)))
		) {
			if (document.requester === connection.owner) continue;
			let count = placed.get(document.requester) ?? 0;
			if (under(connections.caps.planners, count)) {
				placed.set(document.requester, count + 1);
				continue;
			}
			// Its place among that person's that wait here.
			let place = (held.get(document.requester) ?? 0) + 1;
			held.set(document.requester, place);
			capped.set(document.id, place);
		}
		// Those whose place in line changed are told so.
		for (let [documentId, waiting] of plannerWaiting) {
			if (waiting.machineId !== connection.machineId || capped.has(documentId)) continue;
			plannerWaiting.delete(documentId);
			options.plannerStatus?.(documentId);
		}
		for (let [documentId, place] of capped) {
			let was = plannerWaiting.get(documentId);
			if (was?.machineId === connection.machineId && was.place === place) continue;
			plannerWaiting.set(documentId, { machineId: connection.machineId, place });
			options.plannerStatus?.(documentId);
		}
		documents = documents.filter(document => !capped.has(document.id));
		// Whether each goes to this machine as a teammate's, so that withdrawing it before its first
		// credential still keeps the owner from being given one for it.
		for (let document of documents) {
			let key = `${connection.machineId}\u0000${document.id}`;
			if (document.requester !== connection.owner) guestDispatched.add(key);
			else guestDispatched.delete(key);
		}
		let wanted = new Set(documents.map(document => document.id));
		for (let [documentId, repositoryId] of told) {
			if (!serves(connection, repositoryId) || wanted.has(documentId)) continue;
			// No longer asked, as another account now holds it: a credential it got stops working.
			await withdrawPlanner(connection.machineId, documentId);
			forgetStartFailure(documentId, connection.machineId);
			told.delete(documentId);
		}
		for (let document of documents) told.set(document.id, document.repositoryId);
		if (told.size) dispatched.set(connection.machineId, told);
		else dispatched.delete(connection.machineId);
		return documents.map(({ id, url }) => ({ id, url }));
	}
	/**
	 * Someone uses a document: they opened it, or asked its Planner for something. On Default
	 * machine its creator's machine is asked to run its Planner, if none is yet. A child's Planner
	 * is its root's. `ask` asks the machines again even if this document is already in use, which
	 * is what a person pressing for a Planner that is not there is owed.
	 */
	async function plannerUsed(documentId: string, ask = false) {
		if (!options.planners || !auth.machines.durable) return;
		let channel = await auth.storage.channels.get(documentId);
		if (channel?.parentChannelId) {
			channel = await auth.storage.channels.get(channel.parentChannelId);
		}
		if (!channel || channel.archivedAt) return;
		let fresh = !inUse.has(channel.id);
		inUse.set(channel.id, auth.clock().getTime());
		await readChoices().catch(() => {});
		// A creator with no machine of their own may get a teammate's shared one, checked anew here.
		let reached = await reachShared(channel);
		if (!fresh && !reached && !ask) return;
		if (ask) {
			// Whoever asked is owed an attempt now: the machine that will start it hears so, and its
			// connector cuts the wait of a backend that exited. Nothing is said for a Planner that is
			// attached or held, which `plannerStarting` leaves out.
			let starting = await plannerStarting(channel.id);
			if (starting) {
				let asked = retryAsked.get(starting.machineId) ?? new Map<string, number>();
				asked.set(channel.id, auth.clock().getTime());
				retryAsked.set(starting.machineId, asked);
			}
		}
		connections.wake(channel.repositoryId);
		options.plannerStatus?.(channel.id);
	}
	/**
	 * Whose machine is about to run a document's Planner, when nothing holds it yet: one chosen for
	 * it, or Default machine's, that can run Planners now, which launch it waits on once one has
	 * exited before attaching (`attempt`, one more than the launches in a row that did), and why its
	 * backend keeps failing to start once it has more than once in a row; or, while a cap holds its
	 * person back there (`caps.planners`), its place among theirs that wait there (`waiting`), and
	 * nothing of launches, as none is tried; or, while it waits in the pool's line for a pool machine
	 * with room, the pool (`POOL_CHOICE`) and its place in that line. Undefined when no machine will.
	 */
	async function plannerStarting(
		documentId: string,
	): Promise<
		{
			login: string;
			machineId: string;
			attempt?: number;
			failure?: Session.PlannerStartFailure;
			waiting?: number;
		} | undefined
	> {
		if (!options.planners || !auth.machines.durable) return undefined;
		if (options.attachments?.()?.holding(documentId)) return undefined;
		let channel = await auth.storage.channels.get(documentId);
		if (!channel || channel.archivedAt) return undefined;
		await readChoices().catch(() => {});
		let fallback = defaultMachine(channel);
		// A machine chosen for it starts it for whoever chose it, if that machine may run it for them.
		for (let machineId of [...placedChoices(channel), ...fallback ? [fallback] : []]) {
			let live = connections.machine(machineId).find(value =>
				serves(value, channel.repositoryId) && runsPlanners(value)
			);
			if (!live) continue;
			let waiting = plannerWaiting.get(documentId);
			if (waiting?.machineId === machineId) {
				return { login: live.login, machineId, waiting: waiting.place };
			}
			// What the connector said, else what Chopin saw: the launches that ended without attaching,
			// and the time that has passed, which a connector that never answers cannot report.
			let trail = startTrail(documentId, machineId);
			let reported = startFailures.get(documentId)?.get(machineId);
			let ended = reported?.attempts ?? Math.max(0, trail.launches - 1);
			let told = reported
				? ended >= PLANNER_FAILURE_SHOWN_AT
				: ended >= PLANNER_FAILURE_SHOWN_AT || stalled(trail);
			return {
				login: live.login,
				machineId,
				...(ended ? { attempt: ended + 1 } : {}),
				...(told
					? {
						failure: {
							attempts: ended,
							reason: reported?.reason ?? silentReason(trail.launches, live.version),
							at: new Date(reported?.at ?? trail.lastLaunch ?? trail.since).toISOString(),
						},
					}
					: {}),
			};
		}
		// Waiting in the pool's line for a pool machine with room: its place there.
		let position = poolQueue.position(plannerItem(documentId));
		if (position !== undefined) {
			return { login: POOL_LOGIN, machineId: POOL_CHOICE, waiting: position };
		}
		return undefined;
	}
	/**
	 * A document stops being used once nobody has had it open, and its Planner has been replying
	 * to nobody and waiting on no question, for PLANNER_IDLE_MS: the machine
	 * Default machine gave its Planner stops running it. Work under way and a question never
	 * time out by this route, however long they take.
	 */
	async function plannersIdle() {
		let now = auth.clock().getTime();
		for (let [documentId, seen] of inUse) {
			let attached = options.attachments?.();
			if (
				options.documentOpen?.(documentId) || attached?.waiting(documentId)
				|| attached?.busy(documentId)
			) {
				inUse.set(documentId, now);
				continue;
			}
			if (now - seen < PLANNER_IDLE_MS) continue;
			inUse.delete(documentId);
			let machineId = defaults.get(documentId);
			defaults.delete(documentId);
			if (!machineId) continue;
			await stopPlanners(
				machineId,
				label =>
					`Nobody has used this document for ${
						PLANNER_IDLE_MS / 60_000
					} minutes, so ${label} stopped running its Planner.`,
				id => id !== documentId,
				documentId,
			);
		}
	}
	/**
	 * Ask a document's Planner of Default machine again, after its creator's favorite or choice
	 * changed: where it ran stops, unless that is where it runs now.
	 */
	async function redefault(channel: ChannelRecord, message: (label: string) => string) {
		let before = defaults.get(channel.id);
		defaults.delete(channel.id);
		let after = plannerMachine(channel, channel.createdBy);
		if (before && before !== after) {
			await stopPlanners(before, message, id => id !== channel.id, channel.id);
		}
		connections.wake(channel.repositoryId);
		options.plannerStatus?.(channel.id);
	}
	/** The documents in use whose Planner `owner`'s machines may run on Default machine. */
	async function created(owner: string) {
		let found: ChannelRecord[] = [];
		for (let documentId of inUse.keys()) {
			let channel = await auth.storage.channels.get(documentId);
			if (channel?.createdBy === owner) found.push(channel);
		}
		return found;
	}
	/**
	 * The machines, other than `keep`, that run a document's Planner, were asked to, or were
	 * `placing` it by a member's choice before `by` chose where it runs: the choices other members
	 * made of them go, so none takes it back, even one whose connector had not been asked yet.
	 * Those machines, to be stopped.
	 */
	async function displaced(
		channel: ChannelRecord,
		by: string,
		keep: Array<string | undefined>,
		placing: string[],
	) {
		let holder = options.attachments?.()?.holding(channel.id);
		let found = new Set([
			...dispatched.entries().filter(([, told]) => told.has(channel.id)).map(([id]) => id),
			...holder?.machineId ? [holder.machineId] : [],
			...placing,
		]);
		for (let machineId of keep) if (machineId) found.delete(machineId);
		for (let machineId of found) {
			for (let chooser of connections.choosing(machineId)) {
				if (chooser.documentId !== channel.id || chooser.owner === by) continue;
				await auth.storage.machines.choose(
					{ channelId: channel.id, userId: chooser.owner },
					auth.clock(),
				);
				connections.choose(channel.id, chooser.owner, undefined);
				options.chosen?.(channel.id, chooser.owner);
			}
		}
		return found;
	}
	/** Stop a document's Planner on `machines`, saying who chose otherwise: `chose` names them. */
	async function stopDisplaced(channel: ChannelRecord, machines: Iterable<string>, chose: string) {
		for (let machineId of machines) {
			await stopPlanners(
				machineId,
				label => `${chose} for this document, so ${label} stopped running its Planner.`,
				documentId => documentId !== channel.id,
				channel.id,
			);
		}
	}
	/**
	 * Stop the Planner backends `machineId` was told to run, except where `keep` says otherwise:
	 * its credentials are withdrawn, then its attached link is refused with `message` and closed.
	 * Its connector, asked again, no longer runs them either. The credentials for `documentId` are
	 * withdrawn even when nothing tracks the machine for it any more.
	 */
	async function stopPlanners(
		machineId: string,
		message: (label: string) => string,
		keep: (documentId: string, repositoryId: string) => boolean = () => false,
		documentId?: string,
	) {
		let told = dispatched.get(machineId);
		// Why each stopped is recorded before storage is waited on: a connector that asks while its
		// credentials are being forgotten must already be told.
		let stopping: Array<[string, string]> = [];
		if (told) {
			let label = (await auth.storage.machines.get(machineId))?.label ?? "The machine";
			for (let [id, repositoryId] of told) {
				if (keep(id, repositoryId)) continue;
				told.delete(id);
				let reason = message(label);
				let reasons = stopReasons.get(machineId) ?? new Map<string, string>();
				reasons.set(id, reason);
				stopReasons.set(machineId, reasons);
				stopping.push([id, reason]);
			}
		}
		if (documentId) {
			await withdrawPlanner(machineId, documentId);
			forgetStartFailure(documentId, machineId);
		}
		for (let [id, reason] of stopping) {
			await withdrawPlanner(machineId, id);
			forgetStartFailure(id, machineId);
			await options.attachments?.()?.stopMachine(id, machineId, reason);
		}
		if (told && !told.size) dispatched.delete(machineId);
	}
	/**
	 * Ends the copy of a launch a machine had, in the step Chopin takes the launch from that machine
	 * (re-queues a run, or moves or clears a Planner), before it may start anywhere again: a copy
	 * that runs on there, as in a microVM whose connector no longer answers, holds only dead
	 * credentials. A run's GitHub App tokens there are revoked, its AI launches there end and its
	 * repository login there is dropped; its run and MCP credentials stop with the claim the caller
	 * takes from it. A Planner is withdrawn from the machine (its credentials, App tokens and
	 * repository login) and its hold there ends, attached, parked or in its grace period, which ends
	 * its sessions' AI launches. Only that machine's copy: the same run on the machine it went to
	 * since is left alone. Rejects when storage can't end something now: the caller must not admit
	 * the launch anywhere until a call succeeds (this process admits nothing more for an AI launch
	 * whose end it asked meanwhile).
	 */
	async function endLaunchCopy(
		machineId: string,
		item: { kind: "planner" | "run"; id: string; documentId: string },
	): Promise<void> {
		let ended: Array<Promise<unknown> | undefined>;
		if (item.kind === "run") {
			appTokens?.endedOn(item.id, machineId);
			ended = [
				options.ai?.()?.endOwnedBy(`run:${item.id}`, machineId),
				options.repositoryStores?.endSlot(machineId, {
					kind: "run",
					documentId: item.documentId,
					runId: item.id,
				}),
			];
		} else {
			let label = (await auth.storage.machines.get(machineId))?.label ?? "The machine";
			let reason = `Chopin moved this document's Planner off ${label}.`;
			// What the machine was told, and its link there: best effort, as any stopped Planner's.
			await stopPlanners(machineId, () => reason, id => id !== item.documentId);
			appTokens?.plannerEnded(machineId, item.documentId);
			ended = [
				options.planners?.withdraw(machineId, item.documentId),
				options.repositoryStores?.withdrawn(machineId, item.documentId),
				options.attachments?.()?.endMachine(item.documentId, machineId, reason),
			];
		}
		let settled = await Promise.allSettled(ended);
		let refused = settled.find(result => result.status === "rejected");
		if (refused) throw refused.reason;
	}
	/**
	 * One of `owner`'s machines connected, disconnected, or was shared or no longer: the documents
	 * it may run the Planner of, chosen for it or on Default machine (any in use when it is
	 * `shared`), are asked again and say who starts their Planner now.
	 */
	async function plannersMoved(machineId: string, owner: string, shared = false) {
		let documents = new Set(
			connections.choosing(machineId).map(value => value.documentId),
		);
		for (let channel of await created(owner)) documents.add(channel.id);
		if (shared) {
			for (let documentId of inUse.keys()) {
				let channel = await auth.storage.channels.get(documentId);
				if (!channel || channel.createdBy === owner) continue;
				await reachShared(channel);
				documents.add(channel.id);
			}
		}
		for (let documentId of documents) {
			let channel = await auth.storage.channels.get(documentId);
			if (channel) connections.wake(channel.repositoryId);
			options.plannerStatus?.(documentId);
		}
	}
	/**
	 * A connection ended: its machine's Planners stop in each repository it served that none of the
	 * machine's other connections able to run Planners serves, and Default machine's move on.
	 */
	connections.onEnded = connection => {
		toldUrls.delete(connection.id);
		let others = connections.machine(connection.machineId).filter(runsPlanners);
		void stopPlanners(
			connection.machineId,
			label => `${label} disconnected from Chopin, so it stopped running this document's Planner.`,
			// A machine that went quiet may only be asleep: a Planner with work kept for it stays.
			(documentId, repositoryId) =>
				!serves(connection, repositoryId) || others.some(value => serves(value, repositoryId))
				|| !!options.attachments?.()?.keeping(documentId),
		).then(() => plannersMoved(connection.machineId, connection.owner, !!connection.shared)).catch(
			error => console.error("chopin: could not stop a disconnected machine's Planner -", error),
		);
		// A pool machine with no connection left is lost: what the pool admitted there goes back in
		// its line, or ends saying so.
		if (isPool(connection) && !connections.machine(connection.machineId).length) {
			void poolMachineLost(connection.machineId).catch(error =>
				console.error("chopin: could not hand back a lost pool machine's work -", error)
			);
		}
	};
	/**
	 * Admit to a pool machine what it can take now from the pool's line, one item at a time under
	 * the pool's lock, each bound to it in storage before the next is admitted: a build or an
	 * investigation moves from the pool to this connection. What no longer waits is let go.
	 */
	async function admitPool(connection: Connection): Promise<boolean> {
		if (!isPool(connection) || !takesGuests(connection)) return false;
		let admitted = false;
		await connections.locked("pool", async () => {
			await settlePool();
			let admitAll = async () => {
				for (
					let item = poolQueue.admit(connection.machineId);
					item;
					item = poolQueue.admit(connection.machineId)
				) {
					if (await bindPool(item, connection)) {
						admitted = true;
						// Busy now: however soon it ends, its idle time counts from then.
						poolIdleSince.delete(connection.machineId);
					} else poolQueue.unadmit(item.id);
				}
			};
			await admitAll();
			// What still waits may take the room of a Planner idle here long enough (G1).
			if (await yieldIdlePlanner(connection)) await admitAll();
		});
		return admitted;
	}
	/**
	 * Stop one Planner the pool placed on this machine that has been idle `POOL_PLANNER_YIELD_MS`,
	 * when its room is what the item admission would take next here needs (`PoolQueue.yieldFor`):
	 * without it, idle Planners would fill the pool and work waiting behind them never run. Its
	 * placement goes, so it no longer counts against its person's cap; it is placed again, on any
	 * pool machine with room, when it is next used, and resumes from its session store.
	 */
	async function yieldIdlePlanner(connection: Connection) {
		let machineId = connection.machineId;
		let now = auth.clock().getTime();
		let here = poolQueue.admittedTo(machineId);
		let idle = here.filter(item =>
			item.kind === "planner" && now - (poolIdle.get(item.id) ?? now) >= POOL_PLANNER_YIELD_MS
		);
		if (!idle.length) return false;
		// Only for what admission would take next here: never for someone their cap holds back.
		let yielded = poolQueue.yieldFor(machineId, idle);
		if (!yielded) return false;
		// Idle still: a turn or a question that started since it was last seen idle keeps it.
		let attached = options.attachments?.();
		if (attached?.busy(yielded.documentId) || attached?.waiting(yielded.documentId)) {
			poolIdle.delete(yielded.id);
			return false;
		}
		await stopPlanners(
			machineId,
			label =>
				`Nobody used this document's Planner for a while, so ${label} let someone else's work `
				+ "run in its place. It starts again on the pool the next time it's used.",
			documentId => documentId !== yielded.documentId,
			yielded.documentId,
		);
		// Its room frees only once its copy there has ended: until then it holds the machine, and
		// nothing new is admitted in its place.
		try {
			await endLaunchCopy(machineId, yielded);
		} catch (error) {
			console.error("chopin: could not end an idle Planner's copy on its pool machine -", error);
			return false;
		}
		poolQueue.release(yielded.id);
		poolIdle.delete(yielded.id);
		if (defaults.get(yielded.documentId) === machineId) defaults.delete(yielded.documentId);
		return true;
	}
	/** Bind an item the pool admitted to a pool machine's connection; false when it no longer waits. */
	async function bindPool(item: PoolItem, connection: Connection): Promise<boolean> {
		if (item.kind === "planner") {
			let channel = await auth.storage.channels.get(item.documentId);
			if (!channel || !wantsPoolPlanner(channel, item.userId)) return false;
			// Placed here, before the machine's next Planner poll asks for it.
			defaults.set(channel.id, connection.machineId);
			poolIdle.delete(item.id);
			connections.wakeMachine(connection.machineId);
			options.plannerStatus?.(channel.id);
			return true;
		}
		let investigation = await service.store.get(item.id);
		if (investigation) {
			let placed = false;
			await service.mutate(item.id, value => {
				if (value.state !== "queued" || value.connectionId !== POOL_CHOICE) return;
				value.connectionId = connection.id;
				placed = true;
			});
			if (placed) connections.wakeMachine(connection.machineId);
			return placed;
		}
		return !!await options.implementations?.()?.placePool(item.documentId, item.id, connection);
	}
	/**
	 * Let go of what the pool counts but no longer runs or waits: a build or investigation that
	 * ended, or was stopped while it waited. Every way a launch ends passes here, so none keeps its
	 * person's cap or its machine's room.
	 */
	async function settlePool() {
		// What a machine ran before this process started is known, and kept or ended, first.
		await claimPool();
		// What ends on a machine counts as its last work: it has been idle since then.
		let release = (item: PoolItem) => {
			let machineId = poolQueue.machineOf(item.id);
			if (machineId !== undefined) poolIdleSince.delete(machineId);
			poolQueue.release(item.id);
		};
		// What a machine left behind ends first, and only then may go anywhere again.
		for (let { machineId, item, after } of poolCopies.values()) {
			if (!await endPoolCopy(machineId, item, after)) continue;
			if (after === "lost") await poolItemLost(machineId, item);
			// A Planner that moved waits in line again once its document is asked about.
			else options.plannerStatus?.(item.documentId);
		}
		for (let item of [...poolQueue.admitted(), ...poolQueue.waiting()]) {
			if (item.kind === "planner") {
				let channel = await auth.storage.channels.get(item.documentId);
				let machineId = poolQueue.machineOf(item.id);
				if (!channel || !wantsPoolPlanner(channel, item.userId)) {
					release(item);
					poolIdle.delete(item.id);
				} else if (machineId !== undefined && !poolRunsPlanner(machineId, channel)) {
					// Its machine can no longer run it, as one that drains while it is idle: it moves, so
					// it never holds that machine, and its room, for nothing.
					movePoolPlanner(item, machineId);
					if (await endPoolCopy(machineId, item, "move")) options.plannerStatus?.(item.documentId);
				} else if (machineId !== undefined) {
					// Since when it has neither replied nor waited on a question.
					let attached = options.attachments?.();
					if (attached?.busy(item.documentId) || attached?.waiting(item.documentId)) {
						poolIdle.delete(item.id);
					} else if (!poolIdle.has(item.id)) poolIdle.set(item.id, auth.clock().getTime());
				}
				continue;
			}
			let waits = poolQueue.machineOf(item.id) === undefined;
			let investigation = await service.store.get(item.id);
			let live = investigation
				? (waits ? ["queued"] : ["queued", "running", "publishing"]).includes(investigation.state)
					&& (!waits || investigation.connectionId === POOL_CHOICE)
				: await options.implementations?.()?.poolBuild(item.documentId, item.id).then(build =>
					!!build && (!waits || build.state === "queued" && build.connectionId === POOL_CHOICE)
				);
			if (!live) release(item);
		}
	}
	/**
	 * A pool machine is gone: what the pool admitted there goes back in its line ahead of what was
	 * asked for after it, unless it had started, when it ends saying so: a build as `MACHINE_LOST`,
	 * an investigation as interrupted (as any machine's disconnection ends one).
	 */
	async function poolMachineLost(machineId: string) {
		await connections.locked("pool", async () => {
			// A Planner it ran before a start, not kept since, needn't wait out its time.
			for (let [id, { machineId: on, item }] of poolUnclaimed) {
				if (on !== machineId) continue;
				poolUnclaimed.delete(id);
				if (await endPoolCopy(machineId, item, "lost")) await poolItemLost(machineId, item);
			}
			for (let item of poolQueue.machineLost(machineId)) {
				if (await endPoolCopy(machineId, item, "lost")) await poolItemLost(machineId, item);
			}
		});
		connections.wakePool();
	}
	/**
	 * The launches the pool took from a machine whose copy there Chopin couldn't end yet, by pool
	 * item: the machine, the item, and what follows once the copy ends: its machine was lost, so it
	 * is put back in line or reported (`lost`), or a Planner moved, and waits in line again when next
	 * asked about (`move`). None of them is admitted anywhere meanwhile; `settlePool` asks again
	 * before each admission.
	 */
	let poolCopies = new Map<string, { machineId: string; item: PoolItem; after: "lost" | "move" }>();
	/**
	 * Planners a pool machine held before this process started, by pool item, whose machine hasn't
	 * connected since to keep them: each is admitted nowhere meanwhile. Once its machine connects,
	 * it is adopted there, where it runs; past POOL_RECOVERY_MS its copy there is ended
	 * (`poolCopies`) before it waits in line again, so no other machine starts it while that copy
	 * holds live credentials. Found once, from the Planner credentials and holds storage keeps.
	 */
	let poolUnclaimed = new Map<string, { machineId: string; item: PoolItem; until: number }>();
	let poolRecovery: Promise<void> | undefined;
	function recoverPool() {
		poolRecovery ??= (async () => {
			let now = auth.clock();
			let pool = new Set((await auth.storage.machines.pool()).map(machine => machine.id));
			if (!pool.size) return;
			// Expired ones too, while what their launch was given may still last.
			let found = (await auth.storage.plannerCredentials.live(
				new Date(now.getTime() - PLANNER_CREDENTIAL_KEPT_MS),
			))
				.filter(value => pool.has(value.machineId) && value.requester !== undefined)
				.map(value => ({
					machineId: value.machineId,
					documentId: value.channelId,
					requester: value.requester!,
				}));
			for (let machineId of pool) {
				for (let documentId of options.attachments?.()?.parkedForMachine(machineId) ?? []) {
					let holder = options.attachments?.()?.holding(documentId);
					if (holder) found.push({ machineId, documentId, requester: holder.userId });
				}
			}
			for (let { machineId, documentId, requester } of found) {
				let id = plannerItem(documentId);
				if (poolUnclaimed.has(id) || poolCopies.has(id)) continue;
				let channel = await auth.storage.channels.get(documentId);
				if (!channel) continue;
				// Asked for again before this was read: it waits for its old copy first.
				poolQueue.cancel(id);
				poolUnclaimed.set(id, {
					machineId,
					item: {
						id,
						kind: "planner",
						userId: requester,
						documentId,
						repositoryId: channel.repositoryId,
						at: now.getTime(),
						needs: needsOnPool(channel.needs),
					},
					until: now.getTime() + POOL_RECOVERY_MS,
				});
			}
		})().catch(error => {
			poolRecovery = undefined;
			throw error;
		});
		return poolRecovery;
	}
	/**
	 * The Planners found at start (`poolUnclaimed`): adopted where their machine is connected again,
	 * or, past their time, sent to have their copy there ended before they wait in line again.
	 */
	async function claimPool() {
		await recoverPool();
		let now = auth.clock().getTime();
		for (let [id, { machineId, item, until }] of poolUnclaimed) {
			if (connections.machine(machineId).some(isPool)) {
				poolUnclaimed.delete(id);
				poolQueue.adopt(item, machineId);
				defaults.set(item.documentId, machineId);
			} else if (now >= until) {
				poolUnclaimed.delete(id);
				poolCopies.set(id, { machineId, item, after: "lost" });
			}
		}
	}
	/**
	 * End the copy a launch the pool took from a machine left there, should it run on unheard, so it
	 * holds only dead credentials before it may start anywhere again (G5). True once it is ended;
	 * false, with the item kept in `poolCopies`, while storage can't end it.
	 */
	async function endPoolCopy(machineId: string, item: PoolItem, after: "lost" | "move") {
		try {
			await endLaunchCopy(machineId, item);
		} catch (error) {
			console.error("chopin: could not end a launch's copy on the pool machine it left -", error);
			poolCopies.set(item.id, { machineId, item, after });
			return false;
		}
		poolCopies.delete(item.id);
		return true;
	}
	/**
	 * A launch the pool admitted to a machine that was lost, its copy there ended: it goes back in
	 * the pool's line, or ends saying so if it had started.
	 */
	async function poolItemLost(machineId: string, item: PoolItem) {
		if (item.kind === "planner") {
			// Its placement goes, and the hold of its link there with it, so the machine that takes it
			// next can attach; it waits again in the pool's line, at its place.
			if (defaults.get(item.documentId) === machineId) defaults.delete(item.documentId);
			await options.attachments?.()?.stopMachine(item.documentId, machineId, poolLostReason);
			poolIdle.delete(item.id);
			let channel = await auth.storage.channels.get(item.documentId);
			if (channel && wantsPoolPlanner(channel, item.userId)) poolQueue.enqueue(item);
			return;
		}
		let investigation = await service.store.get(item.id);
		let requeued = false;
		if (investigation) {
			await service.mutate(item.id, value => {
				if (value.state !== "queued" || value.connectionId === POOL_CHOICE) return;
				value.connectionId = POOL_CHOICE;
				requeued = true;
			});
			// One that had started ends, saying why.
			let now = await service.store.get(item.id);
			if (!requeued && now && ["running", "publishing"].includes(now.state)) {
				await service.stop(item.id, "interrupted", POOL_INVESTIGATION_LOST);
			}
		} else {
			requeued = await options.implementations?.()?.lostPool(
				item.documentId,
				item.id,
				machineId,
			) === "requeued";
		}
		if (requeued) poolQueue.enqueue(item);
	}
	async function mutationAllowed(id: string) {
		if (options.canMutate && !await options.canMutate(id)) fail("document-locked");
	}
	/** A published investigation's views and decisions are also reachable from its child. */
	async function owned(id: string, documentId: string) {
		let value = await service.store.get(id);
		if (!value || value.documentId !== documentId && value.childId !== documentId) {
			fail("not-found");
		}
		return value;
	}
	/** A child's evidence decisions belong to the parent's record, so its build lock applies too. */
	async function parentAllowed(value: Investigation, documentId: string) {
		if (value.documentId !== documentId) await mutationAllowed(value.documentId);
	}
	async function published(value: Investigation) {
		let child = value.childId ? await auth.storage.channels.get(value.childId) : undefined;
		let locked = !!options.canMutate && !await options.canMutate(value.documentId);
		return {
			...publicInvestigation(value),
			...(locked ? { locked } : {}),
			...(child && value.result
				? {
					child: {
						id: child.id,
						title: child.title,
						slug: child.slug,
						summary: investigationSummary(value.brief, value.result),
					},
				}
				: {}),
		};
	}
	function route(
		method: string,
		path: string,
		action: (request: Request, params: Readonly<Record<string, string>>) => Promise<Response>,
	) {
		router.on(method, path, async (request, _url, params) => {
			try {
				if (
					request.headers.has("origin") && !ownOrigin(auth.config, request.headers.get("origin"))
				) {
					fail("origin-forbidden");
				}
				if (
					method !== "GET" && request.headers.has("cookie")
					&& !ownOrigin(auth.config, request.headers.get("origin"))
				) fail("origin-forbidden");
				return await action(request, params);
			} catch (error) {
				let code = error instanceof ExperimentError
					? error.code
					: error instanceof z.ZodError || error instanceof SyntaxError
					? "invalid-request"
					: "unavailable";
				return json(
					{
						error: code,
						...(error instanceof ExperimentError && error.message !== code
							? { message: error.message }
							: {}),
						...(code === CONNECTOR_UPDATE_REQUIRED ? versions : {}),
					},
					code === "authentication-required"
						|| code.startsWith("machine-") && code !== "machine-offline"
							&& code !== "machine-unavailable" && code !== "machine-choice-unavailable"
						? 401
						: code.includes("forbidden") || code === "pairing-key-invalid"
								|| code === "pool-key-invalid" || code === "operator-required"
								|| code === "attestation-invalid" || code === "attestation-not-a-vm"
						? 403
						: code === "not-found" || code === "pool-disabled" || code === "attestation-disabled"
						? 404
						: code === "pairing-key-rate-limited"
						? 429
						: code === "unavailable" || code === "machine-choice-unavailable"
						? 503
						: 409,
				);
			}
		});
	}
	/** What a connector should run: the protocols spoken here and the recommended release. */
	let versions = { protocol: CONNECTOR_PROTOCOLS, version: recommended ?? null };
	// `ai` says the Planners this Chopin asks machines to run take their sessions' models from
	// people's AI accounts in it, so a connector starts its spare Planners that way from the start.
	route("GET", "/api/connector/version", async () =>
		json({
			...versions,
			...(options.ai?.() && options.planners && auth.machines.durable ? { ai: "chopin" } : {}),
		}));
	route("POST", "/api/connector/pairings", async request => {
		compatible(request, auth.config.origin, recommended);
		let asked = await body(request);
		if (asked && typeof asked === "object" && "attestation" in asked) {
			return json(await attested(attestedPairingSchema.parse(asked).attestation));
		}
		let { key, pool, ...input } = pairingSchema.parse(asked);
		if (pool) return json(await pooled(key, input.label));
		if (key !== undefined) return json(await keyed(key, input));
		let created = connections.create(input);
		return json({ ...created, url: `${auth.config.origin}${MACHINES_PATH}?pairing=${created.id}` });
	});
	/**
	 * A signed-in person mints a single-use key that pairs one machine as them, as approving its
	 * pairing would. Where machines hold their own GitHub authorization, GitHub authorizes the next
	 * machine first, in the browser, and the key carries that authorization to the machine. The
	 * key also carries the person's choice of automatic work, as the pairing card's checkbox does.
	 */
	route("POST", "/api/connector/pairing-keys", async request => {
		let { autoRun, shared } = z.object({
			autoRun: z.boolean().optional(),
			shared: z.boolean().optional(),
		}).strict().parse(await body(request));
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		if (auth.machines.durable && !keys.authorized(session.user.id, session.session.id)) {
			return json({ authorize: "/auth/github/connector?key" });
		}
		return json(keys.mint(session.user.id, session.session.id, autoRun, shared));
	});
	/**
	 * Pair a machine with a key: approved at once as the key's owner, with automatic work as they
	 * chose when minting it (off unless they turned it on), and
	 * a checkout only one the owner can push to, all as approving in the browser would. The key is
	 * spent only once those checks pass, or at once if its owner is no longer admitted here.
	 */
	async function keyed(key: string, input: z.infer<typeof pairingSchema>) {
		let { userId, grant } = keys.peek(key);
		let caller: Caller;
		if (auth.machines.durable) {
			if (!grant) fail("pairing-key-invalid");
			// The allowed users and organizations, as now rather than as when the key was minted.
			if (!await admitted(userId, grant.accessToken)) {
				keys.take(key);
				fail("pairing-account-forbidden");
			}
			caller = { userId, use: operation => operation(grant.accessToken) };
		} else {
			let session = await auth.sessions.forUser(userId);
			if (!session) fail("owner-sign-in-required");
			caller = browser(session);
		}
		let repository = input.repository
			? await repositoryWrite(caller, input.repository)
			: undefined;
		let spent = keys.take(key);
		let { token } = await auth.machines.pair({
			userId,
			label: input.label,
			repositories: repository && input.repository && input.commit
				? [{
					repositoryId: repository.id,
					repository: input.repository,
					commit: input.commit,
					...(input.branch ? { branch: input.branch } : {}),
				}]
				: [],
			autoRun: spent.autoRun,
			...(spent.shared ? { shared: true } : {}),
			...(spent.grant && auth.machines.durable ? { grant: spent.grant } : {}),
		});
		return { token };
	}
	/**
	 * Pair a pool machine with an operator's one-time key (`chopin_pk_…`), minted for this label: the
	 * key is spent in one fenced write, so of two pairings with it one gets through, and the machine
	 * is paired with no owner, no GitHub authorization and no repositories of its own. A live pool
	 * machine with the same label is revoked first, its launches ended or moved as any revoked
	 * machine's are: the fresh key replaces it. `pool-disabled` where no operators are set, and
	 * `pool-key-invalid` for a key that is unknown, spent, expired or for another label.
	 */
	async function pooled(key: string | undefined, label: string) {
		if (!auth.config.operators?.size) fail("pool-disabled");
		if (!key?.startsWith(POOL_KEY_PREFIX)) fail("pool-key-invalid");
		let keyId = await auth.storage.pool.spendPairingKey(
			options.lease(),
			sha256(key),
			label,
			auth.clock(),
		);
		if (!keyId) fail("pool-key-invalid");
		for (let older of await auth.storage.machines.pool()) {
			if (older.label !== label || older.revokedAt) continue;
			let revoked = await auth.machines.revokePool(older.id).catch((error: unknown) => {
				if (error instanceof MachineCutoffError) return error;
				throw error;
			});
			await disconnectMachine(older.id);
			if (revoked instanceof MachineCutoffError) {
				fail(
					"unavailable",
					`Chopin couldn't finish ending the pool machine ${label} paired before.`,
				);
			}
		}
		let { machine, token } = await auth.machines.pairPool(label);
		await auth.storage.pool.pairedWith(keyId, machine.id);
		return { token };
	}
	/**
	 * Pair a pool machine with its Azure managed identity's attestation (see `pool-attestation.ts`),
	 * labelled by its VM's name, with the VM's resource ID kept. A VM pairs so once, ever: another
	 * pairing of it, at the same time or after its machine was revoked or retired, is refused with
	 * `attestation-in-use`, so a retired VM not yet deleted can't come back for work. An operator's
	 * one-time key pairs a VM that was reimaged. `attestation-disabled` where Chopin isn't set up
	 * for attestation. Which check failed is logged, never told.
	 */
	async function attested(token: string) {
		let config = auth.config.poolAttestation;
		if (!config) fail("attestation-disabled");
		let keys = tenantKeys ??= options.tenantKeys ?? new TenantKeys(config.tenant);
		let vm;
		try {
			vm = await attestedMachine(config, keys, token, auth.clock().getTime());
		} catch (error) {
			if (!(error instanceof AttestationRefused)) {
				// The tenant's keys couldn't be read: no refusal of the machine, which asks again.
				console.warn(
					"chopin: a pool machine's attestation couldn't be checked -",
					error instanceof Error ? error.message : "unknown error",
				);
				fail("unavailable", "Chopin couldn't read the tenant's keys. Try again in a moment.");
			}
			console.warn(`chopin: a pool machine's attestation was refused: ${error.check}`);
			fail(error.code);
		}
		// Its row of pool attestations, written with the machine's, is the gate: storage refuses a
		// second pairing of one VM, however close, and one of a fenced VM.
		let paired = await auth.machines.pairPool(vm.name, vm.resourceId).catch((error: unknown) => {
			if (error instanceof StorageError && error.failure === "conflict") fail("attestation-in-use");
			throw error;
		});
		console.info(`chopin: pool machine ${paired.machine.id} paired as ${vm.resourceId}`);
		return { token: paired.token };
	}
	async function admitted(userId: string, token: string) {
		try {
			return (await auth.admission.user(token)).id === userId;
		} catch (error) {
			if (error instanceof AdmissionDenied) return false;
			throw error;
		}
	}
	/** Where the pairing page sends the person once the machine is paired. */
	function landing(input: { repository?: string }) {
		let [owner, name] = input.repository?.split("/") ?? [];
		return owner && name ? documentsPath(owner, name) : "/";
	}
	route("GET", "/api/connector/pairings/:id", async (request, params) => {
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		let pending = connections.pending(params.id);
		if (pending.input.repository) await repositoryWrite(browser(session), pending.input.repository);
		return json({
			input: pending.input,
			owner: session.user.login,
			code: pending.code,
			// Approving hands off to GitHub to authorize the machine, as approve below does.
			authorize: auth.machines.durable,
			...(pending.machineId && pending.approval?.owner === session.user.id
				? { connected: landing(pending.input) }
				: {}),
		});
	});
	/** Pair a machine for the account that approved it, with that machine's own GitHub grant. */
	async function complete(id: string, userId: string, grant?: GitHubTokenGrant) {
		let pending = connections.pending(id);
		let approval = pending.approval;
		if (!approval || approval.owner !== userId) fail("pairing-forbidden");
		if (!pending.machineId) {
			let { machine, token } = await auth.machines.pair({
				userId,
				label: pending.input.label,
				repositories: approval.repositoryId && pending.input.repository && pending.input.commit
					? [{
						repositoryId: approval.repositoryId,
						repository: pending.input.repository,
						commit: pending.input.commit,
						...(pending.input.branch ? { branch: pending.input.branch } : {}),
					}]
					: [],
				autoRun: approval.autoRun,
				...(approval.shared ? { shared: true } : {}),
				...(grant ? { grant } : {}),
			});
			connections.paired(id, machine.id, token);
		}
		return `${MACHINES_PATH}?pairing=${id}`;
	}
	auth.pairings.complete = complete;
	route("POST", "/api/connector/pairings/:id/approve", async (request, params) => {
		// Automatic work and sharing are opt-in, as the machine is paired; both off unless asked for.
		let { autoRun, shared } = z.object({
			autoRun: z.boolean().optional(),
			shared: z.boolean().optional(),
		}).strict().parse(await body(request));
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		let pending = connections.pending(params.id);
		let repository = pending.input.repository
			? await repositoryWrite(browser(session), pending.input.repository)
			: undefined;
		connections.approve(params.id, {
			owner: session.user.id,
			login: session.user.login,
			autoRun: autoRun ?? false,
			...(shared ? { shared: true } : {}),
			...(repository ? { repositoryId: repository.id } : {}),
		});
		// GitHub refresh tokens are single-use, so the machine needs its own authorization.
		if (auth.machines.durable) {
			return json({ authorize: `/auth/github/connector?pairing=${params.id}` });
		}
		await complete(params.id, session.user.id);
		return json({ url: landing(pending.input) });
	});
	route("POST", "/api/connector/pairings/:id/claim", async (request, params) => {
		compatible(request, auth.config.origin, recommended);
		let { secret } = z.object({ secret: z.string().min(32).max(100) }).strict().parse(
			await body(request),
		);
		return json(connections.claim(params.id, secret));
	});
	/**
	 * A paired machine connects with the checkouts it has; the connection's token lives only in
	 * memory. Its owner must be able to push to each checkout's repository: protocol 5 leaves out
	 * one they can't and says so in `refused`, while an older connector, whose one checkout is the
	 * only repository it serves, is refused.
	 */
	route("POST", "/api/connector/connections", async request => {
		compatible(request, auth.config.origin, recommended);
		let about = aboutMachine(request);
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		// Work goes only to a connector that runs it in microVMs. An older one is told to update,
		// whatever it says of its agents, and one that says it can't is refused with its own words;
		// either is kept on the machine, as `/api/connector/capability` keeps it, so the Machines page
		// says why while it is away.
		let older = protocolOf(request) < NVX_PROTOCOL;
		if (older || !runsAgentsApart(about.sandbox)) {
			let release = releaseVersion(request);
			let problem = older
				? {
					reason: `Its chopin${release ? ` ${release}` : ""} runs agents outside a microVM.`,
					fix: recommended ? `chopin update ${recommended}` : "chopin update",
				}
				: about.sandbox?.engine === "none"
				? { reason: about.sandbox.reason, ...about.sandbox.fix ? { fix: about.sandbox.fix } : {} }
				: undefined;
			if (problem) await auth.storage.machines.vmProblem(machine.id, problem);
			microvmsOnly(request, auth.config.origin, recommended);
		}
		let input = connectionSchema.parse(await body(request));
		if (machine.vmProblem) await auth.storage.machines.vmProblem(machine.id);
		// A connection says what its machine has and applies; one from before machine resources
		// says nothing, and the Machines page asks to update it rather than offer limits it ignores.
		if (!sameResources(about.resources, machine.resourceReport)) {
			await auth.storage.machines.reportResources(machine.id, about.resources);
		}
		// Kept with the machine, so a launch it could take is told so while it is away.
		if ((about.capabilities ?? []).join(",") !== (machine.capabilities ?? []).join(",")) {
			await auth.storage.machines.reportCapabilities(machine.id, about.capabilities);
		}
		let protocol = protocolOf(request);
		let anyRepository = protocol >= ANY_REPOSITORY_PROTOCOL;
		if (!anyRepository && input.checkouts.length !== 1) fail("invalid-request");
		let caller = await machineCaller(machine);
		let checkouts: Source[] = [];
		let refused: string[] = [];
		for (let checkout of input.checkouts) {
			let repository;
			try {
				repository = await repositoryWrite(caller, checkout.repository);
			} catch (error) {
				if (
					!anyRepository
					|| !(error instanceof ExperimentError && error.code === "repository-forbidden")
				) throw error;
				refused.push(checkout.repository);
				continue;
			}
			if (checkouts.some(value => value.repositoryId === repository.id)) continue;
			checkouts.push({ ...checkout, repositoryId: repository.id });
		}
		let owner = machineUser(machine);
		let user = owner === undefined ? undefined : await auth.storage.users.get(owner);
		// Builds still going on the machine get their slots and places back as the connection opens,
		// before anyone's new request can take one.
		let implementation = options.implementations?.();
		let going = await implementation?.going(machine.id).catch(error => {
			console.error(`chopin: could not read the builds of machine ${machine.id} -`, error);
			return [];
		}) ?? [];
		// Opened and given its builds back under the machine's admission, before any request can take
		// one of its slots.
		// The server's draining mark outlives a restart: a connection of a marked machine drains.
		if (machine.drainingAt && !connections.drained(machine.id)) connections.drain(machine.id, true);
		if (machineUser(machine) === undefined) poolPaired = true;
		let { connection, token } = await connections.admitting(machine.id, async () => {
			let opened = connections.open(
				{
					id: machine.id,
					owner: connectionOwner(machine),
					login: owner === undefined ? POOL_LOGIN : user?.login ?? owner,
					autoRun: machine.autoRun,
					...(machine.shared ? { shared: true } : {}),
					version: releaseVersion(request),
					protocol,
				},
				input.label,
				checkouts,
				about,
			);
			await implementation?.place(opened.connection, going).catch(error =>
				console.error(`chopin: could not give machine ${machine.id} its builds back -`, error)
			);
			return opened;
		});
		await auth.machines.seen(machine);
		// A pool machine has no database of its own to note the setup of.
		if (machine.owner.kind !== "pool") {
			await options.machineStores?.report(machine.id, about.storeProblem).catch(
				(error: unknown) => {
					console.error(
						`chopin: could not note the database setup of machine ${machine.id} -`,
						error instanceof Error ? error.message : "unknown error",
					);
				},
			);
		}
		// Remembered, so `chopin status` and the Machines page can say which checkouts it has.
		for (let checkout of checkouts) {
			if (machine.repositories.some(value => value.repositoryId === checkout.repositoryId)) {
				continue;
			}
			await auth.storage.machines.serve(machine.id, {
				repositoryId: checkout.repositoryId,
				repository: checkout.repository,
				commit: checkout.commit,
				...(checkout.branch ? { branch: checkout.branch } : {}),
			});
		}
		// A connection is a good moment to read choices that could not be read before; its work
		// waits for them either way.
		await readChoices().catch(() => {});
		// Builds waiting on its machine's earlier connections wait on this one now; the connection
		// opens whatever happens to them, and the sweep tries again.
		try {
			await implementation?.connected(going);
		} catch (error) {
			console.error(`chopin: could not move the queued builds of machine ${machine.id} -`, error);
		}
		connections.wakeConnection(connection);
		if (owner !== undefined) {
			options.connected?.(anyRepository ? undefined : checkouts[0]!.repositoryId, owner);
		}
		// A machine that can run Planners may be the one to start a document's now.
		if (runsPlanners(connection)) {
			void plannersMoved(machine.id, connection.owner, !!machine.shared).catch(error =>
				console.error("chopin: could not ask a connected machine for Planners -", error)
			);
		}
		return json({
			token,
			connection: {
				id: connection.id,
				checkouts,
				...(anyRepository ? {} : { source: checkouts[0] }),
			},
			...(refused.length ? { refused } : {}),
			machine: machine.id,
			...told(connection, machine),
		});
	});
	/** The coding agent a connection runs, as it answered ACP initialize at its first job. */
	route("POST", "/api/connector/agent", async request => {
		compatible(request, auth.config.origin, recommended);
		let { connection } = connections.lookup(bearer(request));
		connection.about = { ...connection.about, agent: agentSchema.parse(await body(request)) };
		return json({ ok: true });
	});
	/**
	 * `chopin connect --planner`: a short-lived credential with which the machine's Planner backend
	 * attaches one document over `/api/v1/agent`, checked with the machine's own GitHub token, and
	 * for a teammate's Planner there also with its requester's own sign-in. Under AUTH_MODE=local
	 * machines hold no GitHub token, so there is no such credential to issue.
	 */
	route("POST", "/api/connector/planner", async request => {
		let planners = options.planners;
		if (!planners || !auth.machines.durable) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		let { document } = z.object({ document: z.string().min(1).max(2048) }).strict().parse(
			await body(request),
		);
		// A document named by its id needs no reading of its repository from GitHub to be found:
		// `documentAccess` checks the machine can write it, through its token's installations.
		let id = isChannelId(document) ? document : undefined;
		if (!id) {
			let located = await machineRefusal(() => planners.locate({ machine }, document));
			if (located === "forbidden") fail("repository-forbidden");
			if (!located) fail("not-found");
			id = located.channel.id;
		}
		// A pool machine reads GitHub as nobody: it reaches only a document the pool placed on it,
		// whose requester's own access is checked below.
		let pooled = machineUser(machine) === undefined;
		let channel = pooled
			? await placedDocument(id)
			: (await documentAccess(await machineCaller(machine), id, true)).channel;
		// A teammate's Planner here (a guest launch) runs as the person whose request placed it, who
		// must be able to write the document too, asked with their own live sign-in, never the
		// owner's; the owner's own access above keeps the machine to repositories they can push to.
		let requester = plannerRequester(machine.id, channel);
		if (pooled && requester === undefined) {
			fail("run-unknown", "Chopin no longer runs this document's Planner on this machine.");
		}
		let teammates = `${machine.id}\u0000${channel.id}`;
		if (requester !== undefined) withdrawnGuests.delete(teammates);
		else {
			// Not placed here now: the owner may still run it on their own machine, as `chopin connect
			// --planner` does, but never in the place of a teammate's Planner that ran here, whose
			// connector may still be renewing its credential as Chopin stops it.
			let live = await auth.storage.plannerCredentials.forDocument(
				machine.id,
				channel.id,
				auth.clock(),
			);
			if (withdrawnGuests.has(teammates) || live.some(value => value.requester !== undefined)) {
				fail("run-unknown", "Chopin no longer runs this document's Planner on this machine.");
			}
		}
		let guest = requester !== undefined && requester !== machineUser(machine)
			? requester
			: undefined;
		if (guest !== undefined) {
			let session = await auth.sessions.forUser(guest);
			if (!session) {
				let user = await auth.storage.users.get(guest);
				fail("requester-sign-in-required", signedOut(user?.login ?? guest));
			}
			await documentAccess(browser(session), channel.id, true);
		}
		await auth.machines.seen(machine);
		let url = new URL(await documentUrl(channel, auth.storage.channels), auth.config.origin).href;
		let issued = await planners.issue(machine, channel.id, guest);
		let reset = await auth.storage.channels.plannerReset(channel.id);
		// Each launch of a backend asks for one, from every release. One asked while nothing attached
		// is a launch Chopin can count whatever the connector can say of it; one asked while the
		// Planner is attached is a running backend's renewal, which is not.
		if (
			dispatched.get(machine.id)?.has(channel.id) && !options.attachments?.()?.holding(channel.id)
		) {
			let trail = startTrail(channel.id, machine.id);
			trail.launches++;
			trail.lastLaunch = auth.clock().getTime();
			options.plannerStatus?.(channel.id);
		}
		// The repository says which of the machine's checkouts the Planner runs in. `ai` says its
		// sessions run on people's AI accounts in Chopin, handed over the agent connection: the
		// connector starts its backend with nothing of the owner's agent setup. `reset` is when a
		// writer last reset the Planner: a disk made before it goes, so the Planner starts afresh.
		// `guest` says it is a teammate's: the connector runs it apart from everything of the owner's.
		return json({
			...issued,
			...(guest !== undefined ? { guest: true } : {}),
			document: {
				id: channel.id,
				url,
				repository: `${channel.repositoryOwner}/${channel.repositoryName}`,
			},
			...(options.ai?.() ? { ai: "chopin" } : {}),
			...(reset ? { reset: reset.getTime() } : {}),
		});
	});
	/**
	 * Which of the documents a machine keeps Planner disks for it may forget: each archived, or gone
	 * (`forget`), and each whose Planner a writer reset since its disk was made, after the reset it
	 * names or none (`reset`). A document id is random, so it says nothing of a document the machine
	 * never ran.
	 */
	route("POST", "/api/connector/planner/kept", async request => {
		compatible(request, auth.config.origin, recommended);
		await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		let { documents } = z.object({
			documents: z.array(
				z.object({
					id: z.string().min(1).max(256),
					reset: z.number().int().nonnegative().optional(),
				}).strict(),
			).max(500),
		}).strict().parse(await body(request));
		let forget = new Set<string>();
		let reset = new Set<string>();
		for (let disk of documents) {
			// A name that is no document id is the machine's own, which it keeps.
			if (!isChannelId(disk.id) || forget.has(disk.id)) continue;
			let channel = await auth.storage.channels.get(disk.id);
			if (!channel || channel.archivedAt) {
				forget.add(disk.id);
				continue;
			}
			let at = await auth.storage.channels.plannerReset(disk.id);
			if (at && at.getTime() !== disk.reset) reset.add(disk.id);
		}
		return json({ forget: [...forget], reset: [...reset] });
	});
	/**
	 * A machine's connector says why its Planner backend for a document keeps exiting before it
	 * attaches, or, without `failure`, that it no longer does. Only a Planner Chopin asked the
	 * machine to run counts, since what is said here is shown to the document's people.
	 */
	route("POST", "/api/connector/planner/failure", async request => {
		let planners = options.planners;
		if (!planners || !auth.machines.durable) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		let { document, failure } = z.object({
			document: z.string().min(1).max(2048),
			failure: z.object({
				attempts: z.number().int().min(1).max(1_000_000),
				how: z.string().max(2000),
				reason: z.string().max(2000).optional(),
				at: z.number().int().positive(),
			}).strict().optional(),
		}).strict().parse(await body(request));
		let told = dispatched.get(machine.id);
		// The connector names the document by id once Chopin issued it a credential; an address
		// is read with the machine's own token, as that credential is.
		let documentId: string | undefined;
		if (told?.has(document)) documentId = document;
		else if (told?.size) {
			let located = await machineRefusal(() => planners.locate({ machine }, document))
				.catch(() => undefined);
			if (located && located !== "forbidden") documentId = located.channel.id;
		}
		if (!documentId || !told?.has(documentId)) return json({ recorded: false });
		if (!failure) forgetStartFailure(documentId, machine.id);
		else {
			let now = auth.clock().getTime();
			// Only a kind from a fixed set and how it ended, in a checked shape: the line the backend
			// printed can echo a provider's refusal with its key, and stays on the machine. A
			// connector before 0.0.63 sends that line itself, which is told only by its kind.
			let kind = isStartFailureKind(failure.reason)
				? failure.reason
				: startFailureKind(failure.how, failure.reason);
			if (!isStartFailureKind(failure.reason) && failure.reason) {
				console.warn(
					"[planner] a start failure in words Chopin doesn't write, told only by its kind:",
					textOutput(failure.reason),
				);
			}
			let reason = startFailureSaid(kind, checkedHow(failure.how));
			let known = startFailures.get(documentId) ?? new Map<string, StartFailure>();
			// The time is the server's own: a connector's clock is its own.
			known.set(machine.id, { attempts: failure.attempts, reason, at: now });
			startFailures.set(documentId, known);
		}
		options.plannerStatus?.(documentId);
		return json({ recorded: true });
	});
	/**
	 * A run or Planner on a paired machine, as the GitHub token for it needs it: a build of
	 * `document`, or an investigation or prototype, which are known by their ID alone.
	 */
	/** Who launch tokens were issued for, by user ID, so a build can credit them by name. */
	let identities = new Map<string, GitHubIdentity>();
	/** The App's tokens handed out, each revoked at GitHub once what it was for is over. */
	let appTokens = options.app
		? issuedTokens({
			revoke: token => options.app!.revoke(token),
			live: async (run, document) => !!await launchRun(run, document),
			machineLive: machineId =>
				auth.machines.current(machineId).then(() => true, (error: unknown) => {
					if (error instanceof MachineError) return false;
					throw error;
				}),
		})
		: undefined;
	// However a machine ends (its owner or the machine itself disconnects it, Chopin revokes it as
	// its owner is no longer admitted, or its authorization is gone), its tokens are revoked at once
	// and every build of it ends, as one whose connection a blip had already ended would not. A pool
	// machine's builds are the pool's: `disconnectMachine`, which every way of ending one calls next,
	// hands them back to its line, or ends them as lost, first.
	auth.machines.onEnded(machineId => {
		appTokens?.machineRevoked(machineId);
		void (async () => {
			if ((await auth.storage.machines.get(machineId))?.owner.kind === "pool") return;
			await connections.admitting(
				machineId,
				async () => await options.implementations?.()?.revoked(machineId),
			);
		})().catch(error =>
			console.error(`chopin: could not end the builds of machine ${machineId} -`, error)
		);
	});
	async function launchRun(
		id: string,
		document: string | undefined,
	): Promise<LaunchRun | undefined> {
		let investigation = await auth.storage.experiments.get(id);
		if (investigation) {
			if (!["queued", "running", "publishing"].includes(investigation.state)) return undefined;
			let repository = investigation.input?.source.repository;
			if (!repository) return undefined;
			let held = investigation.connectionId
				? connections.get(investigation.connectionId)
				: undefined;
			return {
				kind: investigation.spike ? "spike" : "investigation",
				repository,
				starter: investigation.input?.authorizer ?? investigation.requester,
				...(held ? { machineId: held.machineId } : {}),
				documentId: investigation.documentId,
			};
		}
		if (!document) return undefined;
		// Builds are known once the process serves them: a run asking before then, as during a
		// restart, is told to ask again, never that its build is gone.
		if (!options.implementations) return undefined;
		let implementations = options.implementations();
		if (!implementations) fail("unavailable", "Chopin is starting. Try again in a moment.");
		let build = await implementations.build(document, id);
		return build && { kind: "build", ...build, documentId: document };
	}
	/** Signs launches' MCP tokens; see `mcp-token.ts`. Every deployment has the key it needs. */
	let mcpTokens: McpTokens | undefined;
	let mcpSources = {
		get tokens() {
			return mcpTokens ??= new McpTokens(auth.config.encryptionKey);
		},
		now: () => auth.clock().getTime(),
		plannerCredential: (digest: Uint8Array) =>
			auth.storage.plannerCredentials.find(digest, auth.clock()),
		runCredential(token: string) {
			try {
				let { grant, connection } = connections.lookup(token);
				return grant.run
					? {
						runId: grant.run.id,
						documentId: grant.run.documentId,
						machineId: connection.machineId,
					}
					: undefined;
			} catch {
				// A build's credential still names its run after a restart, before its machine is back.
				let durable = connections.durableRun(token);
				return durable && { runId: durable.id, documentId: durable.documentId };
			}
		},
		run: (id: string, documentId: string) => launchRun(id, documentId),
		async vouch(userId: string) {
			let user = await auth.storage.users.get(userId);
			if (!user) fail("starter-cannot-push", "Chopin doesn't know whom this launch is for.");
			refuseUnadmitted(await stillAdmitted(user), user.login, "a token for Chopin's tools");
		},
	};
	/**
	 * An MCP token for one launch on this machine, minted from the credential the launch holds: a
	 * Planner credential or a run credential. The connector gives it, in a file it renews, to the
	 * launch and every process it starts; it reaches only Chopin's tools at `/mcp`, only for that
	 * launch's documents, and only while the launch lasts (see `mcp-token.ts`).
	 */
	route("POST", "/api/connector/mcp-token", async request => {
		if (!auth.machines.durable) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		let credential = z.string().min(1).max(1024);
		let from = z.union([
			z.object({ planner: credential }).strict(),
			z.object({ run: credential }).strict(),
		]).parse(await body(request));
		let minted = await mintMcpToken(mcpSources, machine, from);
		await auth.machines.seen(machine);
		return json(minted);
	});
	/**
	 * What a run on this machine is handed for the models its agent calls, in place of any key of
	 * the machine's: a launch for the person the run acts for (whoever started it, on their own
	 * machine or a teammate's), on this machine and the run's document, owned by the run, so it ends
	 * with the run. Its answer is the launch's own credential, its deadline and one stand-in per
	 * granted provider (see `handOut`). A launch that would be given nothing is refused, and the run
	 * starts no agent: `no-ai-account`, with words its end says (and never that a Copilot check that
	 * couldn't finish means no subscription), or `launch-ended` when its document or machine ended
	 * first; accounts changing meanwhile are `unavailable`, which may be tried again.
	 */
	route("POST", "/api/connector/ai-launch", async request => {
		let credentials = options.ai?.();
		if (!credentials || !auth.machines.durable) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		let { run } = z.object({ run: z.string().min(1).max(1024) }).strict().parse(
			await body(request),
		);
		let live = await liveRun(mcpSources, machine, run);
		let expiresAt = auth.clock().getTime() + RUN_AI_LAUNCH_MS;
		let handed;
		try {
			handed = await handOut(credentials, {
				userId: live.userId,
				machineId: machine.id,
				channelId: live.documentId,
				expiresAt: new Date(expiresAt),
				owner: `run:${live.runId}`,
			});
		} catch (error) {
			if (error instanceof AiCredentialError) fail("unavailable", error.message);
			if (error instanceof AiLaunchRefused && error.code === "no-ai-account") {
				fail("no-ai-account", error.unchecked ? AI_ACCOUNT_UNCHECKED_RUN : NO_AI_ACCOUNT_RUN);
			}
			if (error instanceof AiLaunchRefused) {
				fail("launch-ended", "This run's document or machine ended before it could start.");
			}
			throw error;
		}
		await auth.machines.seen(machine);
		return json(handed.grants);
	});
	/**
	 * A run's machine ends the AI launch it was handed, with the launch's own credential. Storage
	 * keeps which machine a launch was handed to, so a process that started since ends it too.
	 */
	route("POST", "/api/connector/ai-launch/end", async request => {
		let credentials = options.ai?.();
		if (!credentials || !auth.machines.durable) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		let { launch } = z.object({ launch: z.string().min(1).max(256) }).strict().parse(
			await body(request),
		);
		return json({ ended: await credentials.endHeld(launch, machine.id) });
	});
	/** The `/mcp` caller an MCP token names, while its launch and its machine are live. */
	async function mcpCaller(
		token: string,
		sessionLaunch?: string,
	): Promise<HostedCaller | undefined> {
		if (!auth.machines.durable) return undefined;
		let launch = await liveMcpLaunch(mcpSources, token);
		if (!launch) return undefined;
		let machine: StoredMachine;
		try {
			machine = await auth.machines.current(launch.machineId);
		} catch (error) {
			if (error instanceof MachineError) return undefined;
			throw error;
		}
		let channel = await auth.storage.channels.get(launch.documentId);
		// A run's call is its starter's. A Planner's is made as the person whose live launch the
		// session that made it holds, on this machine and for this document: a turn's own person,
		// never the machine's owner for them, and nobody once that launch has ended.
		// A Planner whose client runs only its owner's turns (one without `turn-launches`, which
		// refuses anyone else's, whether it takes Chopin's launches or runs its machine's own models)
		// is its owner's, as all its work is: the document's link must be this very machine's to say
		// so, since a token outlives a Planner that moved to another machine. A client that runs each
		// turn on its own person's names the turn's launch; a call that names none is out of any turn,
		// or outlived its own, and may be anyone's.
		let link = attachedLink(launch.documentId);
		let ownersOnly = link !== undefined && link.machineId === launch.machineId
			&& !link.turnLaunches;
		let paying = launch.kind === "planner" && !ownersOnly
			? await turnOf(launch, sessionLaunch)
			: launch.userId;
		let user = await auth.storage.users.get(paying ?? launch.userId);
		// A guest launch, one whose requester isn't the machine's owner, reads its repository as that
		// requester may, with the App's reader for it, never with the owner's grant.
		let guest = launch.userId !== machineUser(machine);
		let requester = guest ? await auth.storage.users.get(launch.userId) : undefined;
		if (!channel || !user || guest && !requester) return undefined;
		// A run's call, or a teammate's Planner's, rests on Chopin still vouching for whom it acts as;
		// a machine's owner's own Planner rests on the machine, whose grant its reads use.
		if (launch.kind === "run" || guest) {
			let actsFor = requester ?? await auth.storage.users.get(launch.userId);
			if (!actsFor || await vouched(actsFor) !== "admitted") return undefined;
		}
		if (launch.kind === "planner" && paying !== launch.userId) {
			console.info(
				`chopin: an MCP call of the Planner of document ${launch.documentId} on machine `
					+ `${launch.machineId} is made ${
						paying
							? `as @${user.login} (${user.id}), whose turn made it`
							: "as nobody: no live turn's launch names it"
					}`,
			);
		}
		let documentId = launch.documentId;
		return {
			oauthToken: "",
			user: { id: user.id, login: user.login, avatarUrl: user.avatarUrl },
			launch: {
				...(paying ? {} : { unpaid: true as const }),
				// An owner's launch reads the repository with the machine's own grant, as its work is.
				repository: async (owner, name) => {
					if (requester) {
						return options.app && await launchRepository(options.app, owner, name, {
							login: requester.login,
							nodeId: requester.id,
						});
					}
					try {
						return await auth.machines.use(
							machine,
							token => auth.github.repository(token, owner, name),
						);
					} catch (error) {
						if (error instanceof MachineError) return undefined;
						throw error;
					}
				},
				hasCommit: async (owner, name, sha) => {
					let github = auth.github;
					if (!github.hasCommit) return false;
					if (requester) {
						let app = options.app;
						if (!app) return false;
						let theirs = await launchRepository(app, owner, name, {
							login: requester.login,
							nodeId: requester.id,
						});
						return !!theirs?.permissions.pull && !!await withRepositoryReader(
							app,
							owner,
							name,
							token => github.hasCommit!(token, owner, name, sha),
						);
					}
					try {
						return await auth.machines.use(
							machine,
							token => github.hasCommit!(token, owner, name, sha),
						);
					} catch (error) {
						if (error instanceof MachineError) return false;
						throw error;
					}
				},
				// A Planner serves its document, its direct children, and direct same-repo top-level
				// documents created from it (non-transitive); a run serves only its document.
				allows: value =>
					value.repositoryId === channel.repositoryId
					&& (value.id === documentId
						|| (launch.kind === "planner"
							&& (value.parentChannelId === documentId
								|| (!value.parentChannelId && value.createdFrom === documentId)))),
			},
		};
	}
	/**
	 * Whose turn a Planner's MCP call was made in: the person of the live session launch
	 * `sessionLaunch` is the credential of, where it was handed to the call's machine for its
	 * document. Undefined where none is, and where Chopin hands out no launches at all.
	 */
	async function turnOf(
		launch: { machineId: string; documentId: string },
		sessionLaunch: string | undefined,
	): Promise<string | undefined> {
		let held = sessionLaunch ? await options.ai?.()?.sessionLaunch(sessionLaunch) : undefined;
		return held && held.machineId === launch.machineId && held.channelId === launch.documentId
			? held.userId
			: undefined;
	}

	/**
	 * Who a document's Planner on a machine runs for now: as the Planner credentials Chopin gave the
	 * machine for it say (a connector renews them while the Planner runs), else as its placement
	 * says. Nobody when neither names anyone, as once Chopin withdrew it: a renewal racing that gets
	 * no token, never its owner's. Credentials naming two people are a move between them, asked about
	 * again in a moment.
	 */
	async function plannerHolder(
		machineId: string,
		documentId: string,
		repository: string,
	): Promise<PlannerHolder> {
		let channel = await auth.storage.channels.get(documentId);
		let machine = await auth.storage.machines.get(machineId);
		if (!channel || !machine) return { kind: "none" };
		if (
			`${channel.repositoryOwner}/${channel.repositoryName}`.toLowerCase()
				!== repository.toLowerCase()
		) {
			fail("run-unknown", `This document's Planner doesn't work in ${repository}.`);
		}
		let live = await auth.storage.plannerCredentials.forDocument(
			machineId,
			documentId,
			auth.clock(),
		);
		if (new Set(live.map(value => value.requester)).size > 1) {
			fail("unavailable", "This document's Planner is moving between people on this machine.");
		}
		let requester = live.length
			? live[0]!.requester ?? machineUser(machine)
			: plannerRequester(machineId, channel);
		if (requester === undefined) return { kind: "none" };
		return requester === machineUser(machine) ? { kind: "owner" } : { kind: "guest", requester };
	}
	/**
	 * Whether Chopin still admits the person a launch is for. A sign-in of theirs here is rechecked
	 * as every sign-in is, and GitHub refusing their authorization there, now or since they last
	 * signed in, refuses them whatever else would admit them. Otherwise a sign-in, an open Chopin or
	 * a list of people says it, and without one an allowed organization or team through the App where
	 * it may read the organization's members; where neither can, Chopin can't confirm it, and they
	 * are asked to sign in again.
	 */
	async function stillAdmitted(user: { id: string; login: string }): Promise<Admitted> {
		return (await standing(user)).admitted;
	}
	/**
	 * `stillAdmitted`, and whether only the App said yes: a sign-in's answer is rechecked by the
	 * sign-in's own 30 seconds, and a list's needs no GitHub. A person it finds removed or refused
	 * has what was minted on their word ended at once, signed in or not.
	 */
	async function standing(
		user: { id: string; login: string },
	): Promise<{ admitted: Admitted; byApp?: true }> {
		let signedIn = await auth.sessions.forUser(user.id);
		if (await auth.storage.githubRefusals.refusedAt(user.id)) {
			userEnded(user.id);
			return { admitted: "refused" };
		}
		if (!auth.admission.restricted || signedIn) return { admitted: "admitted" };
		if (auth.config.allowedUsers?.has(user.login.toLowerCase())) return { admitted: "admitted" };
		let asks = [
			...[...auth.config.allowedOrganizations ?? []].map(organization => async () =>
				options.app?.memberOf(organization, user.login)
			),
			...(auth.config.allowedTeams ?? []).map(team => async () => {
				if (!auth.teams) return undefined;
				let ids = await auth.teams.ids(team);
				return ids ? options.app?.memberOf(team.organization, user.login, ids) : false;
			}),
		];
		let unconfirmed = false;
		for (let ask of asks) {
			let member = await ask().catch(() => undefined);
			if (member) return { admitted: "admitted", byApp: true };
			if (member === undefined) unconfirmed = true;
		}
		if (unconfirmed) return { admitted: "unconfirmed" };
		userEnded(user.id);
		return { admitted: "removed" };
	}
	/** Who only the App said is admitted, by user ID, and until when: each MCP call asks. */
	let admittedUntil = new Map<string, number>();
	/** How often each person was ended, so an answer asked for before an end isn't kept after it. */
	let endings = new Map<string, number>();
	/**
	 * `stillAdmitted`, relying for `VOUCHED_MS` on a yes only the App gave; a sign-in's yes is
	 * relied on for the sign-in's own 30 seconds, never for both, and any other answer is asked again.
	 */
	async function vouched(user: { id: string; login: string }): Promise<Admitted> {
		let now = auth.clock().getTime();
		if ((admittedUntil.get(user.id) ?? 0) > now) return "admitted";
		admittedUntil.delete(user.id);
		let ended = endings.get(user.id) ?? 0;
		let { admitted, byApp } = await standing(user);
		if (byApp && (endings.get(user.id) ?? 0) === ended) {
			admittedUntil.set(user.id, now + VOUCHED_MS);
		}
		return admitted;
	}
	/**
	 * A person Chopin no longer vouches for, as GitHub refused their authorization or they are no
	 * longer admitted: the App tokens minted on their word are revoked at once, and their launches'
	 * next MCP call or token asks again.
	 */
	function userEnded(userId: string) {
		endings.set(userId, (endings.get(userId) ?? 0) + 1);
		admittedUntil.delete(userId);
		appTokens?.userEnded(userId);
	}
	/**
	 * A GitHub token for a paired machine's Planner or run. A connector that says what it is for
	 * gets one of the App's installation tokens for the one repository, acting as the App's bot and
	 * naming who it is for (see `launchGitHubToken`); `check` only says whether it would. One that
	 * names only the repository is an older release's, and still gets its owner's own token for one
	 * more release (see `machineGitHubToken`). Under AUTH_MODE=local machines hold no GitHub token,
	 * so there is none to give.
	 */
	route("POST", "/api/connector/github-token", async request => {
		if (!auth.machines.durable) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		let id = z.string().min(1).max(2048);
		let asked = z.object({
			repository: z.string().min(3).max(256),
			purpose: z.enum(["run", "planner", "check"]).optional(),
			run: id.optional(),
			document: id.optional(),
		}).strict().parse(await body(request));
		if (!asked.purpose) {
			// An older connector's ask for its owner's own token: a pool machine has no owner.
			if (asked.run || asked.document || machine.owner.kind === "pool") fail("invalid-request");
			let issued = await machineRefusal(() =>
				machineGitHubToken(
					{ machines: auth.machines, github: auth.github },
					machine,
					asked.repository,
				)
			);
			console.warn(
				`chopin: legacy GitHub token for machine ${machine.id} in ${asked.repository}: its `
					+ "connector predates App installation tokens",
			);
			await auth.machines.seen(machine);
			return json({ ...issued, legacy: true });
		}
		let purpose = asked.purpose;
		let issued = await machineRefusal(() =>
			launchGitHubToken(
				{
					machines: auth.machines,
					github: auth.github,
					...(options.app ? { app: options.app } : {}),
					slug: auth.config.appSlug,
					run: launchRun,
					user: id => auth.storage.users.get(id),
					remember: (userId, identity) => identities.set(userId, identity),
					...(appTokens ? { issued: appTokens } : {}),
					planner: plannerHolder,
					admitted: stillAdmitted,
				},
				machine,
				{
					repository: asked.repository,
					purpose,
					...(asked.run ? { run: asked.run } : {}),
					...(asked.document ? { document: asked.document } : {}),
				},
			)
		);
		await auth.machines.seen(machine);
		return json(issued);
	});
	/**
	 * `chopin status`: whether Chopin still accepts this machine's token, without registering a
	 * connection or asking GitHub anything.
	 */
	route("GET", "/api/connector/machine", async request => {
		compatible(request, auth.config.origin, recommended);
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		let owner = machineUser(machine);
		let user = owner === undefined ? undefined : await auth.storage.users.get(owner);
		return json({ id: machine.id, label: machine.label, login: user?.login ?? null });
	});
	/** `chopin unpair`: the machine revokes itself with its own token. */
	route("POST", "/api/connector/machine/revoke", async request => {
		compatible(request, auth.config.origin, recommended);
		let machine = await auth.storage.machines.byToken(
			new Uint8Array(createHash("sha256").update(bearer(request)).digest()),
		);
		if (!machine) fail("machine-revoked");
		let owner = machineUser(machine);
		let revoked = owner === undefined
			? await auth.machines.revokePool(machine.id).catch((error: unknown) => {
				if (error instanceof MachineCutoffError) return error;
				throw error;
			})
			: await revokeMachine(machine.id, owner);
		await disconnectMachine(machine.id);
		if (revoked instanceof MachineCutoffError) {
			return cutoffIncomplete(revoked, "run `chopin unpair` again");
		}
		if (machine.revokedAt) fail("machine-revoked");
		return json({ revoked: true });
	});
	let privateOrigin = (() => {
		let origin = new URL(auth.config.origin);
		return origin.protocol === "https:"
			|| ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
	})();
	async function machineStoreAnswer(action: () => Promise<Response>) {
		try {
			return await action();
		} catch (error) {
			if (!(error instanceof MachineStoreRefusal)) throw error;
			return json({ error: "machine-store-unavailable", message: error.message }, 503);
		}
	}
	/**
	 * A paired machine whose connector found it can't run agents in microVMs says why, with the fix,
	 * before it exits: the Machines page shows it while the machine is away, and its next connection
	 * that runs them clears it.
	 */
	route("POST", "/api/connector/capability", async request => {
		compatible(request, auth.config.origin, recommended);
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		let text = z.string().min(1).max(SANDBOX_TEXT_LIMIT);
		let said = z.object({ reason: text, fix: text.optional() }).strict().parse(await body(request));
		let reason = plainText(said.reason).slice(0, SANDBOX_TEXT_LIMIT);
		let fix = said.fix && plainText(said.fix).slice(0, SANDBOX_TEXT_LIMIT);
		if (!reason) fail("invalid-request");
		await auth.storage.machines.vmProblem(machine.id, { reason, ...fix ? { fix } : {} });
		return json({ reported: true });
	});
	route("POST", "/api/connector/machine-store", async request => {
		let stores = options.machineStores;
		if (!stores) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		let { problem } = z.object({ problem: z.string().max(4_000).optional() }).strict().parse(
			await body(request),
		);
		// A machine that couldn't set up the login it was handed says why, as `chopin pair` does
		// before any connection would.
		if (problem !== undefined) {
			let reported = plainText(problem).slice(0, MACHINE_STORE_REASON_LIMIT);
			if (!reported) fail("invalid-request");
			await stores.report(machine.id, reported);
			return json({ reported: true });
		}
		microvmsOnly(request, auth.config.origin, recommended);
		if (!privateOrigin) {
			return json({
				error: "machine-store-unavailable",
				message: "Chopin is served over plain HTTP, so it sends no database password",
			}, 503);
		}
		// A pool machine has no database of its own: only the server its launches' logins name.
		if (machine.owner.kind === "pool") return json(stores.serverOnly());
		return machineStoreAnswer(async () => json(await stores.login(machine)));
	});
	/**
	 * A machine's Planner of a document Chopin no longer asks it to run: its credentials stop
	 * working, the GitHub App tokens it was given there are revoked, and its login to the
	 * repository's database ends.
	 */
	async function withdrawPlanner(machineId: string, documentId: string): Promise<void> {
		let held = await auth.storage.plannerCredentials.forDocument(
			machineId,
			documentId,
			new Date(0),
		);
		let key = `${machineId}\u0000${documentId}`;
		if (guestDispatched.delete(key) || held.some(value => value.requester !== undefined)) {
			withdrawnGuests.add(key);
		}
		await options.planners?.withdraw(machineId, documentId);
		appTokens?.plannerEnded(machineId, documentId);
		await options.repositoryStores?.withdrawn(machineId, documentId).catch(error => {
			console.error(
				"chopin: could not end a withdrawn Planner's database login -",
				error instanceof MachineStoreRefusal
					? error.message
					: "the database server is out of reach",
			);
		});
	}
	/** The launch a connector asks a repository login for, from its own credential (see below). */
	async function repositoryLaunch(
		stores: RepositoryStores,
		machine: StoredMachine,
		asked: { planner: string } | { run: string } | { spare: string; repository: string },
	): Promise<RepositoryLaunch> {
		if ("planner" in asked) {
			let issued = await mcpSources.plannerCredential(credentialDigest(asked.planner));
			if (!issued || issued.machineId !== machine.id) {
				fail("credential-invalid", "That Planner credential isn't one Chopin gave this machine.");
			}
			let channel = await auth.storage.channels.get(issued.channelId);
			// Never `not-found`, which a connector reads as a Chopin keeping no repository databases.
			if (!channel || channel.archivedAt) {
				fail("credential-invalid", "That Planner's document is archived or gone.");
			}
			let documentId = channel.id;
			return {
				machineId: machine.id,
				repositoryId: channel.repositoryId,
				slot: { kind: "planner", documentId },
				// The same check again, at the moment a login Chopin withdrew would come back: a credential
				// withdrawn with it is gone by then, and one issued since names this machine and document.
				current: async () => {
					let now = await mcpSources.plannerCredential(credentialDigest(asked.planner));
					if (now?.machineId !== machine.id || now.channelId !== documentId) return false;
					let document = await auth.storage.channels.get(documentId);
					return !!document && !document.archivedAt;
				},
			};
		}
		if ("run" in asked) {
			let live = await liveRun(mcpSources, machine, asked.run);
			let channel = await auth.storage.channels.get(live.documentId);
			if (!channel) fail("run-unknown", "Chopin has no such run on this machine now.");
			return {
				machineId: machine.id,
				repositoryId: channel.repositoryId,
				slot: { kind: "run", documentId: live.documentId, runId: live.runId },
			};
		}
		let slot = { kind: "spare" as const, spareId: asked.spare };
		try {
			// A spare holds its repository's login only while the machine could run its Planners, checked
			// on every ask, its renewals' too.
			await machineRefusal(() =>
				launchGitHubToken(
					{
						machines: auth.machines,
						github: auth.github,
						...(options.app ? { app: options.app } : {}),
						slug: auth.config.appSlug,
						run: launchRun,
						user: id => auth.storage.users.get(id),
					},
					machine,
					{ repository: asked.repository, purpose: "check" },
				)
			);
			let [owner, name] = asked.repository.split("/");
			let installedRepository = auth.github.installedRepository?.bind(auth.github);
			let installed = installedRepository && owner && name
				? await machineRefusal(() =>
					auth.machines.use(machine, token => installedRepository(token, owner, name))
				)
				: undefined;
			if (!installed) fail("repository-forbidden", `This machine can't see ${asked.repository}.`);
			let held = await stores.held(machine.id, slot);
			if (held && held !== installed.repository.id) {
				fail("repository-forbidden", "That spare Planner's login is another repository's.");
			}
			return { machineId: machine.id, repositoryId: installed.repository.id, slot };
		} catch (error) {
			// Refused, not just unanswered: the login it holds ends now.
			if (error instanceof ExperimentError && error.code !== "unavailable") {
				await stores.endSlot(machine.id, slot).catch(() => {});
			}
			throw error;
		}
	}
	/**
	 * A launch's login to its repository's database, where its Atomic keeps its sessions, so a launch
	 * of the same repository on any machine can resume them (see `machine-store/repositories.ts`).
	 * It is asked for with the launch's own credential: a Planner credential, a run credential, or,
	 * for a repository's spare Planner, which has neither yet, the machine's token and the repository,
	 * which the machine must be able to run Planners in. Asking again with any credential of the same
	 * launch gets the same login, valid for longer; a Planner credential with `login` hands a spare's
	 * login on to the document its Planner now serves.
	 */
	route("POST", "/api/connector/repository-store", async request => {
		let stores = options.repositoryStores;
		if (!stores || !auth.machines.durable) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		let credential = z.string().min(1).max(1024);
		let login = z.string().regex(REPOSITORY_LOGIN);
		let asked = z.union([
			z.object({ planner: credential, login: login.optional() }).strict(),
			z.object({ run: credential }).strict(),
			z.object({
				spare: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
				repository: z.string().min(3).max(256),
			}).strict(),
		]).parse(await body(request));
		if (!privateOrigin) {
			return json({
				error: "machine-store-unavailable",
				message: "Chopin is served over plain HTTP, so it sends no database password",
			}, 503);
		}
		let launch = await repositoryLaunch(stores, machine, asked);
		await auth.machines.seen(machine);
		return machineStoreAnswer(async () =>
			json(
				"login" in asked && asked.login && launch.slot.kind === "planner"
					? await stores.bind(asked.login, { ...launch, slot: launch.slot })
					: await stores.open(launch),
			)
		);
	});
	/** A launch's machine ends its repository login as the launch ends. */
	route("POST", "/api/connector/repository-store/end", async request => {
		let stores = options.repositoryStores;
		if (!stores) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		let { login } = z.object({ login: z.string().regex(REPOSITORY_LOGIN) }).strict().parse(
			await body(request),
		);
		return machineStoreAnswer(async () => json({ ended: await stores.end(machine.id, login) }));
	});
	route("POST", "/api/connector/machines/:id/store/rotate", async (request, params) => {
		let stores = options.machineStores;
		if (!stores) fail("not-found");
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		z.object({}).strict().parse(await body(request));
		let machine = (await auth.machines.list(session.user.id)).find(value => value.id === params.id);
		if (!machine) fail("not-found");
		return machineStoreAnswer(async () => {
			await stores.rotate(machine);
			return json({ rotated: true });
		});
	});
	/**
	 * Add the repositories a token can push to among its GitHub App installations to `into`, as
	 * the repository picker lists them, every one of them.
	 */
	async function listPushable(token: string, into: ReachRepository[]) {
		let installations: GitHubInstallation[] = [];
		for (let page: number | undefined = 1, pages = 0; page && pages < LISTED_PAGES; pages++) {
			let listing: InstallationPage = await auth.github.installations(token, page);
			installations.push(...listing.installations);
			page = listing.nextPage;
		}
		for (let installation of installations) {
			if (installation.suspended || !installation.permissions.contents) continue;
			for (let page: number | undefined = 1, pages = 0; page && pages < LISTED_PAGES; pages++) {
				let listing: RepositoryPage = await auth.github.installationRepositories(
					token,
					installation.id,
					page,
				);
				for (let value of listing.repositories) {
					if (value.permissions.pull && (value.permissions.push || value.permissions.admin)) {
						into.push({ id: value.id, owner: value.owner, name: value.name });
					}
				}
				page = listing.nextPage;
			}
		}
	}
	/**
	 * What someone can push to among their installations, whoever's list it is: a person's own held
	 * a minute, a machine owner's, listed with the token of the machine that asked first, as long
	 * as a pass of a check is, and either a minute after a failure; asked once however many ask at
	 * once. Evicted as it runs out, as a listing begins.
	 */
	let pushable = new Map<string, { until: number; found: Promise<ReachRepository[]> }>();
	function pushableRepositories(who: string, held: number, caller: () => Caller | Promise<Caller>) {
		let now = auth.clock().getTime();
		for (let [key, entry] of pushable) if (entry.until <= now) pushable.delete(key);
		let known = pushable.get(who);
		if (known) return known.found;
		let entry = { until: Infinity, found: Promise.resolve<ReachRepository[]>([]) };
		entry.found = (async () => {
			let repositories: ReachRepository[] = [];
			let listed = false;
			try {
				await (await caller()).use(token => listPushable(token, repositories));
				listed = true;
			} catch (error) {
				if (!(error instanceof ExperimentError || error instanceof MachineError)) {
					console.error("chopin: could not list the repositories someone can push to -", error);
				}
			}
			// What GitHub said of a list it could not finish stands, and it is asked again soon.
			entry.until = auth.clock().getTime() + (listed ? held : SHARED_RETRY_MS);
			return repositories;
		})();
		pushable.set(who, entry);
		return entry.found;
	}
	function viewerRepositories(session: AuthenticatedSession) {
		return pushableRepositories(
			`viewer:${session.user.id}`,
			SHARED_VIEWER_MS,
			() => browser(session),
		);
	}
	function ownerRepositories(machine: StoredMachine) {
		return pushableRepositories(
			`owner:${connectionOwner(machine)}`,
			SHARED_REACH_MS,
			() => machineCaller(machine),
		);
	}
	/**
	 * Whether a person can push to a repository, by its id with GitHub's name for it: from those
	 * they can push to among their installations, else asked with their own login, which `reach`
	 * holds like a machine owner's answer, whichever listing asks. A repository GitHub can't vouch
	 * for is left out. Answers that have run out are forgotten as a person's check begins.
	 */
	function viewerPushes(session: AuthenticatedSession) {
		let who = `viewer:${session.user.id}`;
		let now = auth.clock().getTime();
		for (let [key, value] of reach) {
			if (key.startsWith("viewer:") && value.until <= now) reach.delete(key);
		}
		return async (repository: ReachRepository) => {
			let listed = (await viewerRepositories(session)).find(value => value.id === repository.id);
			return listed ?? await reached(reachKey(who, repository.id), async () => {
				try {
					return pushing(
						await browser(session).use(token =>
							auth.github.repositoryAccess(token, repository.owner, repository.name)
						),
						repository,
					);
				} catch {
					return undefined;
				}
			});
		};
	}
	/**
	 * The repositories a machine says it has checkouts of: those it was paired with and those it
	 * connected, which the Machines page asks about one at a time.
	 */
	async function checkedOutOf(machine: StoredMachine): Promise<ReachRepository[]> {
		let candidates = [
			...machine.repositories.flatMap(value => named(value.repository, value.repositoryId)),
			...connections.machine(machine.id).flatMap(value =>
				value.checkouts.flatMap(checkout => named(checkout.repository, checkout.repositoryId))
			),
		];
		return [...new Map(candidates.map(value => [value.id, value])).values()];
	}
	/**
	 * The repositories both a person and a machine's owner can push to, from the two lists of what
	 * each can push to: no check of a repository, however many either can push to. A person who
	 * can push to none leaves the owner's list unasked.
	 */
	async function pushableTogether(session: AuthenticatedSession, machine: StoredMachine) {
		let mine = await viewerRepositories(session);
		if (!mine.length) return [];
		let theirs = new Set((await ownerRepositories(machine)).map(value => value.id));
		return mine.filter(value => theirs.has(value.id));
	}
	/**
	 * Which of `machines`, teammates' shared ones, the Machines page lists to a person, with the
	 * repositories each serves them: those both they and its owner can push to.
	 */
	function listedTo(session: AuthenticatedSession, machines: StoredMachine[]) {
		return sharedServing(
			machines,
			checkedOutOf,
			viewerPushes(session),
			machine => pushableTogether(session, machine),
		);
	}
	route("GET", "/api/connector/machines", async request => {
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		let machines = await auth.machines.list(session.user.id);
		let stores = await options.machineStores?.statuses(machines.map(machine => machine.id));
		// Teammates' machines shared with them, in the repositories both can push to.
		let others = await sharedByOthers(session.user.id);
		let teammates = others.length ? await listedTo(session, others) : [];
		// The star shows only once the favorite is known; the list itself never waits on it.
		await readChoices().catch(() => {});
		let favorite = connections.choicesRead ? connections.favorite(session.user.id) : undefined;
		let pool = await auth.storage.machines.pool();
		return json({
			// The server's pool, which every admitted person may use: how big it is, and what of the
			// viewer's own runs or waits there.
			...pool.length
				? {
					pool: {
						label: POOL_LOGIN,
						machines: pool.length,
						connected: pool.filter(machine => connections.machine(machine.id).length).length,
						favorite: favorite === POOL_CHOICE,
						work: await poolWorkOf(session.user.id),
					},
				}
				: {},
			machines: [
				...await Promise.all(machines.map(async machine => ({
					id: machine.id,
					label: machine.label,
					teammate: false,
					favorite: machine.id === favorite,
					// The checkouts it said it has; it serves every repository its owner can push to.
					repositories: [
						...new Set([
							...machine.repositories.map(value => value.repository),
							...connections.machine(machine.id).flatMap(value =>
								value.checkouts.map(checkout => checkout.repository)
							),
						]),
					],
					autoRun: machine.autoRun,
					shared: !!machine.shared,
					// Shared, but its chopin is from before guest launches: teammates' work won't run
					// there until its owner updates it.
					...(machine.shared && connections.machine(machine.id).length
							&& !connections.machine(machine.id).some(value => value.about?.guests)
						? { guestsUpdate: true }
						: {}),
					// Teammates' documents it still runs the Planner of until their work finishes.
					finishing: finishing.get(machine.id)?.documents.size ?? 0,
					createdAt: machine.createdAt.getTime(),
					lastSeenAt: machine.lastSeenAt.getTime(),
					connected: connections.machine(machine.id).length > 0 || backed(machine.id),
					version: connections.machine(machine.id).find(value => value.version)?.version ?? null,
					...described(connections.machine(machine.id), machine),
					reauthorize: !!machine.reauthorizeAt,
					store: machineStore(stores?.get(machine.id), connections.machine(machine.id)),
					resources: resourcesShown(machine),
					work: await workOn(machine.id, machineUser(machine)),
				}))),
				...await Promise.all(teammates.map(async ({ machine, repositories }) => ({
					...await teammateFacts(machine),
					repositories,
					// Only the viewer's own favorite, never its owner's.
					favorite: machine.id === favorite,
					connected: connections.machine(machine.id).length > 0 || backed(machine.id),
					// The resources their work gets there, which only its owner changes.
					resources: resourcesShown(machine),
				}))),
			],
		});
	});
	/**
	 * What runs on one of its owner's machines, and for whom, as only its owner sees it: the builds
	 * holding its slots or waiting for one (with their place in line), the investigations bound to
	 * it, and the documents whose Planner it runs, each for whom its credentials say. A teammate's
	 * document is named only while the owner can push to its repository, as GitHub last said; on a
	 * pool machine, which no person owns, none is.
	 */
	async function workOn(machineId: string, owner?: string): Promise<MachineWork[]> {
		let found: Array<
			Omit<MachineWork, "login" | "document"> & { user?: string; documentId: string }
		> = [];
		let newest = connections.newest(machineId);
		let line = newest ? connections.queued(newest.id) : [];
		let builds = await options.implementations?.()?.going(machineId).catch(() => []) ?? [];
		for (let build of builds) {
			let place = line.indexOf(build.id);
			found.push({
				kind: "build",
				id: build.build,
				documentId: build.id,
				user: build.user,
				...(place >= 0 ? { waiting: place + 1 } : {}),
			});
		}
		let live = new Set(connections.machine(machineId).map(value => value.id));
		let investigations = (await service.store.active()).filter(item =>
			!!item.connectionId && live.has(item.connectionId) && !item.spike
			&& ["queued", "running", "publishing"].includes(item.state)
		).sort((a, b) => a.createdAt - b.createdAt).map(item => ({
			id: item.id,
			documentId: item.documentId,
			user: requesterOf(item),
			queued: item.state === "queued",
		}));
		let waiting = connections.fairly(machineId, investigations.filter(item => item.queued));
		for (let item of investigations) {
			found.push({
				kind: "investigation",
				id: item.id,
				documentId: item.documentId,
				user: item.user,
				...(item.queued ? { waiting: waiting.indexOf(item) + 1 } : {}),
			});
		}
		for (let documentId of dispatched.get(machineId)?.keys() ?? []) {
			let channel = await auth.storage.channels.get(documentId);
			let user = channel && plannerRequester(machineId, channel);
			found.push({ kind: "planner", id: documentId, documentId, ...(user ? { user } : {}) });
		}
		let shown: MachineWork[] = [];
		for (let { user, documentId, ...work } of found) {
			let channel = await auth.storage.channels.get(documentId);
			if (!channel) continue;
			let person = user ? await auth.storage.users.get(user) : undefined;
			let named = owner !== undefined && (user === owner || await ownerReaches(machineId, {
				id: channel.repositoryId,
				owner: channel.repositoryOwner,
				name: channel.repositoryName,
			}));
			shown.push({
				...work,
				login: person?.login ?? null,
				...named
					? {
						document: {
							id: channel.id,
							title: channel.title,
							url: await documentUrl(channel, auth.storage.channels),
						},
					}
					: {},
			});
		}
		return shown;
	}
	/**
	 * The operator a request comes from: a browser sign-in, or `Authorization: Bearer` with their own
	 * GitHub user token (as from `gh auth token`), whose user is one of CHOPIN_OPERATORS' logins as
	 * the users who signed in here hold them. `pool-disabled` without any operators.
	 */
	async function operator(request: Request): Promise<{ id: string; login: string }> {
		let logins = auth.config.operators;
		if (!logins?.size) fail("pool-disabled");
		let session = await auth.sessions.authenticate(request);
		let who: { id: string; login: string } | undefined = session?.user;
		if (!who) {
			let token = bearer(request);
			if (!token || token.startsWith("chopin_")) fail("authentication-required");
			try {
				who = await auth.admission.user(token);
			} catch (error) {
				if (error instanceof AdmissionDenied) fail("operator-required");
				if (error instanceof GitHubError && error.status === 401) fail("authentication-required");
				throw error;
			}
		}
		let operators = await auth.storage.users.byLogins([...logins]);
		if (!operators.some(user => user.id === who.id)) fail("operator-required");
		return { id: who.id, login: who.login };
	}
	/**
	 * A pool scaler token's or an operator's request: either may read the pool's demand, drain,
	 * undrain and retire pool machines, and fence a VM that never paired, and a scaler token nothing
	 * else. Refused as `operator` refuses.
	 */
	async function scalerOrOperator(
		request: Request,
	): Promise<{ kind: "operator"; id: string; login: string } | { kind: "scaler"; id: string }> {
		let token = bearer(request);
		if (token.startsWith(POOL_SCALER_PREFIX)) {
			if (!auth.config.operators?.size) fail("pool-disabled");
			let found = await auth.storage.pool.scalerToken(sha256(token));
			if (!found) fail("authentication-required");
			return { kind: "scaler", id: found.id };
		}
		return { kind: "operator", ...await operator(request) };
	}
	/** A pool status token's or an operator's request: either may read the pool's status. */
	async function poolReader(request: Request) {
		let token = bearer(request);
		if (token.startsWith(POOL_STATUS_PREFIX)) {
			if (!auth.config.operators?.size) fail("pool-disabled");
			if (!await auth.storage.pool.statusToken(sha256(token))) fail("authentication-required");
			return;
		}
		await operator(request);
	}
	/**
	 * An operator mints a one-time key that pairs one pool machine named `label`, within `ttlMinutes`
	 * (15 by default, 60 at most). Minting another for the label replaces one not spent yet.
	 */
	route("POST", "/api/pool/pairing-keys", async request => {
		let who = await operator(request);
		let { label, ttlMinutes } = z.object({
			label: machineLabel,
			ttlMinutes: z.number().int().min(1).max(60).optional(),
		}).strict().parse(await body(request));
		let key = `${POOL_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
		let now = auth.clock();
		let expiresAt = new Date(now.getTime() + (ttlMinutes ?? 15) * 60_000);
		await auth.storage.pool.mintPairingKey(options.lease(), {
			id: crypto.randomUUID(),
			digest: sha256(key),
			label,
			createdBy: who.id,
			createdAt: now,
			expiresAt,
		});
		console.info(`chopin: ${who.login} minted a pairing key for pool machine ${label}`);
		return json({ key, label, expiresAt: expiresAt.toISOString() }, 201);
	});
	/** An operator mints a token that reads the pool's status and nothing else. */
	route("POST", "/api/pool/status-tokens", async request => {
		let who = await operator(request);
		let { name } = z.object({ name: z.string().trim().min(1).max(100) }).strict().parse(
			await body(request),
		);
		let token = `${POOL_STATUS_PREFIX}${randomBytes(32).toString("base64url")}`;
		let id = crypto.randomUUID();
		await auth.storage.pool.createStatusToken({
			id,
			digest: sha256(token),
			name,
			createdBy: who.id,
			createdAt: auth.clock(),
		});
		return json({ token, id }, 201);
	});
	/**
	 * An operator mints a token for the pool's scaler: it reads the pool's demand and drains,
	 * undrains and retires pool machines, and nothing else.
	 */
	route("POST", "/api/pool/scaler-tokens", async request => {
		let who = await operator(request);
		let { name } = z.object({ name: z.string().trim().min(1).max(100) }).strict().parse(
			await body(request),
		);
		let token = `${POOL_SCALER_PREFIX}${randomBytes(32).toString("base64url")}`;
		let id = crypto.randomUUID();
		await auth.storage.pool.createScalerToken({
			id,
			digest: sha256(token),
			name,
			createdBy: who.id,
			createdAt: auth.clock(),
		});
		console.info(`chopin: ${who.login} minted pool scaler token ${id}`);
		return json({ token, id }, 201);
	});
	/**
	 * The pool's scaler fences an Azure VM that never paired before deleting it, so it can't pair in
	 * between and be given work: `204` once fenced (now or before), or once the machine that paired
	 * as it is revoked or retired, as it never pairs again; `409` `attestation-in-use` with the live
	 * machine that paired as it, which the scaler must retire first. The ID is read as pairing reads
	 * it, so `invalid-request` for one that names no virtual machine, which would fence none.
	 */
	route("POST", "/api/pool/attestations/fence", async request => {
		await scalerOrOperator(request);
		let { resourceId } = z.object({ resourceId: z.string().min(1).max(1024) }).strict().parse(
			await body(request),
		);
		let vm = virtualMachine(resourceId);
		if (!vm) fail("invalid-request");
		let fenced = await auth.storage.machines.fenceResource(vm.resourceId, auth.clock());
		if (fenced.machineId) {
			return json({ error: "attestation-in-use", machine: fenced.machineId }, 409);
		}
		return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
	});
	route("DELETE", "/api/pool/scaler-tokens/:id", async (request, params) => {
		await operator(request);
		if (!await auth.storage.pool.revokeScalerToken(params.id, auth.clock())) fail("not-found");
		return json({ revoked: true });
	});
	route("DELETE", "/api/pool/status-tokens/:id", async (request, params) => {
		await operator(request);
		if (!await auth.storage.pool.revokeStatusToken(params.id, auth.clock())) fail("not-found");
		return json({ revoked: true });
	});
	/**
	 * The pool's machines and what each runs, for an operator or a pool status token: never whom it
	 * runs for.
	 */
	route("GET", "/api/pool/machines", async request => {
		await poolReader(request);
		let machines = await auth.storage.machines.pool();
		return json(
			await Promise.all(machines.map(async machine => {
				let live = connections.machine(machine.id);
				let newest = connections.newest(machine.id);
				let work = await workOn(machine.id);
				return {
					id: machine.id,
					label: machine.label,
					connected: live.length > 0,
					protocol: newest?.protocol ?? null,
					version: live.find(value => value.version)?.version ?? null,
					sandbox: newest?.about?.sandbox
						? {
							engine: newest.about.sandbox.engine,
							...("hypervisor" in newest.about.sandbox && newest.about.sandbox.hypervisor
								? { hypervisor: newest.about.sandbox.hypervisor }
								: {}),
						}
						: null,
					draining: !!machine.drainingAt || !!newest?.about?.draining,
					capabilities: machine.capabilities ?? [],
					running: {
						planners: work.filter(item => item.kind === "planner").length,
						runs: work.filter(item => item.kind !== "planner" && item.waiting === undefined).length,
					},
					queued: work.filter(item => item.waiting !== undefined).length,
					resources: resourcesShown(machine),
				};
			})),
		);
	});
	/** An operator revokes a pool machine: its connection ends and its token is refused from then on. */
	route("POST", "/api/pool/machines/:id/revoke", async (request, params) => {
		await operator(request);
		z.object({}).strict().parse(await body(request));
		let machine = await auth.storage.machines.get(params.id);
		if (!machine || machine.owner.kind !== "pool") fail("not-found");
		let revoked = await auth.machines.revokePool(machine.id).catch((error: unknown) => {
			if (error instanceof MachineCutoffError) return error;
			throw error;
		});
		if (!revoked) fail("not-found");
		await disconnectMachine(machine.id);
		if (revoked instanceof MachineCutoffError) return cutoffIncomplete(revoked, "revoke it again");
		return json({ revoked: true });
	});
	/**
	 * What a pool machine holds now: the launches the pool admitted to it, the builds holding or
	 * waiting for its slots, the Planners it was told to run, and the investigations bound to it.
	 */
	async function poolHeld(machineId: string) {
		let live = new Set(connections.machine(machineId).map(value => value.id));
		let investigations =
			(await service.store.active()).filter(item =>
				!!item.connectionId && live.has(item.connectionId)
				&& ["queued", "running", "publishing"].includes(item.state)
			).length;
		let admitted = poolQueue.admittedTo(machineId);
		// What the pool took from it whose copy there isn't ended yet still holds it, as does a Planner
		// it ran before a start that it hasn't connected to keep yet.
		let left = [...poolCopies.values(), ...poolUnclaimed.values()]
			.filter(value => value.machineId === machineId).map(value => value.item);
		let count = (kind: PoolItem["kind"]) => left.filter(item => item.kind === kind).length;
		return {
			planners: Math.max(
				admitted.filter(item => item.kind === "planner").length + count("planner"),
				dispatched.get(machineId)?.size ?? 0,
			),
			runs: Math.max(
				admitted.filter(item => item.kind === "run").length + count("run"),
				connections.machineDocuments(machineId).length + investigations,
			),
		};
	}
	/**
	 * Since when each pool machine has held nothing, by machine: none while it holds something. A
	 * machine first seen idle counts from then.
	 */
	let poolIdleSince = new Map<string, number>();
	/** How long a pool machine has held nothing, in milliseconds; null while it holds something. */
	function idleFor(machineId: string, held: { planners: number; runs: number }, now: number) {
		if (held.planners || held.runs) {
			poolIdleSince.delete(machineId);
			return null;
		}
		let since = poolIdleSince.get(machineId) ?? now;
		poolIdleSince.set(machineId, since);
		return now - since;
	}
	/**
	 * The scaler, or an operator, marks a pool machine draining: nothing new is placed there,
	 * running launches finish, and its idle Planners move off. The mark outlives a restart.
	 */
	route("POST", "/api/pool/machines/:id/drain", async (request, params) => {
		await scalerOrOperator(request);
		let found = await connections.admitting(params.id, async () => {
			if (!await auth.storage.machines.drain(params.id, auth.clock())) return false;
			connections.drain(params.id, true);
			return true;
		});
		if (!found) fail("not-found");
		await poolDrained(params.id);
		connections.wakePool();
		return new Response(null, { status: 204 });
	});
	/**
	 * A pool machine started draining: what the pool admitted there and it hasn't started goes back
	 * in the pool's line at its place, for another machine; what it runs finishes there.
	 */
	async function poolDrained(machineId: string) {
		await connections.locked("pool", async () => {
			for (let item of poolQueue.admittedTo(machineId)) {
				if (item.kind === "planner") continue;
				let requeued = false;
				if (await service.store.get(item.id)) {
					await service.mutate(item.id, value => {
						if (value.state !== "queued" || value.connectionId === POOL_CHOICE) return;
						value.connectionId = POOL_CHOICE;
						requeued = true;
					});
				} else {
					requeued = await options.implementations?.()?.lostPool(
						item.documentId,
						item.id,
						machineId,
						true,
					) === "requeued";
				}
				if (requeued) poolQueue.requeue(item.id);
			}
		});
	}
	/** The mark goes, as when demand returns before the machine is retired. */
	route("DELETE", "/api/pool/machines/:id/drain", async (request, params) => {
		await scalerOrOperator(request);
		let found = await connections.admitting(params.id, async () => {
			if (!await auth.storage.machines.drain(params.id)) return false;
			connections.drain(params.id, false);
			return true;
		});
		if (!found) fail("not-found");
		connections.wakePool();
		return new Response(null, { status: 204 });
	});
	/**
	 * Retire a pool machine the scaler drained: only while it is draining and holds nothing, checked
	 * under the pool's lock and then the machine's, so no admission is under way; it is revoked, as
	 * an operator's revocation does. Otherwise `machine-busy`, saying what it runs. An unknown or
	 * retired machine answers as retired, so the scaler may ask again.
	 */
	route("POST", "/api/pool/machines/:id/retire", async (request, params) => {
		await scalerOrOperator(request);
		let machine = await auth.storage.machines.get(params.id);
		if (!machine || machine.owner.kind !== "pool") return new Response(null, { status: 204 });
		let cutoff = (error: unknown) => {
			if (error instanceof MachineCutoffError) return error;
			throw error;
		};
		if (machine.revokedAt) {
			// Retired already: its cutoff runs again, so a scaler asking again learns when it's done.
			let again = await auth.machines.revokePool(machine.id).catch(cutoff);
			return again instanceof MachineCutoffError
				? cutoffIncomplete(again, "retire it again")
				: new Response(null, { status: 204 });
		}
		let busy = await connections.locked("pool", async () => {
			// What ended lets go of the machine first.
			await settlePool();
			return connections.admitting(params.id, async () => {
				// The server's mark as stored now (undraining takes this machine's lock too), kept
				// across a restart, or its connector's word.
				let current = await auth.storage.machines.get(params.id);
				let draining = !!current?.drainingAt || connections.drained(params.id)
					|| connections.machine(params.id).some(value => value.about?.draining);
				let running = await poolHeld(params.id);
				if (!draining || running.planners || running.runs) return { draining, running };
				let revoked = await auth.machines.revokePool(params.id).catch(cutoff);
				return revoked instanceof MachineCutoffError ? revoked : revoked ? undefined : {
					draining,
					running,
				};
			});
		});
		if (busy instanceof MachineCutoffError) {
			// Revoked, but not every AI launch of it is known to have ended: the scaler keeps the VM
			// and asks again, which ends the rest.
			await disconnectMachine(params.id);
			return cutoffIncomplete(busy, "retire it again");
		}
		if (busy) {
			return json({
				error: "machine-busy",
				message: busy.draining
					? "This pool machine still runs work; retire it once it holds nothing."
					: "Drain this pool machine before retiring it.",
				running: busy.running,
			}, 409);
		}
		await disconnectMachine(params.id);
		console.info(`chopin: pool machine ${params.id} retired`);
		return new Response(null, { status: 204 });
	});
	/**
	 * What the pool needs, for its scaler: each pool machine's state, room and what it holds, and
	 * the launches waiting that no connected machine can take now, grouped by what they need, with
	 * why. Never whom anything runs for.
	 */
	route("GET", "/api/pool/demand", async request => {
		let token = bearer(request);
		if (token.startsWith(POOL_STATUS_PREFIX)) await poolReader(request);
		else await scalerOrOperator(request);
		await connections.locked("pool", () => settlePool());
		let now = auth.clock().getTime();
		let machines = await auth.storage.machines.pool();
		let shown = await Promise.all(machines.map(async machine => {
			let newest = connections.newest(machine.id);
			let connected = connections.machine(machine.id).length > 0;
			let draining = connections.drained(machine.id) || !!machine.drainingAt
				|| !!newest?.about?.draining;
			let applied = newest?.about?.resources?.applied;
			let held = (applied as HeldResources | undefined)?.held;
			let admitted = poolQueue.admittedTo(machine.id);
			let runs = admitted.filter(item => item.kind === "run").length;
			let used = admitted.reduce(
				(sum, item) =>
					sum + ((item.kind === "planner" ? applied?.sizes?.planner : applied?.sizes?.build)
						?.memoryMib ?? applied?.agentMemoryMib ?? 0)
					+ AGENT_MEMORY_RESERVE_MIB,
				0,
			);
			let running = await poolHeld(machine.id);
			return {
				id: machine.id,
				label: machine.label,
				...(machine.resourceId ? { resourceId: machine.resourceId } : {}),
				connected,
				draining,
				capabilities: machine.capabilities ?? [],
				room: {
					// An investigation there runs alone: no build slot is free beside it.
					builds: connected && !draining && !admitted.some(item => item.alone)
						? Math.max(0, connections.capacity(machine.id) - runs - (held?.builds ?? 0))
						: 0,
					plannerMemoryMib: connected && !draining && applied
						? Math.max(0, applied.memoryMib - used - (held?.memoryMib ?? 0))
						: 0,
				},
				running,
				idleMs: idleFor(machine.id, running, now),
			};
		}));
		let groups = new Map<string, {
			needs: string[];
			kind: PoolItem["kind"];
			count: number;
			oldestWaitMs: number;
			reason: "no-room" | "no-capable-connected";
		}>();
		for (let item of poolQueue.waiting()) {
			let capable = shown.filter(machine =>
				machine.connected && !machine.draining && !lacking(machine.capabilities, item.needs).length
			);
			if (capable.some(machine => poolRoom(machine.id, item, poolQueue.admittedTo(machine.id)))) {
				continue;
			}
			let needs = item.needs.toSorted();
			let reason = capable.length ? "no-room" as const : "no-capable-connected" as const;
			let key = `${item.kind}\n${needs.join(",")}\n${reason}`;
			let group = groups.get(key) ?? { needs, kind: item.kind, count: 0, oldestWaitMs: 0, reason };
			group.count++;
			group.oldestWaitMs = Math.max(group.oldestWaitMs, now - item.at);
			groups.set(key, group);
		}
		return json({
			at: now,
			machines: shown,
			unplaceable: [...groups.values()],
			queued: poolQueue.waiting().length,
		});
	});
	/** An operator sets how many Planners and runs one person may have at once on the pool. */
	route("PUT", "/api/pool/caps/:userId", async (request, params) => {
		await operator(request);
		let caps = z.object({
			planners: z.number().int().min(0).max(100),
			runs: z.number().int().min(0).max(100),
		}).strict().parse(await body(request));
		if (!await auth.storage.users.get(params.userId)) fail("not-found");
		await auth.storage.pool.setCaps({ userId: params.userId, ...caps });
		poolCaps.set(params.userId, caps);
		return json(caps);
	});
	/** The owner renames a machine: the name shown in Chopin and by `chopin status`. */
	route("POST", "/api/connector/machines/:id/label", async (request, params) => {
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		let { label } = z.object({ label: machineLabel }).strict().parse(await body(request));
		if (!await auth.machines.rename(params.id, session.user.id, label)) fail("not-found");
		return json({ label });
	});
	/**
	 * The owner saves the CPU and memory limits their machine's agents run under, as Docker
	 * Desktop's Resources settings set its VM, the size of each Planner and each build, as
	 * Codespaces offers machine types, and how many builds it runs at once, or with `{}` goes back
	 * to the defaults. Each must fit the host its connector last reported, a size by its memory
	 * whatever the limits beside it, which its connector holds it to; its polls are woken to hand
	 * them over, and agents started from then on run under them.
	 */
	route("POST", "/api/connector/machines/:id/resources", async (request, params) => {
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		let size = z.object({ processors: z.number().int(), memoryMib: z.number().int() }).strict();
		let limits = z.object({
			cpus: z.number().int().optional(),
			memoryMib: z.number().int().optional(),
			planner: size.optional(),
			build: size.optional(),
			builds: z.number().int().optional(),
		}).strict().parse(await body(request));
		let machine = (await auth.machines.list(session.user.id)).find(value => value.id === params.id);
		if (!machine) fail("not-found");
		let host = machine.resourceReport?.host;
		if (!host) {
			fail(
				"resources-unknown",
				"This machine's connector hasn't said how many processors and how much memory it has. "
					+ "Run `chopin update` on it, then connect it again.",
			);
		}
		if (!limitsFit(limits, host)) {
			let range = limitRanges(host);
			let sizes = [
				"Auto",
				...AGENT_SIZES.filter(each => agentSizeFits(each, { memoryMib: range.memoryMib.max }))
					.map(each => each.name),
			];
			fail(
				"resources-out-of-range",
				`This machine takes ${range.cpus.min} to ${range.cpus.max} CPUs and `
					+ `${range.memoryMib.min / MIB_PER_GIB} to ${range.memoryMib.max / MIB_PER_GIB} GiB `
					+ `of memory, in whole GiB, Planners and builds sized ${
						sizes.length > 1 ? `${sizes.slice(0, -1).join(", ")} or ${sizes.at(-1)}` : sizes[0]
					}, and 1 to ${BUILDS_MAX} builds at once.`,
			);
		}
		let saved = savedLimits({ resourceLimits: limits });
		if (!await auth.storage.machines.limitResources(machine.id, session.user.id, saved)) {
			fail("not-found");
		}
		connections.wakeMachine(machine.id);
		return json({ resources: resourcesShown({ ...machine, resourceLimits: saved }) });
	});
	/**
	 * A person sets one of their machines, or a teammate's machine listed to them (shared, its owner
	 * and they able to push to a repository), as their favorite, which Automatic prefers, or clears
	 * it. Only one machine is a person's favorite.
	 */
	route("POST", "/api/connector/machines/:id/favorite", async (request, params) => {
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		let { favorite } = z.object({ favorite: z.boolean() }).strict().parse(await body(request));
		let userId = session.user.id;
		// Replacing the favorite needs the stored one known first.
		await readChoices();
		let own = (await auth.machines.list(userId)).some(machine => machine.id === params.id);
		// The pool, `POOL_CHOICE`, may be anyone's favorite while it has machines.
		let pool = params.id === POOL_CHOICE
			&& (!favorite || (await auth.storage.machines.pool()).length > 0);
		let listed = own || pool || (favorite
			? (await listedTo(
				session,
				(await sharedByOthers(userId)).filter(machine => machine.id === params.id),
			)).length > 0
			: connections.favorite(userId) === params.id);
		if (!listed) fail("not-found");
		if (favorite || connections.favorite(userId) === params.id) {
			let machineId = favorite ? params.id : undefined;
			let changed = await changingFavorites(params.id, async () => {
				let changed = connections.favorite(userId) !== machineId;
				await auth.storage.machines.favor(
					{ userId, ...(machineId ? { machineId } : {}) },
					auth.clock(),
				);
				connections.favor(userId, machineId);
				return changed;
			});
			// Default machine's Planners of the person's documents follow the new favorite.
			for (let channel of changed ? await created(userId) : []) {
				await reachShared(channel);
				await redefault(
					channel,
					label =>
						`${session.user.login} changed their favorite machine, so ${label} stopped running `
						+ "this document's Planner.",
				);
			}
		}
		return json({ favorite: connections.favorite(userId) ?? null });
	});
	/**
	 * The owner shares a machine with teammates, or stops. Shared, teammates can see and choose it,
	 * and it may run the Planner of a document on Default machine whose creator has no machine of
	 * their own that can, in a repository its owner can push to. Stopping takes no new teammate
	 * documents, clears the teammates' choices of it, and ends the Planners it runs for them: at
	 * once where idle, else once their current work finishes.
	 */
	route("POST", "/api/connector/machines/:id/shared", async (request, params) => {
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		let { shared } = z.object({ shared: z.boolean() }).strict().parse(await body(request));
		let userId = session.user.id;
		await readChoices();
		let found = await changingFavorites(params.id, async () => {
			let found = await auth.machines.share(params.id, userId, shared);
			// Storage forgot teammates' favorites of it with the sharing.
			if (found && !shared) connections.unfavor(params.id, userId);
			return found;
		});
		if (!found) fail("not-found");
		finishing.delete(params.id);
		let teammates: ChannelRecord[] = [];
		if (!shared) {
			// A teammate's choice of the machine ends with the sharing, so it never holds back their
			// own work; the Planner it placed there finishes and stops as Default machine's does.
			// Only a document the machine ran, was asked to run or was placing the Planner of, or
			// that someone uses, is then given to Default machine; any other just loses the choice.
			for (let { documentId, owner } of connections.choosing(params.id)) {
				if (owner === userId) continue;
				let channel = await auth.storage.channels.get(documentId);
				let ran = !!channel && (
					options.attachments?.()?.holding(documentId)?.machineId === params.id
					|| !!dispatched.get(params.id)?.has(documentId)
					|| placedChoices(channel).includes(params.id)
				);
				await auth.storage.machines.choose({ channelId: documentId, userId: owner }, auth.clock());
				connections.choose(documentId, owner, undefined);
				options.chosen?.(documentId, owner);
				if (!ran && !inUse.has(documentId)) continue;
				defaults.set(documentId, params.id);
				inUse.set(documentId, auth.clock().getTime());
			}
			for (let [documentId, machineId] of defaults) {
				if (machineId !== params.id) continue;
				let channel = await auth.storage.channels.get(documentId);
				if (channel && channel.createdBy !== userId) teammates.push(channel);
			}
			// A teammate mid-reply, mid-question or mid-run keeps the Planner until it finishes;
			// recorded before sharing ends, so no poll in between moves it.
			let busy = new Set(
				teammates.filter(channel => options.attachments?.()?.busy(channel.id)).map(value =>
					value.id
				),
			);
			if (busy.size) finishing.set(params.id, { login: session.user.login, documents: busy });
			for (let key of reach.keys()) if (key.startsWith(`${params.id}\n`)) reach.delete(key);
		}
		connections.share(params.id, shared);
		for (let channel of teammates) {
			if (!finishing.get(params.id)?.documents.has(channel.id)) {
				await redefault(channel, stoppedSharing(session.user.login));
			}
		}
		await plannersMoved(params.id, userId, shared);
		return json({ shared });
	});
	route("POST", "/api/connector/machines/:id/revoke", async (request, params) => {
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		z.object({}).strict().parse(await body(request));
		let revoked = await revokeMachine(params.id, session.user.id);
		if (!revoked) fail("not-found");
		await disconnectMachine(params.id);
		if (revoked instanceof MachineCutoffError) {
			return cutoffIncomplete(revoked, "disconnect it again");
		}
		return json({ revoked: true });
	});
	/** Whether a Planner backend of the machine is attached, or was cut by a deploy and is expected back. */
	function backed(machineId: string): boolean {
		return !!options.attachments?.()?.machineBacked(machineId);
	}
	/**
	 * The caller's own machines, whatever repositories they have checkouts of, and the machines
	 * teammates share that serve the document's repository while their owners can push to it (for
	 * a caller who can push to it too); the one they chose for a document (null for automatic), and
	 * the machine automatic would use now. A machine is connected for the document when one of its
	 * live connections serves its repository.
	 */
	async function machineChoice(userId: string, channel: ChannelRecord, canPush: boolean) {
		let { id: documentId, repositoryId } = channel;
		await readChoices();
		let pool = await poolShown(channel);
		let serving = await auth.machines.list(userId);
		let chosen = connections.chosen(documentId, userId);
		let others = canPush ? await sharedByOthers(userId) : [];
		let teammates = others.length
			? await sharedServing(others, async () => [{
				id: repositoryId,
				owner: channel.repositoryOwner,
				name: channel.repositoryName,
			}])
			: [];
		let favorite = connections.favorite(userId);
		// What Automatic would use now, shown beside it even while a machine is chosen: the
		// favorite where it is a teammate's machine listed here, else the person's own.
		let automatic: Connection | undefined;
		let live = [
			...connections.shared(repositoryId, userId).filter(value =>
				value.machineId === favorite && teammates.some(({ machine }) => machine.id === favorite)
			),
			...connections.candidates(repositoryId, userId, documentId, null),
		];
		for (let connection of live) {
			if (!await busy(connection)) {
				automatic = connection;
				break;
			}
		}
		automatic ??= live[0];
		// With no connection of its own yet in this process (a deploy just replaced the last), a
		// machine whose backend holds the document's Planner is still the machine it runs on.
		let carried = options.attachments?.()?.holding(documentId);
		let automaticId = automatic?.machineId
			?? (carried?.attached && carried.userId === userId ? carried.machineId : undefined);
		let label = (id: string) =>
			serving.find(machine => machine.id === id)?.label
				?? teammates.find(({ machine }) => machine.id === id)?.machine.label ?? null;
		let capable = (machineId: string) => {
			let live = connections.machine(machineId);
			return live.length
				? live.some(value => serves(value, repositoryId) && runsPlanners(value))
				: !!options.planners && auth.machines.durable
					&& !!connections.about(machineId)?.plannerCommand;
		};
		return {
			choice: chosen ?? null,
			/** What a machine must have to take a teammate's or pool launch of the document. */
			needs: channel.needs ?? [],
			/**
			 * The pool, which takes the document's work for someone with no machine of their own, or
			 * who chose it: how many of its machines have what the document needs, and how many of
			 * those are connected now. Null where there is no pool, or none of its machines would do.
			 */
			pool,
			/** The caller's favorite machine, theirs or a teammate's, which Automatic prefers where it serves the repository. */
			favorite: favorite ?? null,
			planner: plannerState(userId, channel, serving),
			// Where its Planner runs is the creator's choice, once they made one: another person's
			// choice runs only their own builds and runs.
			...(userId !== channel.createdBy && connections.chosen(documentId, channel.createdBy)
				? { creatorDecides: true as const }
				: {}),
			// Automatic is the pool for someone who favors it, or has no machine that takes the work.
			automatic: (favorite === POOL_CHOICE || !automaticId) && await poolShown(channel)
				? { id: POOL_CHOICE, label: POOL_LOGIN, favorite: favorite === POOL_CHOICE }
				: automaticId
				? { id: automaticId, label: label(automaticId), favorite: automaticId === favorite }
				: null,
			machines: [
				...serving.map(machine => {
					let live = connections.machine(machine.id);
					return {
						id: machine.id,
						label: machine.label,
						teammate: false,
						connected: live.some(value => serves(value, repositoryId)) || backed(machine.id),
						reauthorize: !!machine.reauthorizeAt,
						createdAt: machine.createdAt.getTime(),
						lastSeenAt: machine.lastSeenAt.getTime(),
						version: live.find(value => value.version)?.version ?? null,
						...described(live),
						// An offline machine keeps its server or computer icon.
						service: live.length
							? live.some(value => value.about?.service)
							: !!connections.about(machine.id)?.service,
						// Whether it can run the document's Planner when chosen: it has a Planner command.
						runsPlanners: capable(machine.id),
					};
				}),
				...await Promise.all(teammates.map(async ({ machine }) => ({
					...await teammateFacts(machine),
					connected: connections.machine(machine.id).some(value => serves(value, repositoryId))
						|| backed(machine.id),
					runsPlanners: capable(machine.id),
				}))),
				// The pool, chosen as a whole: any of its machines that has what the document needs.
				...pool
					? [{
						id: POOL_CHOICE,
						label: pool.label,
						teammate: false,
						pool: true,
						connected: pool.connected > 0,
						createdAt: 0,
						lastSeenAt: 0,
						version: null,
						service: true,
						runsPlanners: !!options.planners && auth.machines.durable,
					}]
					: [],
			],
		};
	}
	/**
	 * What of `userId`'s runs or waits on the pool, as the Machines page shows it: each launch's
	 * document, what it is, and its place in the pool's line while it waits.
	 */
	async function poolWorkOf(userId: string): Promise<MachineWork[]> {
		let found: MachineWork[] = [];
		let login = (await auth.storage.users.get(userId))?.login ?? null;
		for (let item of [...poolQueue.admitted(), ...poolQueue.waiting()]) {
			if (item.userId !== userId) continue;
			let channel = await auth.storage.channels.get(item.documentId);
			if (!channel) continue;
			let position = poolQueue.position(item.id);
			found.push({
				kind: item.kind === "planner"
					? "planner"
					: await service.store.get(item.id)
					? "investigation"
					: "build",
				id: item.id,
				login,
				document: {
					id: channel.id,
					title: channel.title,
					url: await documentUrl(channel, auth.storage.channels),
				},
				...(position ? { waiting: position } : {}),
			});
		}
		return found;
	}
	/** The pool as a document's machine menu shows it: its machines that would do, connected or not. */
	async function poolShown(channel: ChannelRecord) {
		let needs = needsOnPool(channel.needs);
		let capable = (await auth.storage.machines.pool()).filter(machine =>
			!lacking(machine.capabilities, needs).length
		);
		if (!capable.length) return null;
		return {
			label: POOL_LOGIN,
			machines: capable.length,
			connected:
				capable.filter(machine => connections.machine(machine.id).some(takesGuests)).length,
		};
	}
	/**
	 * Who runs the document's Planner, as its chooser sees it, or null when Chopin does not run
	 * Planners on machines: `held` by another account (named), `attached` through the caller's own
	 * account (with which of their machines, if one), `disconnected` when that account's Planner
	 * dropped with its work kept for it, `starting` while the machine chosen for it, or Default
	 * machine's for its creator, has yet to attach, else `none`.
	 */
	function plannerState(userId: string, channel: ChannelRecord, serving: Array<{ id: string }>) {
		if (!options.planners || !auth.machines.durable) return null;
		let holder = options.attachments?.()?.holding(channel.id);
		if (holder && holder.userId !== userId) {
			return { state: "held" as const, login: holder.login, machine: null };
		}
		if (holder?.attached) {
			let machine = serving.some(value => value.id === holder.machineId) ? holder.machineId! : null;
			return { state: "attached" as const, login: holder.login, machine };
		}
		if (holder?.disconnected) {
			let machine = serving.some(value => value.id === holder.machineId) ? holder.machineId! : null;
			return { state: "disconnected" as const, login: holder.login, machine };
		}
		// Its creator is told where a member's choice that can run it places it, as Default would.
		let machine = plannerMachine(channel, userId)
			?? (userId === channel.createdBy ? placedChoices(channel)[0] : undefined);
		if (machine && readyFor(machine, channel, userId)) {
			// A teammate's shared machine says whose it is; the caller's own is named by its id.
			let teammate = connections.machine(machine).find(value => value.owner !== userId);
			return { state: "starting" as const, login: teammate?.login ?? null, machine };
		}
		return { state: "none" as const, login: null, machine: null };
	}
	route("GET", "/api/documents/:id/machine", async (request, params) => {
		let { session, channel, repository } = await access(
			await auth.sessions.authenticate(request),
			params.id,
			false,
		);
		return json(
			await machineChoice(
				session.user.id,
				channel,
				repository.permissions.push || repository.permissions.admin,
			),
		);
	});
	/** Choose one of the caller's machines for a document's work, or null for automatic. */
	route("POST", "/api/documents/:id/machine", async (request, params) => {
		let { session, channel } = await access(
			await auth.sessions.authenticate(request),
			params.id,
			true,
		);
		let { machine } = z.object({ machine: z.string().min(1).max(100).nullable() }).strict().parse(
			await body(request),
		);
		let userId = session.user.id;
		// Choosing replaces a stored choice, so the stored ones must be known first.
		await readChoices();
		if (machine !== null) {
			let current = await machineChoice(userId, channel, true);
			if (
				machine === POOL_CHOICE
					? !current.pool
					: !current.machines.some(value => value.id === machine)
			) {
				let owned = (await auth.machines.list(userId)).some(value => value.id === machine);
				fail(owned ? "repository-unserved" : "not-found");
			}
		}
		await auth.storage.machines.choose(
			{ channelId: channel.id, userId, ...(machine ? { machineId: machine } : {}) },
			auth.clock(),
		);
		// Where the person's Planner of the document runs now, chosen or Default machine's; and the
		// machines members' choices place it on, while its creator chose none.
		let previous = plannerMachine(channel, userId);
		let placing = connections.chosen(channel.id, channel.createdBy) ? [] : ableChoices(channel);
		connections.choose(channel.id, userId, machine ?? undefined);
		// Default machine picks again for its creator, as for any change of choice.
		if (userId === channel.createdBy) defaults.delete(channel.id);
		let next = plannerMachine(channel, userId);
		// The machines that stop: the one that ran it, unless it is the one that runs it now.
		let stops = new Set(previous && previous !== next ? [previous] : []);
		// A choice that places the Planner also ends it on every other machine that runs it, was
		// asked to, or was placing it, and the other members' choices of those machines with it, so
		// none takes it back. The creator's always places it. A member's does only where its machine
		// can run it for them now; one that cannot (a machine without a Planner command, an offline
		// one, one whose owner can't push) is stored and stops nothing else: the Planner keeps
		// running where it is, a reply under way included, and the machine takes it once it can and
		// the Planner there has ended.
		let places = userId === channel.createdBy
			|| machine !== null && placesPlanner(channel, userId)
				&& placedChoices(channel).includes(machine);
		if (places) {
			for (let machineId of await displaced(channel, userId, [next, previous], placing)) {
				stops.add(machineId);
			}
		}
		// The new machine starts.
		await stopDisplaced(
			channel,
			stops,
			`${session.user.login} chose ${machine ? "another machine" : "Default machine"}`,
		);
		connections.wake(channel.repositoryId);
		options.chosen?.(channel.id, userId);
		options.plannerStatus?.(channel.id);
		return json(await machineChoice(userId, channel, true));
	});
	/**
	 * A writer sets the capability labels a document needs of a machine that takes a teammate's or
	 * pool launch of it, such as os:windows or tool:verus; an empty list needs none.
	 */
	route("PUT", "/api/documents/:id/needs", async (request, params) => {
		let { channel } = await access(await auth.sessions.authenticate(request), params.id, true);
		let { needs } = z.object({ needs: z.array(z.string().max(100)).max(64) }).strict().parse(
			await body(request),
		);
		let saved = await auth.storage.channels.setNeeds({
			id: channel.id,
			needs: checkedNeeds(needs),
		});
		if (saved.changed) needsChanged(saved.channel);
		return json({ needs: saved.channel.needs ?? [] });
	});
	/**
	 * A document's needs changed: what of it waits in the pool's line needs them, its machines poll
	 * again, so a Planner on one that no longer has them moves, and what its people are told of its
	 * Planner may have changed.
	 */
	function needsChanged(channel: ChannelRecord) {
		// What of it waits in the pool's line needs them from now on.
		poolQueue.renew(channel.id, needsOnPool(channel.needs));
		connections.wake(channel.repositoryId);
		options.plannerStatus?.(channel.id);
	}
	route("GET", "/api/documents/:id/experiments", async (request, params) => {
		await access(await auth.sessions.authenticate(request), params.id, false);
		let source = await service.store.published(params.id);
		return json({
			// A spike's callout under its passage is its record in the document.
			experiments: [
				...(await service.store.list(params.id)).filter(value => !value.spike),
				...(source ? [source] : []),
			].map(value => ({
				id: value.id,
				brief: value.brief,
				buildBlocker: value.buildBlocker,
				state: value.state,
				revision: value.revision,
				requester: value.requester,
				decisionCount: value.decisions.length,
				progress: value.progress,
				createdAt: value.createdAt,
			})),
		});
	});
	route("POST", "/api/documents/:id/experiments", async (request, params) => {
		let { session, channel } = await access(
			await auth.sessions.authenticate(request),
			params.id,
			true,
		);
		// Like Research, investigations start only in a top-level document.
		if (channel.parentChannelId) fail("child-document");
		await mutationAllowed(params.id);
		let input = z.object({
			id: z.string().uuid(),
			brief: z.string().min(1).max(limits.brief),
		}).strict().parse(await body(request));
		return json(
			publicInvestigation(
				await service.create(params.id, session.user.id, input.brief, input.id),
			),
		);
	});
	route("GET", "/api/documents/:id/experiments/:experiment", async (request, params) => {
		await access(await auth.sessions.authenticate(request), params.id, false);
		return json(await published(await owned(params.experiment, params.id)));
	});
	route("GET", "/api/documents/:id/investigation-provenance", async (request, params) => {
		await access(await auth.sessions.authenticate(request), params.id, false);
		let value = await service.store.published(params.id);
		if (!value) fail("not-found");
		let user = await auth.storage.users.get(value.requester);
		return json(
			{
				investigationId: value.id,
				parentChannelId: value.documentId,
				brief: value.brief,
				viewCount: value.result?.views.length ?? 0,
				...(user ? { startedBy: user.login } : {}),
			} satisfies InvestigationProvenance,
		);
	});
	route("POST", "/api/documents/:id/experiments/:experiment/run", async (request, params) => {
		let { session, channel } = await access(
			await auth.sessions.authenticate(request),
			params.id,
			true,
		);
		await mutationAllowed(params.id);
		z.object({}).strict().parse(await body(request));
		let value = await service.store.get(params.experiment);
		if (!value || value.documentId !== params.id) fail("not-found");
		let context = await options.context(params.id);
		if (!context) fail("not-found");
		let connection = await choose(session.user.id, channel.repositoryId, params.id);
		let result = await service.authorize(value.id, connection.id, {
			id: value.id,
			documentId: params.id,
			requester: value.requester,
			authorizer: session.user.id,
			brief: value.brief,
			source: value.input?.source
				?? await sourceFor(connection, channel.id, undefined, session.user.id),
			context: `Document revision ${context.revision}\n${context.source}`,
		});
		// On the pool it waits in the pool's line until a pool machine admits it.
		if (connection === poolPlace) {
			poolQueue.enqueue({
				id: result.id,
				kind: "run",
				userId: session.user.id,
				documentId: params.id,
				repositoryId: channel.repositoryId,
				at: Date.now(),
				needs: needsOnPool(channel.needs),
				alone: true,
			});
			connections.wakePool();
		} else connections.use(params.id, connection.id);
		return json(publicInvestigation(result));
	});
	route("POST", "/api/documents/:id/experiments/:experiment/retry", async (request, params) => {
		await access(await auth.sessions.authenticate(request), params.id, true);
		await mutationAllowed(params.id);
		z.object({}).strict().parse(await body(request));
		let value = await service.store.get(params.experiment);
		if (!value || value.documentId !== params.id) fail("not-found");
		return json(publicInvestigation(await service.retry(value.id)));
	});
	route("POST", "/api/documents/:id/experiments/:experiment/cancel", async (request, params) => {
		let { session } = await access(await auth.sessions.authenticate(request), params.id, true);
		let value = await service.store.get(params.experiment);
		if (!value || value.documentId !== params.id) fail("not-found");
		// Withdrawing a ready card runs nothing, so any writer may; running work is its runner's.
		// Checked on the record being written: a stale "Ready to run" must not stop someone's run.
		let stopped = await service.stop(value.id, "cancelled", "Cancelled by owner.", current => {
			if (
				current.state !== "requested"
				&& (current.input?.authorizer ?? current.requester) !== session.user.id
			) fail("connection-forbidden");
		});
		appTokens?.ended(value.id);
		return json(publicInvestigation(stopped));
	});

	/**
	 * End a revoked machine's live connections, as a connector disconnecting does. A pool machine's
	 * launches go back in the pool's line, or end saying the machine was lost (`poolMachineLost`),
	 * and nothing else ends them.
	 */
	async function disconnectMachine(machineId: string, code?: string) {
		let live = connections.machine(machineId);
		connections.revokeMachine(machineId, code);
		let pooled = (await auth.storage.machines.get(machineId))?.owner.kind === "pool";
		if (pooled) await poolMachineLost(machineId);
		await stopPlanners(
			machineId,
			label =>
				`${label} was disconnected from Chopin, so it stopped running this document's Planner.`,
		);
		// Storage forgets a revoked machine's choices with it.
		if (code === undefined) connections.unchoose(machineId);
		// The pool's launches were handed back or ended as lost above; one whose copy there isn't
		// ended yet waits in `poolCopies`, never ended here as its machine gone.
		if (pooled) return;
		for (let connection of live) await interrupt(connection);
		// Builds that waited for it won't start: they end now rather than after its connector's window,
		// after any admission to it already under way, which would otherwise leave one waiting.
		await connections.admitting(
			machineId,
			async () => await options.implementations?.()?.revoked(machineId),
		);
	}
	/**
	 * The limits a connection was last told its owner saved for its machine's agents, so a poll that
	 * would wait answers at once when they changed since. `told` records them and gives the field an
	 * answer carries them in: none while nothing is saved, which a connector reads as the defaults.
	 */
	let limitsTold = new WeakMap<Connection, string>();
	function told(connection: Connection, machine: StoredMachine): { resources?: ResourceLimits } {
		let limits = savedLimits(machine);
		limitsTold.set(connection, JSON.stringify(limits));
		return Object.keys(limits).length ? { resources: limits } : {};
	}
	function untold(connection: Connection, machine: StoredMachine) {
		// One told nothing yet runs its agents under the defaults.
		return (limitsTold.get(connection) ?? "{}") !== JSON.stringify(savedLimits(machine));
	}
	/**
	 * What a connector reports of its machine's resources on a request of its connection, stored when
	 * it changed, so the Machines page shows the limits it applies now. A request that reports none
	 * changes nothing, and one storage can't keep is logged and tried again on the next request:
	 * the report never fails the connector's call.
	 */
	async function reportedResources(connection: Connection, request: Request) {
		let report = parseResourcesReport(name => request.headers.get(name) ?? undefined);
		if (!report || sameResources(report, connection.about?.resources)) return;
		try {
			await auth.storage.machines.reportResources(connection.machineId, report);
		} catch (error) {
			console.error(
				`chopin: could not record the resources of machine ${connection.machineId} -`,
				error instanceof Error ? error.message : "unknown error",
			);
			return;
		}
		// Applied between claims, never during one: it may run more builds at once now, or fewer.
		await connections.admitting(connection.machineId, async () => {
			connection.about = { ...connection.about, resources: report };
			connections.resized(connection.id);
		});
	}
	/**
	 * Its connector started draining, which it says on every request until it restarts: from then on
	 * the machine takes nothing new, and what it was given but hasn't claimed goes back in line.
	 */
	async function reportedDraining(connection: Connection, request: Request) {
		let draining = request.headers.get(CONNECTOR_DRAINING_HEADER) === "1"
			|| connections.drained(connection.machineId);
		if (draining === !!connection.about?.draining) return;
		await connections.admitting(connection.machineId, async () => {
			let { draining: _was, ...about } = connection.about ?? {};
			connection.about = draining ? { ...about, draining: true } : about;
			connections.resized(connection.id);
		});
		// A pool machine that starts draining hands back to the pool what it hasn't started.
		if (draining && isPool(connection)) await poolDrained(connection.machineId);
	}
	async function disconnect(connection: Connection) {
		connections.revoke(connection.id);
		// A pool machine's work is the pool's: once the machine has no connection left it goes back in
		// line, or ends as lost (`poolMachineLost`), each only once its copy there is ended.
		if (isPool(connection)) {
			if (!connections.machine(connection.machineId).length) {
				await poolMachineLost(connection.machineId);
			}
			return;
		}
		await interrupt(connection);
	}
	async function interrupt(connection: Connection) {
		for (let active of await work(connection, ["queued", "running", "publishing"])) {
			await service.stop(active.id, "interrupted", "Workspace disconnected.");
		}
		await options.implementations?.()?.disconnected(connection.id);
	}
	/**
	 * Re-authorize a connection's machine, its owner for an older connector's one repository, and
	 * for a run's document, with the machine's own GitHub authorization rather than a browser login.
	 * A connection that serves any repository is checked per document, as its work is claimed.
	 */
	async function connector(token: string) {
		// A build's run credential from before a restart is accepted again for the connection that
		// now holds its build, once its machine has come back.
		let durable = !connections.holds(token) ? connections.durableRun(token) : undefined;
		if (durable) await options.implementations?.()?.adopt(token, durable);
		let found = connections.lookup(token);
		// Read before the machine is, so a poll that then waits hears of a save it didn't read.
		let wakes = connections.machineWakes(found.connection.machineId);
		let machine: StoredMachine;
		try {
			machine = await auth.machines.current(found.connection.machineId);
		} catch (error) {
			if (error instanceof MachineError) {
				await disconnectMachine(found.connection.machineId, error.code);
			}
			throw error;
		}
		let caller = await machineCaller(machine);
		let refused = async (error: unknown, repositoryId?: string): Promise<never> => {
			if (error instanceof ExperimentError && error.code.startsWith("machine-")) {
				await disconnectMachine(machine.id, error.code);
			}
			// Without push access the machine's owner can no longer run its Planners there.
			if (
				repositoryId && error instanceof ExperimentError && error.code === "repository-forbidden"
			) {
				await stopPlanners(
					machine.id,
					label =>
						`${found.connection.login} can no longer push to this document's repository, so `
						+ `${label} stopped running its Planner.`,
					(_documentId, repository) => repository !== repositoryId,
				);
			}
			throw error;
		};
		let single = found.connection.anyRepository ? undefined : found.connection.checkouts[0];
		if (single) {
			let repository = await repositoryWrite(caller, single.repository)
				.catch(error => refused(error, single.repositoryId));
			if (repository.id !== single.repositoryId) fail("repository-forbidden");
		}
		if (found.grant.run) {
			await target(caller, found.connection, found.grant.run.documentId)
				.catch(error => refused(error));
		} else if (!single && !isPool(found.connection)) {
			// Its authorization is still renewed and its owner still admitted, as a repository check
			// would, without asking GitHub about any repository. A pool machine has neither.
			await caller.use(async () => {}).catch(error => refused(error));
		}
		if (!connections.get(found.connection.id)) fail("connection-unavailable");
		await auth.machines.seen(machine);
		let stale = !connections.fresh(found.connection);
		connections.touch(found.connection);
		// Work held back from a silent connection can go to it again now it is heard from.
		if (stale) options.connected?.(single?.repositoryId, found.connection.owner);
		return { ...found, caller, machine, wakes };
	}
	/**
	 * Write access to a run's document, as the machine's owner, in a repository the connection
	 * serves.
	 */
	async function target(caller: Caller, connection: Connection, documentId: string) {
		// A pool machine reads GitHub as nobody: it reaches only what the pool placed on it, for
		// people whose access was checked when they asked and is checked again at each token.
		if (isPool(connection)) return placedDocument(documentId);
		let { channel } = await documentAccess(caller, documentId, true);
		if (!serves(connection, channel.repositoryId)) fail("repository-forbidden");
		return channel;
	}
	/** A document as a pool machine reaches it: the document alone, live. */
	async function placedDocument(documentId: string) {
		let channel = await auth.storage.channels.get(documentId);
		if (!channel) fail("not-found");
		if (channel.archivedAt) fail("document-archived");
		return channel;
	}
	/**
	 * The checkout a connection's work on a document starts from: the plan source's commit when the
	 * Planner pushed the plan's files (`plan`), else the one the connection said it has of the
	 * document's repository, else the head of the repository's default branch on GitHub. GitHub is
	 * read with the machine's own authorization, as its connector clones or fetches; a plan source
	 * it can't find there refuses the work with `plan-source-unavailable`. A teammate's work there
	 * (`requester` isn't the machine's owner) never starts from the owner's own checkout, and reads
	 * GitHub as the requester may, with the App's reader for the repository.
	 */
	async function sourceFor(
		connection: Connection,
		documentId: string,
		plan?: PlanSource,
		requester = connection.owner,
	): Promise<Source> {
		let channel = await auth.storage.channels.get(documentId);
		if (!channel) fail("not-found");
		let repository = {
			id: channel.repositoryId,
			owner: channel.repositoryOwner,
			name: channel.repositoryName,
		};
		let guest = requester !== connection.owner;
		let checkout = guest ? undefined : checkoutOf(connection, repository.id);
		if (checkout && !plan) return checkout;
		if (!checkout && !connection.anyRepository && !guest) fail("repository-forbidden");
		let read: <T>(operation: (token: string) => Promise<T>) => Promise<T | undefined>;
		let found;
		if (guest) {
			let app = options.app;
			let person = await auth.storage.users.get(requester);
			if (!app || !person) fail("repository-forbidden");
			read = operation => withRepositoryReader(app, repository.owner, repository.name, operation);
			found = await launchRepository(app, repository.owner, repository.name, {
				login: person.login,
				nodeId: person.id,
			});
			if (!found?.permissions.pull) found = undefined;
		} else {
			let caller = await machineCaller(
				await machineRefusal(() => auth.machines.current(connection.machineId)),
			);
			read = caller.use;
			found = await caller.use(token =>
				auth.github.repositoryAccess(token, repository.owner, repository.name)
			);
		}
		if (!found || found.id !== repository.id) fail("repository-forbidden");
		let github = auth.github;
		if (plan) {
			let present = github.hasCommit
				&& await read(token =>
					github.hasCommit!(token, repository.owner, repository.name, plan.commit)
				);
			if (!present) {
				fail(
					"plan-source-unavailable",
					`The plan's commit ${plan.commit.slice(0, 7)} on ${plan.branch} isn't in `
						+ `${found.fullName} on GitHub.`,
				);
			}
			return {
				repositoryId: repository.id,
				repository: found.fullName,
				commit: plan.commit,
				branch: plan.branch,
			};
		}
		if (!github.branchHead) fail("no-workspace");
		let branch = found.defaultBranch;
		let commit = await read(token =>
			github.branchHead!(token, repository.owner, repository.name, branch)
		);
		if (!commit) fail("repository-forbidden");
		return {
			repositoryId: repository.id,
			repository: found.fullName,
			commit,
			branch: found.defaultBranch,
		};
	}
	/** The connection's queued, running, or publishing investigations across its repository. */
	/** A connection's work in creation order, so queued runs are dispatched first come first served. */
	async function work(connection: Connection, states: string[]) {
		return (await service.store.active()).filter(item =>
			item.connectionId === connection.id && states.includes(item.state)
		).sort((a, b) => a.createdAt - b.createdAt);
	}
	/**
	 * The experiments in `states` on any live connection of a connection's machine: one still bound
	 * to the connection its connector registered before runs on the same machine.
	 */
	async function machineWork(connection: Connection, states: string[]) {
		let live = new Set(connections.machine(connection.machineId).map(value => value.id));
		return (await service.store.active()).filter(item =>
			item.connectionId !== undefined && live.has(item.connectionId) && states.includes(item.state)
		);
	}
	route(
		"GET",
		"/api/documents/:id/experiments/:experiment/export/:dataset",
		async (request, params) => {
			await access(await auth.sessions.authenticate(request), params.id, false);
			let value = await owned(params.experiment, params.id);
			let dataset = value.result?.datasets.find(item => item.key === params.dataset);
			if (!dataset) fail("not-found");
			let csv = new URL(request.url).searchParams.get("format") === "csv";
			return new Response(csv ? datasetCsv(dataset) : JSON.stringify(dataset, null, 2), {
				headers: {
					"content-type": csv ? "text/csv; charset=utf-8" : "application/json",
					"content-disposition": `attachment; filename="${dataset.key}.${csv ? "csv" : "json"}"`,
					"cache-control": "no-store",
					"x-content-type-options": "nosniff",
				},
			});
		},
	);
	route("POST", "/api/documents/:id/experiments/:experiment/decision", async (request, params) => {
		let { session } = await access(await auth.sessions.authenticate(request), params.id, true);
		await mutationAllowed(params.id);
		let value = await owned(params.experiment, params.id);
		await parentAllowed(value, params.id);
		return json(await published(await service.decide(value.id, session.user, await body(request))));
	});
	route("POST", "/api/documents/:id/experiments/:experiment/placement", async (request, params) => {
		await access(await auth.sessions.authenticate(request), params.id, true);
		await mutationAllowed(params.id);
		let input = z.object({
			view: z.string().min(1).max(64),
			decision: z.string().uuid().optional(),
			remove: z.boolean().optional(),
		}).strict().parse(await body(request));
		let value = await owned(params.experiment, params.id);
		await parentAllowed(value, params.id);
		if (!value.result?.views.some(view => view.key === input.view)) fail("not-found");
		if (
			input.decision
			&& !value.decisions.some(decision =>
				decision.id === input.decision && decision.view === input.view
			)
		) fail("not-found");
		if (!options.place) fail("unavailable");
		await options.place(
			params.id,
			value.id,
			input.view,
			input.decision ?? "",
			input.remove ?? false,
		);
		return json(await published(value));
	});
	route("POST", "/api/documents/:id/experiments/:experiment/state", async (request, params) => {
		let { session } = await access(await auth.sessions.authenticate(request), params.id, true);
		let value = await owned(params.experiment, params.id);
		let input = z.object({ view: z.string().max(64), patch: z.unknown() }).strict().parse(
			await body(request),
		);
		return json(
			await published(await service.select(value.id, session.user.id, input.view, input.patch)),
		);
	});
	route("GET", "/connector/mcp", async () => new Response(null, { status: 405 }));
	route("DELETE", "/connector/mcp", async request => {
		compatible(
			request,
			auth.config.origin,
			recommended,
			connections.run(bearer(request)),
		);
		let { connection, grant } = await connector(bearer(request));
		if (!grant.run) connections.revoke(connection.id);
		return new Response(null, { status: 204 });
	});
	route("POST", "/connector/mcp", async request => {
		let token = bearer(request);
		compatible(request, auth.config.origin, recommended, connections.run(token));
		let { connection, grant, caller, machine, wakes } = await connector(token);
		// A run token is the coding agent's, which its guest can read: only the connector's own
		// requests say what the machine has and applies.
		if (!grant.run) {
			await reportedResources(connection, request);
			await reportedDraining(connection, request);
		}
		let implementation = options.implementations?.();
		let implementationRun = grant.run?.kind === "implementation" || grant.run?.kind === "rebuild";
		let spikeRun = !!grant.run && !implementationRun
			&& !!(await service.store.get(grant.run.id))?.spike;
		let schemas = implementationRun ? implementationSchemas(true, grant.run?.kind === "rebuild") : {
			...connectorSchemas(!!grant.run, spikeRun),
			...(!grant.run && implementation ? implementationSchemas(false) : {}),
		};
		// Only a run-scoped investigation's image upload may exceed the ordinary body limit.
		let bytes = await raw(
			request,
			grant.run && !implementationRun
				? Math.max(MAX_BODY_BYTES, MAX_IMAGE_REQUEST_BYTES)
				: MAX_BODY_BYTES,
		);
		let call = z.object({
			jsonrpc: z.literal("2.0"),
			id: z.union([z.string(), z.number()]).optional(),
			method: z.string(),
			params: z.record(z.string(), z.unknown()).optional(),
		}).parse(JSON.parse(bytes.toString("utf8")));
		if (
			bytes.length > MAX_BODY_BYTES
			&& (call.method !== "tools/call" || call.params?.name !== "upload_investigation_image")
		) fail("request-too-large");
		let respond = (result: unknown) => json({ jsonrpc: "2.0", id: call.id, result });
		if (call.method.startsWith("notifications/")) return new Response(null, { status: 202 });
		if (call.method === "initialize") {
			return respond({
				protocolVersion: "2025-11-25",
				capabilities: { tools: {} },
				serverInfo: { name: "chopin-connector", version: "0.1.0" },
			});
		}
		if (call.method === "ping") return respond({});
		if (call.method === "tools/list") {
			return respond({
				tools: Object.entries(schemas).map(([name, schema]) => ({
					name,
					description: name.replaceAll("_", " "),
					inputSchema: z.toJSONSchema(schema, { unrepresentable: "any" }),
				})),
			});
		}
		if (call.method !== "tools/call") {
			return json({
				jsonrpc: "2.0",
				id: call.id,
				error: { code: -32601, message: "Unknown method" },
			});
		}
		try {
			let name = String(call.params?.name);
			if (!Object.hasOwn(schemas, name)) fail("tool-forbidden");
			let args = schemas[name].parse(call.params?.arguments ?? {});
			if (name === "read_investigation") name = "read_experiment";
			if (name === "submit_investigation_result") name = "submit_experiment_result";
			let value: unknown;
			if (name === "disconnect_workspace") {
				// The connection ends; the paired machine stays paired.
				await disconnect(connection);
				value = { disconnected: true };
			} else if (name === "wait_for_work" && args.planners) {
				// A protocol 4 connector's Planner poll: what it should run, once that differs from what
				// it runs. Never work, which its own poll without `planners` waits for.
				let running = new Set(args.planners as string[]);
				let changed = async (): Promise<PlannerControl | undefined> => {
					// A pool machine takes what it can from the pool's line, the Planners it asks for
					// placed as it asks.
					await admitPool(connection);
					let planners = await plannerDocuments(connection);
					if (await admitPool(connection)) planners = await plannerDocuments(connection);
					let told = toldUrls.get(connection.id) ?? new Map<string, string>();
					toldUrls.set(connection.id, told);
					// A document renamed since this connection was told about it is a change too.
					let moved = planners.some(value =>
						told.has(value.id) && told.get(value.id) !== value.url
					);
					for (let value of planners) if (!told.has(value.id)) told.set(value.id, value.url);
					let asked = takeRetries(connection.machineId, new Set(planners.map(value => value.id)));
					let retry = asked.length ? { retry: asked } : {};
					if (
						!moved && planners.length === running.size
						&& planners.every(value => running.has(value.id))
					) {
						return asked.length ? { kind: "planners", planners, ...retry } : undefined;
					}
					toldUrls.set(connection.id, new Map(planners.map(value => [value.id, value.url])));
					let listed = new Set(planners.map(value => value.id));
					let reasons = stopReasons.get(connection.machineId);
					let stopped: Record<string, string> = {};
					for (let id of running) {
						let reason = reasons?.get(id);
						if (listed.has(id) || !reason) continue;
						stopped[id] = reason;
						reasons!.delete(id);
					}
					return Object.keys(stopped).length
						? { kind: "planners", planners, stopped, ...retry }
						: { kind: "planners", planners, ...retry };
				};
				// Limits saved since this connection's last answer are an answer of their own.
				let control = await changed();
				if (!control && !untold(connection, machine)) {
					await connections.wait(connection, request.signal, wakes);
					({ machine } = await connector(token));
					control = await changed();
				}
				value = { ...control ?? { waiting: true }, ...told(connection, machine) };
			} else if (name === "wait_for_work") {
				let queued = async () => {
					// A pool machine first takes from the pool's line what it can.
					await admitPool(connection);
					let poll = await implementation!.poll(connection);
					// A build in an archived document is never offered; the sweep ends it.
					for (let offered of poll.offers) {
						let channel = await auth.storage.channels.get(offered.documentId);
						if (channel && !channel.archivedAt) return offered;
					}
					// An experiment runs alone on its machine: none while a build holds a slot there or
					// another experiment runs, which would refuse its claim.
					if (poll.busy || (await machineWork(connection, ["running", "publishing"])).length) {
						return;
					}
					// A machine that drains starts nothing new. Its owner's first, then everyone else's in
					// turn, each under their cap and while the machine may still take it.
					if (connection.about?.draining) return;
					let waiting = (await work(connection, ["queued"])).map(item => ({
						id: item.id,
						user: requesterOf(item),
						documentId: item.documentId,
					}));
					for (let item of connections.fairly(connection.machineId, waiting)) {
						if (!connections.underCap(connection.machineId, item.user)) continue;
						if (await mayTake(connection, item.user, item.documentId)) {
							return { id: item.id, kind: "experiment" };
						}
					}
				};
				let offered = await queued();
				if (!offered && !untold(connection, machine)) {
					await connections.wait(connection, request.signal, wakes);
					({ machine } = await connector(token));
					offered = await queued();
				}
				value = { ...offered ?? { waiting: true }, ...told(connection, machine) };
			} else if (implementationRun || Object.hasOwn(implementationSchemas(false), name)) {
				if (!implementation) fail("tool-forbidden");
				let documentId = implementation.document(connection, grant, args);
				let channel;
				try {
					channel = documentId ? await target(caller, connection, documentId) : undefined;
				} catch (error) {
					if (
						name !== "claim_implementation_build" || !documentId
						|| !(error instanceof ExperimentError)
					) throw error;
					let id = typeof args.id === "string" ? args.id : undefined;
					// Archived since it was offered: the build never starts, and the connector moves on.
					if (error.code === "document-archived") {
						if (id) await implementation.refused(documentId, id, "archived", ARCHIVED);
						fail("invalid-state", ARCHIVED);
					}
					// Its machine's owner can no longer push there: the build ends rather than hold the
					// machine's slot, offered first, forever.
					if (error.code === "repository-forbidden" && id) {
						let gone = await auth.storage.channels.get(documentId);
						let why = chopinWords(
							gone
								? `This machine's owner can no longer push to ${gone.repositoryOwner}/${gone.repositoryName}.`
								: "This machine's owner can no longer push to this repository.",
						);
						await implementation.refused(documentId, id, "forbidden", why);
						fail("invalid-state", why);
					}
					// Gone: that work alone is refused, with the code even an older connector moves on
					// from; the sweep frees its slot.
					fail("invalid-state", error.message);
				}
				if (name === "claim_implementation_build") {
					// The claim checks the machine's slots and work after authorizing it, just before it
					// commits, and no other admission to the machine runs meanwhile.
					value = await connections.admitting(
						connection.machineId,
						() => implementation.call(connection, grant, name, args),
					);
					// The connector names the document in its terminal.
					if (channel?.title) value = { ...value as object, title: channel.title };
				} else value = await implementation.call(connection, grant, name, args);
			} else if (name === "wait_for_experiment") {
				let queued = async () => (await work(connection, ["queued"]))[0];
				value = await queued();
				if (!value) {
					await connections.wait(connection, request.signal);
					await connector(token);
					value = await queued();
				}
				value = value ? { id: (value as { id: string }).id } : { waiting: true };
			} else if (name === "claim_experiment") {
				let id = z.string().uuid().parse(args.id);
				value = await connections.admitting(connection.machineId, async () => {
					let active = await machineWork(connection, ["running", "publishing"]);
					if (active.some(item => item.id !== id) || await implementation?.busy(connection)) {
						fail("workspace-busy");
					}
					let offered = await service.store.get(id);
					if (!offered || offered.connectionId !== connection.id) fail("connection-forbidden");
					// A claim made already, its answer lost, carries on; a new one starts nothing on a machine
					// that drains, nor a teammate's on a machine that no longer takes it.
					if (offered.state === "queued") {
						if (connection.about?.draining) fail("workspace-busy");
						if (!await mayTake(connection, requesterOf(offered), offered.documentId)) {
							await service.stop(
								id,
								"interrupted",
								"This machine no longer takes your work. Choose another machine and run it again.",
							);
							fail("invalid-state");
						}
					}
					let channel;
					try {
						channel = await target(caller, connection, offered.documentId);
						await mutationAllowed(offered.documentId);
					} catch (error) {
						// One archived or building document must not stall the repository's connector.
						if (
							!(error instanceof ExperimentError)
							|| !["document-archived", "document-locked"].includes(error.code)
						) throw error;
						await service.stop(
							id,
							"interrupted",
							"The document changed before your local agent started. Propose a retry.",
						);
						fail("invalid-state");
					}
					let claimed = await service.claim(id, connection.id);
					// A claim repeated after its answer was lost was its turn already.
					if (offered.state === "queued") {
						connections.served(connection.machineId, requesterOf(claimed));
					}
					return {
						input: claimed.input,
						generation: claimed.generation,
						...(claimed.spike ? { spike: true, passage: claimed.spike.passage } : {}),
						...(channel.title ? { title: channel.title } : {}),
						// Started by someone other than the machine's owner: its connector runs it apart from
						// everything of the owner's.
						...(requesterOf(claimed) !== connection.owner ? { guest: true } : {}),
						runToken: connections.runToken(
							connection.id,
							claimed.documentId,
							id,
							claimed.generation,
						),
					};
				});
			} else {
				let id = grant.run?.id ?? z.string().uuid().parse(args.id);
				let generation = grant.run?.generation
					?? z.number().int().positive().parse(args.generation);
				let current = await service.store.get(id);
				if (
					!current || current.connectionId !== connection.id
					|| grant.run && current.documentId !== grant.run.documentId
				) fail("connection-forbidden");
				if (!grant.run) await target(caller, connection, current.documentId);
				// A spike's result is only ever its own short report, through submit_spike_result.
				if (
					current.spike
					&& ["submit_experiment_result", "submit_investigation_result"].includes(name)
				) fail("tool-forbidden");
				if (name === "complete_experiment") {
					value = await service.complete(id, connection.id, generation);
					appTokens?.ended(id);
				} else if (name === "fail_experiment") {
					// Checked inside the write, so a report retried after a lost answer lands once and a
					// report delayed past a retry is refused rather than failing the next attempt.
					// Kept only where it is exactly a reason Chopin writes; an older connector's agent's
					// words are told by their kind (`classifyIncoming`).
					value = await service.failClaim(
						id,
						connection.id,
						generation,
						classifyIncoming(z.string().max(2000).parse(args.error), { from: "connector" }),
					);
					appTokens?.ended(id);
				} else {
					service.assertClaim(current, connection.id, generation);
					if (name === "read_experiment") value = { input: current.input, capabilities };
					else if (name === "renew_experiment") {
						value = await service.renew(
							id,
							connection.id,
							generation,
							args.progress === undefined ? undefined : z.string().max(2000).parse(args.progress),
						);
					} else if (name === "upload_investigation_image") {
						let prepared = await prepareImage({ id: current.documentId, ...args });
						if (!prepared) fail("invalid-image");
						if ("refusal" in prepared) fail(prepared.refusal);
						let { bytes, mimeType } = prepared.input;
						let sha256 = createHash("sha256").update(bytes).digest("hex");
						// Parallel uploads share one set and reserve their slot before awaiting storage,
						// so neither overwrites the other's record nor slips past the cap.
						let uploaded = uploads.get(id);
						if (!uploaded) uploads.set(id, uploaded = new Set<string>());
						let reserved = !uploaded.has(sha256);
						if (reserved && uploaded.size >= MAX_INVESTIGATION_IMAGES) {
							fail(
								"image-limit",
								`An investigation may upload at most ${MAX_INVESTIGATION_IMAGES} images.`,
							);
						}
						uploaded.add(sha256);
						try {
							await auth.storage.images.put({
								channelId: current.documentId,
								sha256,
								mimeType,
								bytes,
								uploadedBy: connection.owner,
								now: new Date(),
							});
						} catch (err) {
							if (reserved) uploaded.delete(sha256);
							throw err;
						}
						value = { path: imagePath(sha256, mimeType) };
					} else if (name === "submit_spike_result") {
						if (!current.spike) fail("tool-forbidden");
						let input = spikeSubmissionSchema.parse(args);
						for (let path of input.images) {
							let sha256 = path.slice("/images/".length).split(".")[0];
							if (
								!uploads.get(id)?.has(sha256)
								|| !await auth.storage.images.get(current.documentId, sha256)
							) fail("missing-image", `Upload ${path} with upload_investigation_image first.`);
						}
						let report = canonicalReport(spikeReport(input));
						if ("issues" in report) {
							fail("invalid-report", report.issues.map(issue => issue.message).join("; "));
						}
						value = await service.candidate(id, connection.id, generation, {
							schemaVersion: 1,
							report: report.source,
							datasets: [],
							views: [],
							evidence: [],
							provenance: {
								environment: "Throwaway prototype by the editor's local coding agent.",
								checks: [],
								limitations: [],
							},
						});
					} else if (name === "submit_experiment_result") {
						let result = args.result as { report?: unknown };
						if (!result || typeof result.report !== "string") fail("invalid-result");
						let source = canonicalReport(result.report);
						if ("issues" in source) {
							fail(
								"invalid-report",
								source.issues.map(issue => issue.message).join("; ").slice(0, 4000),
							);
						}
						if (
							JSON.stringify(parse(source.source)).match(
								/"name":"(Questionnaire|Question|Decision|Research|Investigation|Experiment)"/,
							)
						) fail("protected-report");
						value = await service.candidate(id, connection.id, generation, {
							...result,
							report: source.source,
						});
					} else fail("unknown-tool");
				}
				value = {
					accepted: true,
					state: (value as { state?: string }).state,
					...(name === "read_experiment" || name === "upload_investigation_image"
						? value as object
						: {}),
				};
			}
			return respond({ content: [{ type: "text", text: JSON.stringify(value) }] });
		} catch (error) {
			return respond({
				isError: true,
				content: [{
					type: "text",
					text: error instanceof ExperimentError
						? `${error.code}: ${error.message}`
						: error instanceof z.ZodError
						? error.message.slice(0, 4000)
						: "invalid-request",
				}],
			});
		}
	});
	async function sweep() {
		connections.sweep();
		// A run that ended without a word here, as one its machine never came back for, has its
		// GitHub tokens revoked too, whatever the rest of the sweep meets.
		await appTokens?.check();
		announceStalled();
		await finishShared().catch(error =>
			console.error("chopin: could not stop a machine's finished teammate Planners -", error)
		);
		await plannersIdle().catch(error =>
			console.error("chopin: could not stop an unused document's Planner -", error)
		);
		// Automatic work (rebuilds, prototypes) resumes once the stored choices can be read.
		await readChoices().catch(() => {});
		keys.sweep();
		await service.recover();
		await readPoolPaired();
		await options.implementations?.()?.sweep();
		let active = await service.store.active();
		for (let id of uploads.keys()) {
			if (!active.some(value => value.id === id)) uploads.delete(id);
		}
		for (let value of active) {
			let started = value.spike?.startedAt;
			if (
				started !== undefined && ["running", "publishing"].includes(value.state)
				&& Date.now() - started > SPIKE_DEADLINE_MS
			) {
				await service.stop(
					value.id,
					"interrupted",
					"The prototype ran past its 20-minute limit, so Chopin stopped it.",
				);
				continue;
			}
			// One waiting in the pool's line (`POOL_CHOICE`) has no connection until a machine admits it,
			// and keeps its place there, as after a restart, which forgot the line.
			if (value.state === "queued" && value.connectionId === POOL_CHOICE) {
				let channel = await auth.storage.channels.get(value.documentId);
				if (channel) {
					poolQueue.enqueue({
						id: value.id,
						kind: "run",
						userId: requesterOf(value),
						documentId: value.documentId,
						repositoryId: channel.repositoryId,
						at: value.createdAt,
						needs: needsOnPool(channel.needs),
						alone: true,
					});
				}
				continue;
			}
			if (
				value.connectionId && value.connectionId !== POOL_CHOICE
				&& !connections.get(value.connectionId)
			) {
				await service.stop(
					value.id,
					"interrupted",
					"Workspace connection expired. Propose a new attempt to retry.",
				);
			}
		}
	}
	/** A document's Planner attached, detached or was released: its chosen machines are asked again. */
	function plannerChanged(channelId: string) {
		// It attached, so whatever kept it from starting is over.
		if (options.attachments?.()?.attached(channelId)) forgetStartFailure(channelId);
		void auth.storage.channels.get(channelId).then(
			channel => channel && connections.wake(channel.repositoryId),
			() => {},
		);
	}
	/**
	 * Documents were deleted for good: each machine running one's Planner stops it and is told who
	 * deleted it, and once that Planner has exited its connector asks `planner/kept`, which says to
	 * forget the document's disk.
	 */
	async function documentsDeleted(deleted: ChannelRecord[], login: string) {
		for (let channel of deleted) {
			inUse.delete(channel.id);
			defaults.delete(channel.id);
			for (let asked of retryAsked.values()) asked.delete(channel.id);
			for (let [machineId, told] of dispatched) {
				if (!told.has(channel.id)) continue;
				await stopPlanners(
					machineId,
					label => `${login} deleted this document, so ${label} stopped running its Planner.`,
					id => id !== channel.id,
				);
			}
			forgetStartFailure(channel.id);
			connections.wake(channel.repositoryId);
		}
	}
	return {
		service,
		connections,
		access,
		mutationAllowed,
		/** A build of a document ended: the GitHub tokens of each of its runs that is over are revoked. */
		buildEnded: (documentId: string) => void appTokens?.check(documentId),
		route,
		body,
		json,
		sweep,
		refuseOffline,
		takers,
		mayTake,
		machineChoices: readChoices,
		plannerChanged,
		plannerUsed,
		plannerStarting,
		needsChanged,
		documentsDeleted: (deleted: ChannelRecord[], login: string) =>
			void documentsDeleted(deleted, login).catch(err =>
				console.error("chopin: could not stop a deleted document's Planner on its machine -", err)
			),
		/** Whether this server runs Planners on people's machines: HARNESS=remote, machines' own GitHub. */
		plannerMachines: !!options.planners && auth.machines.durable,
		sourceFor,
		endLaunchCopy,
		/**
		 * One GitHub read of `owner/name` for a launch on a machine: with the machine's own grant for
		 * its owner's, with the App's reader for a teammate's, never the owner's grant. Undefined where
		 * it can't be read so.
		 */
		launchRead: async <T>(
			machineId: string,
			requester: string,
			owner: string,
			name: string,
			operation: (token: string) => Promise<T>,
		): Promise<T | undefined> => {
			let machine = await auth.storage.machines.get(machineId);
			if (!machine) return undefined;
			if (machineUser(machine) === requester) return auth.machines.use(machine, operation);
			return options.app && withRepositoryReader(options.app, owner, name, operation);
		},
		/** The caller a launch's MCP token names at `/mcp`, while the launch lasts. */
		mcpCaller,
		/**
		 * A person Chopin no longer vouches for, as GitHub refused their authorization or they are no
		 * longer admitted: the App tokens minted on their word are revoked at once, and their launches'
		 * next MCP call or token asks again.
		 */
		userEnded,
		/** The GitHub identity of a person a launch token was last issued for, to credit them. */
		identity: (userId: string) => identities.get(userId),
		/**
		 * Whether a run on a machine still runs: a build, investigation or prototype Chopin still has
		 * on its document. Its AI launch ends with it.
		 */
		runLive: async (runId: string, documentId: string | undefined) =>
			(await launchRun(runId, documentId)) !== undefined,
		/** The pool's line, as builds wait in it and run on pool machines (`tasks`). */
		pool: {
			/** A build asked for on the pool waits in its line: its place there. */
			async asked(build: BuildRequest, documentId: string) {
				let { position } = poolQueue.enqueue(await buildItem(build, documentId));
				connections.wakePool();
				return position;
			},
			/** A build the sweep finds waiting in the pool's line keeps its place, or takes it back. */
			async waiting(build: BuildRequest, documentId: string) {
				poolQueue.enqueue(await buildItem(build, documentId));
			},
			/** A build the sweep finds on a pool machine counts there, as after a restart. */
			async running(build: BuildRequest, documentId: string) {
				if (build.machineId) poolQueue.adopt(await buildItem(build, documentId), build.machineId);
			},
			/**
			 * A build a pool machine was given but can no longer take (it drains, or lacks what its
			 * document now needs) goes back in the pool's line at its place, needing what its document
			 * needs now; or, when no pool machine has that, it ends saying so. Called under its
			 * document's lock, so the pool's is never waited on here.
			 */
			async handBack(build: BuildRequest, documentId: string) {
				let item = await buildItem(build, documentId);
				let machines = await auth.storage.machines.pool();
				if (!machines.some(machine => !lacking(machine.capabilities, item.needs).length)) {
					poolQueue.release(build.id);
					return NO_CAPABLE;
				}
				poolQueue.requeue(build.id);
				poolQueue.enqueue(item);
				poolQueue.renew(documentId, item.needs);
				connections.wakePool();
				return undefined;
			},
			async endCopy(build: BuildRequest, documentId: string) {
				if (!build.machineId) return false;
				try {
					await endLaunchCopy(build.machineId, { kind: "run", id: build.id, documentId });
					return true;
				} catch (error) {
					console.error(
						"chopin: could not end the copy of a build its machine had no room for -",
						error,
					);
					return false;
				}
			},
			requeue(buildId: string) {
				poolQueue.requeue(buildId);
				connections.wakePool();
			},
			/** Where a waiting pool launch stands in the pool's line, from 1. */
			position: (id: string) => poolQueue.position(id),
		},
	};
}
