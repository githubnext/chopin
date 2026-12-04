import { z } from "zod";
import { capabilities, ExperimentError, limits, sourceSchema } from "@chopin/experiment";
import { publicInvestigation } from "@chopin/experiment/records";
import type { Investigation, InvestigationProvenance } from "@chopin/experiment/records";
import type { HostedAuth } from "../auth/routes";
import { AdmissionDenied } from "../auth/admission";
import { ownOrigin } from "../auth/config";
import { MachineCutoffError, MachineError, sameToken } from "../auth/machines";
import type { GitHubTokenGrant, Repository } from "../github/client";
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
import type { PlannerTurnId, TurnStart } from "../harness/remote/link";
import { attachedLink } from "../harness/remote/registry";
import {
	PLANNER_CREDENTIAL_KEPT_MS,
	PLANNER_CREDENTIAL_MS,
	signedOut,
} from "../harness/remote/machine-planners";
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
	refusesGuests,
	serves,
	takesGuests,
} from "./connections";
import type { Caps } from "./fair-share";
import type { JWTVerifyGetKey } from "jose";
import { launchRepository, withRepositoryReader } from "./launch-reader";
import {
	AttestationRefused,
	attestedMachine,
	tenantKeys as remoteTenantKeys,
	virtualMachine,
} from "./pool-attestation";
import { checkedNeeds, lacking, poolNeeds, withOs } from "./needs";
import { isRunnerCores } from "@chopin/protocol/pool-size";
import { madeAt, poolLabels, poolLimits, sizeLabel } from "./pool-labels";
import type { RunnerOs } from "@chopin/protocol/pool-size";
import { runnerKey } from "./runner-key";
import { machineMayOf } from "./machine-may";
import type { CredentialPurpose } from "./machine-may";
import { runnerPhase, runnerPosition } from "./runner-phase";
import {
	admits,
	closingAt,
	holds,
	launched,
	mayRevoke,
	owed,
	owes,
	restore,
	runnerDocument,
	runnerLease,
	runnerOfKey,
	spare,
	spareRunner,
	spent,
	step,
} from "./runner-machine";
import type {
	PendingEffect,
	RunnerEffect,
	RunnerEvent,
	RunnerFacts,
	RunnerLease,
	RunnerState,
} from "./runner-machine";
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
	tenantKeys?: JWTVerifyGetKey;
	/** The GitHub App acting as itself, when the server has its key: it mints machines' tokens. */
	app?: GitHubApp;
	/** Who holds each document's Planner under HARNESS=remote, which a chosen machine's backend joins. */
	attachments?: () => PlannerAttachments | undefined;
	/** Whether someone has a document open in Chopin now, or one of its children. */
	documentOpen?: (documentId: string) => boolean;
	/** Says something in a document's Chat about its Planner, such as what a lost machine took with it. */
	plannerNotice?: (documentId: string, text: string) => void;
	/** Who may start a document's Planner changed, so what Chat says about it may have. */
	plannerStatus?: (documentId: string) => void;
	/** What a document's runner runs or how far it has come changed (`runnerStatus`). */
	runnerChanged?: (documentId: string) => void;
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
	return `No machine has ${named(missing)}${extra.length ? ` for ${named(extra)}` : ""}. `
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

/**
 * The key of a held access check: who was asked, a machine, `viewer:` and a person, or the App for
 * a person (`appReader`), and what.
 */
function reachKey(who: string, repositoryId: string) {
	return `${who}\n${repositoryId}`;
}

/** Who a held check of what the App reads for a person was asked as. */
function appReader(userId: string) {
	return `app:${userId}`;
}

/** The repository as GitHub names it when `access` lets its account push to it, else none. */
function pushing(access: Repository | undefined, repository: ReachRepository) {
	return access && access.id === repository.id && access.permissions.pull
			&& (access.permissions.push || access.permissions.admin)
		? { id: access.id, owner: access.owner, name: access.name }
		: undefined;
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
 * A document has its Planner run on a machine the line places it on while someone uses it: it is
 * open in Chopin, its Planner waits on a question, or either was so within this long.
 */
export const PLANNER_IDLE_MS = 30 * 60_000;
/**
 * How long a Planner the pool placed must have been idle (no turn running, no question it waits
 * on) before it gives its room to work waiting for a pool machine.
 */
export const POOL_PLANNER_YIELD_MS = 5 * 60_000;
/**
 * How long a Planner whose client can't say whether its turns are saved (no `portable-idle`) must
 * have been idle before it gives its room to work no machine can take, dropping what it hadn't
 * saved on the machine.
 */
export const NONPORTABLE_YIELD_MS = 4 * 60 * 60_000;
export { POOL_RUNNER_MAX_LIFE_MS, POOL_RUNNER_RELEASE_MS } from "./runner-machine";
/** How often the log names documents that have waited this long for a runner. */
export const POOL_UNPLACEABLE_LOG_MS = 10 * 60_000;
/**
 * How long after a start a pool machine that held a Planner has to connect again to keep it,
 * before its copy there is ended and the Planner may start on another.
 */
export const POOL_RECOVERY_MS = 2 * 60_000;
/**
 * How long a check that a machine's owner can push to a document's repository holds: a pass for
 * this long, a refusal for a minute, before the line asks GitHub again.
 */
export const SHARED_REACH_MS = 10 * 60_000;
const SHARED_RETRY_MS = 60_000;
/**
 * How long Chopin relies on having vouched for whom a launch acts as before its MCP calls and
 * tokens ask again, as a sign-in's admission is relied on.
 */
const VOUCHED_MS = 30_000;
/**
 * The connector protocols this server speaks; a connector outside them must update first.
 * Protocol 2 pairs a machine once and connects checkouts with its stored token. Protocol 4 polls
 * `wait_for_work` with the Planners it runs, and is answered with the ones the line placed on it.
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
/**
 * How many start deadlines in a row (`POOL_RUNNER_START_DEADLINE_MS`) a document's Planner may miss
 * on fresh runners before it takes no new one until someone asks for it again.
 */
export const POOL_START_MISSES = 2;
/** How often the server sweeps its machines' work: what the line placed, ended or left. */
export const SWEEP_MS = 15_000;
/** The longest reason shown, in characters. */
const START_REASON_CHARS = 300;

/** What a machine's connector last said about its Planner backend failing to start. */
/**
 * Whether a runner's Planner is saved as storage has it, for a restart to read it back: its own last
 * turn's saved state, but while a background job's files aren't known saved, not saved (not known,
 * unless its own turn is known not saved).
 */
function plannerSavedOf(machine: { plannerSaved?: boolean; plannerJobs?: Record<string, string> }) {
	if (machine.plannerSaved === undefined) return {};
	if (machine.plannerJobs && Object.keys(machine.plannerJobs).length && machine.plannerSaved) {
		return {};
	}
	return { plannerSaved: machine.plannerSaved };
}
/**
 * What storage has of a pool runner's Planner: the number of the turn begun (or Planner placed)
 * there last, that turn's id (none for one placed), whether its client said it is saved (none: not
 * known), and the background jobs whose files aren't known saved.
 */
type PlannerTurnRecord = {
	n: number;
	turn?: PlannerTurnId;
	/** What its client said of the Planner's own last turn; the Planner is saved only with no `jobs`. */
	saved?: boolean;
	/**
	 * Its background jobs whose files aren't known saved, by session, each with its turn begun last:
	 * from that turn's start until the job's own word on it says they are saved. Until then the
	 * Planner isn't saved, whatever its own turns say.
	 */
	jobs: Record<string, string>;
};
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

/** What a runner's step answered a request, if the step was taken. */
function answerOf(effects: RunnerEffect[] | false) {
	return effects ? effects.find(effect => effect.type === "answer") : undefined;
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
	/**
	 * Each pool machine as a runner (`runner-machine.ts`), by machine: what it is, what of its
	 * document holds it, and what it owes. None until storage's are read (`readPoolRunners`), once,
	 * before anything is admitted: `runners()` throws if asked before, so nothing reads or changes a
	 * runner before then. From then on a runner changes only through `runnerEvent`, under the line's
	 * lock (this process alone writes leases and spends). A pool machine paired since is a spare until
	 * leased.
	 */
	let runnerStates: Map<string, RunnerState> | undefined;
	let poolRunnersRead: Promise<void> | undefined;
	function readPoolRunners() {
		poolRunnersRead ??= (async () => {
			let [machines, sizes, scaled] = await Promise.all([
				auth.storage.machines.pool(),
				auth.storage.pool.sizes(),
				auth.storage.pool.scaled(),
			]);
			poolCores = { linux: sizes.linux.cores, windows: sizes.windows.cores };
			// Whether this deployment has a pool is known before anything is admitted or asked for.
			poolPaired ||= machines.length > 0 || scaled;
			let read = new Map<string, RunnerState>();
			for (let machine of machines) {
				if (machine.plannerTurn !== undefined) {
					plannerTurns.set(machine.id, {
						n: machine.plannerTurn,
						// Storage keeps only what a Planner session's turn wrote there.
						...(machine.plannerTurnId === undefined
							? {}
							: { turn: machine.plannerTurnId as PlannerTurnId }),
						...(machine.plannerSaved === undefined ? {} : { saved: machine.plannerSaved }),
						jobs: machine.plannerJobs ?? {},
					});
				}
				read.set(
					machine.id,
					restore({
						...(machine.lease
							? {
								lease: {
									key: machine.lease.key,
									document: machine.lease.document,
									userId: machine.lease.userId,
									at: machine.lease.at.getTime(),
								},
							}
							: {}),
						spent: !!machine.spentAt,
						draining: !!machine.drainingAt,
						connected: connections.machine(machine.id).length > 0,
						...plannerSavedOf(machine),
					}, auth.clock().getTime()),
				);
			}
			runnerStates = read;
		})().catch(error => {
			poolRunnersRead = undefined;
			throw error;
		});
		return poolRunnersRead;
	}
	/** The pool's runners, once storage's are read; throws before, as nothing may be decided then. */
	function runners(): Map<string, RunnerState> {
		if (!runnerStates) {
			throw new Error("a pool runner was asked for before storage's runners were read");
		}
		return runnerStates;
	}
	/** A pool machine as a runner now: a spare, connected or not, until storage or an event says. */
	function runnerOf(machineId: string): RunnerState {
		return runners().get(machineId) ?? spareRunner(connections.machine(machineId).length > 0);
	}
	/** Whether a pool machine is spent, as its runner says. */
	function spentMachine(machineId: string) {
		return spent(runnerOf(machineId));
	}
	/**
	 * Feed a pool machine's runner an event: what it becomes is committed and what it asks is carried
	 * out at once (`applyRunner`), then what it owes, in order (`carryOut`). A tick, a turn asked, a
	 * request of the scaler's or an operator's, or its machine gone is decided on what is so now: the
	 * runner observes its facts first (`runnerFacts`). Returns what the step asked (its answer among
	 * them), or false where a storage write it needed first failed, and nothing changes. Under the
	 * line's lock, as admission.
	 */
	async function runnerEvent(
		machineId: string,
		event: RunnerEvent,
	): Promise<RunnerEffect[] | false> {
		if (OBSERVING.has(event.type)) {
			await applyRunner(machineId, { type: "observed", facts: await runnerFacts(machineId) });
		}
		let effects = await applyRunner(machineId, event);
		if (!effects) return false;
		await carryOut(machineId);
		return effects;
	}
	/** The events a runner decides only on fresh facts. */
	const OBSERVING = new Set<RunnerEvent["type"]>([
		"lease",
		"tick",
		"turn-asked",
		"turn-begin",
		"saved",
		"drain-requested",
		"undrain-requested",
		"retire-requested",
		"gone",
	]);
	/**
	 * What is so now of a pool machine and its document's work, as the line, its link, its connection
	 * and storage say: what its runner is told before it decides (`observed`).
	 */
	async function runnerFacts(machineId: string): Promise<RunnerFacts> {
		let documentId = runnerDocument(runnerOf(machineId));
		let connected = connections.machine(machineId).length > 0;
		let drained = connections.drained(machineId)
			|| connections.machine(machineId).some(value => value.about?.draining);
		let revoked = !!(await auth.storage.machines.get(machineId))?.revokedAt;
		if (documentId === undefined) {
			return {
				connected,
				placed: false,
				stopping: false,
				here: false,
				attached: false,
				turnRunning: false,
				turnStarting: false,
				waiting: false,
				ranTurn: false,
				portable: false,
				runs: 0,
				runStarted: false,
				queued: false,
				revoked,
				drained,
				covered: true,
			};
		}
		let attachments = options.attachments?.();
		let id = plannerItem(documentId);
		let holder = attachments?.holding(documentId);
		let here = holder?.machineId === machineId;
		let held = await poolHeld(machineId);
		let left = copiesLeftOn(machineId).filter(item => item.kind === "run").length;
		return {
			connected,
			placed: poolQueue.machineOf(id) === machineId || !!dispatched.get(machineId)?.has(documentId)
				|| here,
			stopping: runnerStops.has(id),
			here,
			attached: here && !!holder?.attached,
			turnRunning: here && !!attachments?.busy(documentId),
			turnStarting: here && !!attachments?.starting(documentId),
			waiting: here && !!attachments?.waiting(documentId),
			ranTurn: !!attachments?.ranTurn(documentId),
			portable: !!attachments?.portable(documentId),
			runs: Math.max(0, held.runs - left),
			runStarted: await runStarted(machineId),
			queued: poolQueue.waiting().some(item => item.documentId === documentId),
			revoked,
			drained,
			covered: await runnerCovers(machineId, documentId),
		};
	}
	/**
	 * Commit what a runner becomes on an event, and carry out what it asks at once: its lease written
	 * first, before anything is offered (false where it can't be, and nothing changes); the launches
	 * lost with it kept until their copy there ends (`lostWith`); what its document's people are told.
	 * What it owes stays in its state, carried out by `carryOut`.
	 */
	async function applyRunner(
		machineId: string,
		event: RunnerEvent,
	): Promise<RunnerEffect[] | false> {
		let from = runnerOf(machineId);
		let now = auth.clock();
		let { state, effects } = step(from, event, now.getTime());
		// What storage must hold first: the step is committed only once it does.
		for (let effect of effects) {
			if (effect.type === "persist-lease") {
				let lease = effect.lease;
				let ok = !!lease && await auth.storage.machines.lease(options.lease(), machineId, {
					key: lease.key,
					document: lease.document,
					userId: lease.userId,
				}, now).catch(error => {
					console.error("chopin: could not lease a pool machine -", error);
					return false;
				});
				if (!ok) return false;
			}
			if (effect.type === "persist-drain") {
				// Under the machine's admission, so nothing is admitted to it meanwhile.
				let ok = await connections.admitting(machineId, async () => {
					let marked = effect.draining
						? await auth.storage.machines.drain(machineId, now)
						: await auth.storage.machines.drain(machineId);
					if (marked) connections.drain(machineId, effect.draining);
					return marked;
				});
				if (!ok) return false;
			}
		}
		runners().set(machineId, state);
		for (let effect of effects) {
			switch (effect.type) {
				case "requeue-or-report": {
					let lost = poolQueue.machineLost(machineId);
					for (let [id, value] of poolUnclaimed) {
						if (value.machineId !== machineId) continue;
						poolUnclaimed.delete(id);
						lost.push(value.item);
					}
					for (let item of lost) yielding.delete(item.id);
					lostWith.set(machineId, [...lostWith.get(machineId) ?? [], ...lost]);
					break;
				}
				case "notice":
					if (!effect.document) break;
					if (effect.notice === "start-deadline") runnerStartMissed(effect.document);
					else {
						options.plannerNotice?.(
							effect.document,
							effect.notice === "unconfirmed-dropped"
								? RUNNER_UNCONFIRMED_DROPPED
								: effect.why === "idle"
								? RUNNER_DROPPED
								: RUNNER_CLOSED_DROPPED,
						);
					}
					break;
				case "planner-started":
					// It started: its misses so far are forgiven.
					if (effect.document) startsMissed.delete(effect.document);
					break;
				case "released":
					if (effect.document) runnerReleased.add(effect.document);
					break;
				case "announce":
					if (effect.document) options.runnerChanged?.(effect.document);
					break;
				case "persist-placed":
					// A Planner just placed has nothing unsaved, of its own or its jobs'. Best effort: where
					// storage can't say so, a restart takes it as not known.
					await plannerRecord(
						machineId,
						from => ({ n: (from?.n ?? 0) + 1, saved: true, jobs: {} }),
					).catch(error =>
						console.error("chopin: could not record a pool runner's Planner placed -", error)
					);
					break;
				case "adopt-reported":
					await adoptPlanner(machineId, effect.lease);
					break;
			}
		}
		return effects;
	}
	/**
	 * The launches lost with a runner that went, by machine, until their copy there ends
	 * (`carryOut`): each then goes back in line, or is reported, as it may still run there unheard.
	 */
	let lostWith = new Map<string, PoolItem[]>();
	/** The runners whose owed effects are being carried out now. */
	let carrying = new Set<string>();
	/**
	 * Carry out what a runner owes (`RunnerState.pending`), in order, telling it of each (`effect-done`),
	 * and stop at the first that can't be done now: it stays owed, and the next settle carries it out
	 * again. The copies of the launches lost with it end first, each a copy it owes the end of.
	 */
	async function carryOut(machineId: string) {
		if (carrying.has(machineId)) return;
		carrying.add(machineId);
		try {
			for (let item of lostWith.get(machineId) ?? []) {
				if (!await endLost(machineId, item)) return;
			}
			for (let effect = owed(runnerOf(machineId)); effect; effect = owed(runnerOf(machineId))) {
				let ok = await perform(machineId, effect);
				await applyRunner(machineId, { type: "effect-done", effect: effect.type, ok });
				if (!ok) return;
			}
		} finally {
			carrying.delete(machineId);
		}
	}
	/**
	 * End the copy of a launch lost with a runner, then put it back in line or report it, and tell
	 * the runner the copy it owes the end of has ended; false, kept for later, while storage can't.
	 */
	async function endLost(machineId: string, item: PoolItem): Promise<boolean> {
		try {
			await endLaunchCopy(machineId, item);
			// Back in line, or reported, before it leaves what the runner owes: a failure here is tried
			// again, with the copy's end, which is idempotent.
			await poolItemLost(machineId, item);
		} catch (error) {
			console.error(
				"chopin: could not end a launch's copy on the runner it was lost with -",
				error,
			);
			return false;
		}
		let left = (lostWith.get(machineId) ?? []).filter(value => value.id !== item.id);
		if (left.length) lostWith.set(machineId, left);
		else lostWith.delete(machineId);
		if (item.kind === "planner") plannerStopped(machineId, item.documentId);
		let effect = item.kind === "planner" ? "end-planner-copy" as const : "end-run-copy" as const;
		if (owes(runnerOf(machineId), effect)) {
			await applyRunner(machineId, { type: "effect-done", effect, ok: true });
		}
		return true;
	}
	/** Carry out one effect a runner owes: true once it is done, false while it can't be. */
	async function perform(machineId: string, effect: PendingEffect): Promise<boolean> {
		let state = runnerOf(machineId);
		let documentId = runnerDocument(state);
		switch (effect.type) {
			case "end-planner-copy":
				return documentId === undefined || await endRunnerPlanner(machineId, documentId);
			case "end-run-copy":
				// None of the launches lost with it is left to stand for it (`endLost`): nothing to end.
				return true;
			case "revoke-credentials":
				// Not while a copy the line took from the machine isn't ended, nor a build of its document
				// is there still (`mayRevoke`).
				if (!mayRevoke(state, copiesOn(machineId), (await poolHeld(machineId)).runs)) return false;
				return await revokeRunner(machineId, documentId);
			case "persist-spend":
				try {
					await auth.storage.machines.spend(machineId, auth.clock());
				} catch (error) {
					console.error("chopin: could not spend a pool machine -", error);
					return false;
				}
				connections.wakePool();
				return true;
		}
	}
	/**
	 * Revoke outright what a runner being spent could still hand anyone: everything handed out under
	 * the machine (`Machines.spent`: its AI launches, its launches' database logins, its Planner
	 * credentials and the logins its links attach through, its App tokens), and, for a runner of a
	 * document, its Planner credential, attached link and hold by name, saying why. A spare's spend
	 * revokes what was handed out under the machine too, though the gate gave it nothing. Each ends
	 * idempotently; false where one can't now.
	 */
	async function revokeRunner(machineId: string, documentId: string | undefined) {
		if (documentId !== undefined) appTokens?.plannerEnded(machineId, documentId);
		let ended = await Promise.allSettled([
			auth.machines.spent(machineId),
			...documentId === undefined ? [] : [
				options.planners?.withdraw(machineId, documentId),
				options.repositoryStores?.withdrawn(machineId, documentId),
				options.attachments?.()?.endMachine(
					documentId,
					machineId,
					"This document's pool machine was replaced.",
				),
			],
		]);
		let refused = ended.find(result => result.status === "rejected");
		if (refused) {
			console.error("chopin: could not revoke a spent runner's credentials -", refused.reason);
			return false;
		}
		return true;
	}
	/**
	 * End a runner's Planner's copy there: its link closes, its credentials, App tokens, repository
	 * login and hold end, its place in the line goes, and its connector hears it left, so it removes
	 * what it kept. False where it can't be now: its runner still owes it, and it is ended again.
	 */
	async function endRunnerPlanner(machineId: string, documentId: string): Promise<boolean> {
		let id = plannerItem(documentId);
		runnerStops.set(id, machineId);
		try {
			await endLaunchCopy(machineId, { kind: "planner", id, documentId });
		} catch (error) {
			console.error("chopin: could not end a runner's Planner -", error);
			return false;
		}
		poolQueue.release(id);
		plannerStopped(machineId, documentId);
		return true;
	}
	/**
	 * A runner's Planner's copy there ended: it holds nothing of the machine's any more, the machine
	 * hears it left, and its document's people hear who runs it now.
	 */
	function plannerStopped(machineId: string, documentId: string) {
		let id = plannerItem(documentId);
		poolIdle.delete(id);
		yielding.delete(id);
		runnerStops.delete(id);
		if (defaults.get(documentId) === machineId) defaults.delete(documentId);
		let told = yieldedOn.get(machineId) ?? new Set<string>();
		told.add(documentId);
		yieldedOn.set(machineId, told);
		connections.wakeMachine(machineId);
		options.plannerStatus?.(documentId);
	}
	/** The size new pool VMs of each OS are made at, in cores (`pool_size`): what a spare must be. */
	let poolCores: Record<RunnerOs, number> = { linux: 8, windows: 8 };
	/** The OS a pool launch of a document with `needs` runs: Windows where they ask, else Linux. */
	function osOf(needs: readonly string[] | undefined): RunnerOs {
		return needsOnPool(needs).includes("os:windows") ? "windows" : "linux";
	}
	/**
	 * Documents whose runner was released, idle: their Planner waits for no machine until a turn asks
	 * for it (`plannerUsed`), then takes a fresh runner.
	 */
	let runnerReleased = new Set<string>();
	/**
	 * How many runners in a row each document's Planner didn't start on by its deadline; reset once
	 * it attaches to one, or someone asks for it again.
	 */
	let startsMissed = new Map<string, number>();
	/**
	 * A document's Planner didn't start on its runner by its deadline, which closes: its people are
	 * told it moved to a new machine; after `POOL_START_MISSES` in a row, it takes no new machine
	 * until someone asks for it again, and its status says why, as a crash loop backs off.
	 */
	function runnerStartMissed(documentId: string) {
		let missed = (startsMissed.get(documentId) ?? 0) + 1;
		startsMissed.set(documentId, missed);
		if (missed < POOL_START_MISSES) {
			options.plannerNotice?.(documentId, RUNNER_START_MOVED);
			return;
		}
		startStalledAt.set(documentId, auth.clock().getTime());
		options.plannerNotice?.(documentId, RUNNER_START_STALLED);
		options.plannerStatus?.(documentId);
	}
	/** Documents whose Planner missed its start deadline too often in a row, since when (`runnerStartMissed`). */
	let startStalledAt = new Map<string, number>();
	/**
	 * The Planners a runner is stopping there (`endRunnerPlanner`), by line item, with the runner:
	 * its machine isn't asked to run one again while its copy there ends.
	 */
	let runnerStops = new Map<string, string>();
	/**
	 * The launches the pool took from a machine whose copy there isn't ended yet: those the line
	 * holds (`poolCopies`), the Planners it ran before a start that it hasn't connected to keep
	 * (`poolUnclaimed`), and those lost with it as a runner (`lostWith`).
	 */
	function copiesLeftOn(machineId: string): PoolItem[] {
		return [
			...[...poolCopies.values(), ...poolUnclaimed.values()]
				.filter(value => value.machineId === machineId).map(value => value.item),
			...lostWith.get(machineId) ?? [],
		];
	}
	/** Whether a launch the pool took from a machine has a copy there that isn't ended yet. */
	function copiesOn(machineId: string) {
		return copiesLeftOn(machineId).length > 0;
	}
	/** Whether a machine is one of the pool's, as storage or its connection says. */
	function isPoolMachine(machineId: string) {
		return runners().has(machineId) || connections.machine(machineId).some(isPool);
	}
	/**
	 * The live runner of a runner key, by machine, if it has one: open, closing, or gone with a copy
	 * taken from it not ended yet.
	 */
	function liveRunner(key: string): string | undefined {
		for (let [machineId, state] of runners()) {
			if (runnerOfKey(state, key)) return machineId;
		}
		return undefined;
	}
	/**
	 * Whether a runner takes nothing new of its document now: it closes, its machine is gone, or its
	 * life is up, whether or not a settle has told it yet (`closingAt`). An OS switch it hears from
	 * the settle that saving the document's needs waits for (`needsChanged`).
	 */
	function closing(machineId: string) {
		let state = runners().get(machineId);
		return !!state && closingAt(state, auth.clock().getTime(), true);
	}
	/**
	 * Whether a document's Planner lives on a person's own machine: placed, attached or held there.
	 * Until people's own machines go, such a document takes no runner, so it never runs both on a
	 * machine of someone's and on the pool.
	 */
	function plannerOnPersonal(documentId: string) {
		let personal = (machineId: string | undefined) => !!machineId && !isPoolMachine(machineId);
		let id = plannerItem(documentId);
		return personal(options.attachments?.()?.holding(documentId)?.machineId)
			|| personal(defaults.get(documentId))
			|| personal(poolQueue.machineOf(id))
			// One a person's machine ran before a start, until it keeps it or its copy there ends.
			|| personal(poolUnclaimed.get(id)?.machineId)
			|| personal(poolCopies.get(id)?.machineId);
	}
	/**
	 * Whether a pool machine may take `item` as a runner: never once spent; as a document's runner,
	 * only its own key's items, and nothing new once it closes or is gone; as a spare, not draining,
	 * an item whose key has no live runner (its last one is spent, every copy taken from it ended),
	 * whose document's Planner lives on no person's machine, if the spare was made at the pool's
	 * size for the item's OS.
	 */
	function runnerTakes(machineId: string, connection: Connection, item: PoolItem) {
		let state = runnerOf(machineId);
		let key = runnerKey(item.documentId, item.userId);
		if (!spare(state)) return admits(state) && runnerOfKey(state, key);
		return !liveRunner(key) && !plannerOnPersonal(item.documentId)
			&& madeAt(connection.about?.capabilities, osOf(item.needs), poolCores[osOf(item.needs)]);
	}
	/**
	 * A pool machine takes `item`: leased as the runner of its key first where it is a spare, in
	 * storage, before anything is offered it; false where it can't be, and nothing is offered.
	 */
	async function leaseRunner(machineId: string, item: PoolItem) {
		let key = runnerKey(item.documentId, item.userId);
		if (!spare(runnerOf(machineId))) {
			if (!admits(runnerOf(machineId)) || !runnerOfKey(runnerOf(machineId), key)) return false;
			return await runnerEvent(machineId, { type: "admit", kind: item.kind }) !== false;
		}
		let leased = await runnerEvent(machineId, {
			type: "lease",
			key,
			document: item.documentId,
			userId: item.userId,
			kind: item.kind,
		});
		return leased !== false && runnerOfKey(runnerOf(machineId), key);
	}
	/**
	 * Every Planner, build and investigation people ask for, in one line every machine takes from
	 * (`PoolQueue`): per-person round-robin, each person's oldest first, whoever owns the machine.
	 */
	let poolQueue = new PoolQueue({
		room: (machineId, item, admitted) => poolRoom(machineId, item, admitted),
		live: machineId => connections.machine(machineId).some(value => !value.about?.draining),
		takes: (machineId, item) => lineTakes(machineId, item),
	}, userId => poolCaps.get(userId) ?? connections.caps);
	/**
	 * Whether a machine may take an item from the line: its connection serves the repository, has
	 * every capability the item's document needs (a pool machine adding its default OS), and runs
	 * Planners where the item is one; and the item is its owner's own, or the machine runs a guest
	 * launch apart from its owner's (the guests header, P3, which no Windows connector sends, P2)
	 * and is a pool machine or one whose owner can push to the repository, as GitHub last said (P1,
	 * asked before admission: `knowReach`). A build or investigation goes to someone else's machine
	 * only where the App reads the repository for its requester, as it starts from what the App read
	 * (`sourceFor`, `appReaches`).
	 */
	function lineTakes(machineId: string, item: PoolItem) {
		let connection = connections.newest(machineId);
		if (!connection || connection.about?.draining || !serves(connection, item.repositoryId)) {
			return false;
		}
		// A document with a live runner runs only there (before people's own machines go).
		if (
			isPool(connection) ? !runnerTakes(machineId, connection, item) : liveRunner(
				runnerKey(item.documentId, item.userId),
			)
		) return false;
		let needs = isPool(connection) ? needsOnPool(item.needs) : item.needs;
		if (lacking(connection.about?.capabilities, needs).length) return false;
		if (item.kind === "planner" && !runsPlanners(connection)) return false;
		if (connection.owner === item.userId) return true;
		if (item.kind === "run" && !reaches(reachKey(appReader(item.userId), item.repositoryId))) {
			return false;
		}
		return takesGuests(connection)
			&& (isPool(connection) || reaches(reachKey(machineId, item.repositoryId)));
	}
	/**
	 * Ask GitHub, with a machine's own token, whether its owner can push to the repositories of the
	 * items waiting in the line or admitted to it that are someone else's (P1), once each while the
	 * answer is held, so the line can tell what the machine may take and keep; and with the App,
	 * whether it reads each repository
	 * for the person a build or investigation waits for (`appReaches`). A pool machine need not ask
	 * the first, and one whose connector runs no guest launch neither.
	 */
	async function knowReach(connection: Connection) {
		if (!takesGuests(connection)) return;
		let asked = new Set<string>();
		// What it runs already too: someone's work stays only while it may still take it.
		for (let item of [...poolQueue.admittedTo(connection.machineId), ...poolQueue.waiting()]) {
			if (item.userId === connection.owner) continue;
			let key = `${item.kind === "run" ? item.userId : ""}\n${item.repositoryId}`;
			if (asked.has(key)) continue;
			asked.add(key);
			let channel = await auth.storage.channels.get(item.documentId);
			if (!channel) continue;
			let repository = {
				id: channel.repositoryId,
				owner: channel.repositoryOwner,
				name: channel.repositoryName,
			};
			if (item.kind === "run") await appReaches(item.userId, repository);
			if (!isPool(connection)) await ownerReaches(connection.machineId, repository);
		}
	}
	/**
	 * Whether a machine has room for `item` beside what it was admitted, within the limits its owner
	 * (or the operator) set and its connector reports, less what it holds that Chopin didn't place
	 * there (`held`) and what Chopin started there by itself: an investigation runs alone; a build
	 * takes one of its build slots; and every launch takes its agent's memory and the reserve beside
	 * it within the machine's memory limit. The connector's own admission still decides last.
	 */
	function poolRoom(machineId: string, item: PoolItem, placed: readonly PoolItem[]) {
		// Until a starting process has put back the builds an earlier one left in the line, no build
		// or investigation starts, so none asked for since goes ahead of them.
		if (item.kind === "run" && connections.restoring) return false;
		// A copy the pool took from this machine but couldn't end yet still holds its room there.
		let admitted = [
			...placed,
			...[...poolCopies.values()].filter(value => value.machineId === machineId)
				.map(value => value.item),
		];
		let applied = connections.newest(machineId)?.about?.resources?.applied;
		let held = (applied as HeldResources | undefined)?.held;
		let runs = admitted.filter(value => value.kind === "run");
		// What holds its build slots, builds Chopin started there by itself included.
		let slots = Math.max(
			runs.filter(value => !value.alone).length,
			connections.machineHeld(machineId),
		);
		let alone = runs.some(value => value.alone) || !!machineAlone.get(machineId);
		if (item.kind === "run") {
			if (item.alone ? slots > 0 || alone : alone) return false;
			if (!item.alone && slots + (held?.builds ?? 0) >= connections.capacity(machineId)) {
				return false;
			}
		}
		// A connector from before resources sizes nothing: on a pool machine, one Planner and its build
		// slots; on someone's own machine, its build slots and every Planner, as before the line.
		if (!applied) {
			return item.kind === "run" || !isPool(connections.newest(machineId) ?? poolPlace)
				|| !admitted.some(value => value.kind === "planner");
		}
		let memory = (value: PoolItem) =>
			(value.kind === "planner" ? applied.sizes?.planner : applied.sizes?.build)?.memoryMib
				?? applied.agentMemoryMib;
		let used = admitted.reduce((sum, value) => sum + memory(value) + AGENT_MEMORY_RESERVE_MIB, 0);
		return used + (held?.memoryMib ?? 0) + memory(item) + AGENT_MEMORY_RESERVE_MIB
			<= applied.memoryMib;
	}
	/**
	 * The machines running work that runs alone that the line didn't place there (a prototype Chopin
	 * started by itself), as their poll last found: nothing else is admitted beside it.
	 */
	let machineAlone = new Map<string, boolean>();
	/** A build of a document as the line holds it. */
	async function buildItem(build: BuildRequest, documentId: string): Promise<PoolItem> {
		let channel = await auth.storage.channels.get(documentId);
		return {
			id: build.id,
			kind: "run",
			userId: build.user,
			documentId,
			repositoryId: build.repositoryId,
			at: Date.parse(build.createdAt),
			needs: channel?.needs ?? [],
		};
	}
	/** What every refusal, the Machines page and `chopin update` name: never a release too old. */
	let recommended = releaseToInstall(options.connectorVersion);
	/** Revoke one of a person's machines; with `token`, as the machine revoking itself with it. */
	function revokeMachine(machineId: string, userId: string, token?: string) {
		return auth.machines.revoke(machineId, userId, token).catch((error: unknown) => {
			if (error instanceof MachineCutoffError) return error;
			throw error;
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
	/**
	 * The machine each request took a machine's token for, as it was then (`machineOf`): what such a
	 * request asked for, written or handed back, is answered only while that is still the machine's
	 * token (`route`), whatever the request's shape.
	 */
	let askedAs = new WeakMap<Request, StoredMachine>();
	/** The machine whose token `request` bears, which `route` checks again before it answers. */
	async function machineOf(request: Request) {
		let machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));
		askedAs.set(request, machine);
		return machine;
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
	 * Whether a machine's owner can push to a document's repository, as GitHub last said with the
	 * machine's own token: someone else's launch goes only to such a machine, which keeps a
	 * repository's code and tokens off the hosts of people who can't already reach it (P1).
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
	 * Whether a connection may take `person`'s work on a document now: it takes new work (it isn't
	 * draining) and has every capability the document needs; and it is one of their own machines, a
	 * pool machine, or someone else's whose owner can push to the repository (P1), whose connector
	 * runs a guest launch apart from its owner's (the guests header, P3, which no Windows connector
	 * sends, P2).
	 */
	async function mayTake(connection: Connection, person: string, documentId: string) {
		if (connection.about?.draining || !await covers(connection, documentId)) return false;
		if (connection.owner === person) return true;
		return takesGuests(connection)
			&& (isPool(connection) || await sharedReaches(connection.machineId, documentId));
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
	/** Whether a pool machine may serve again: neither storage nor its runner says it is spent. */
	function unspent(machine: StoredMachine) {
		return !machine.spentAt && !spentMachine(machine.id);
	}
	/**
	 * Where `owner`'s build or investigation of a document waits: the line every machine takes from
	 * (`poolPlace`), while some machine could ever take it. That is a machine of theirs, or with the
	 * App, a paired pool machine or a connected one of someone else's whose owner can push to the
	 * repository, any of them with every capability the document needs; connected or not, so it
	 * waits there for one. Refused up front otherwise: `no-capable-machine`, naming what none has,
	 * when only the document's needs stand in the way, else `no-workspace`.
	 */
	async function takers(owner: string, repositoryId: string, documentId: string) {
		await readPoolRunners();
		let channel = await auth.storage.channels.get(documentId);
		if (!channel) fail("not-found");
		// Someone else's machine runs a build or investigation only from what the App read for them.
		let guests = !!options.app;
		// A spent pool machine takes nothing ever again.
		let pool = (guests ? await auth.storage.machines.pool() : []).filter(unspent).map(machine => ({
			capabilities: machine.capabilities,
			needs: needsOnPool(channel.needs),
		}));
		let own = (await auth.machines.list(owner)).map(machine => ({
			capabilities: connections.newest(machine.id)?.about?.capabilities ?? machine.capabilities,
			needs: channel.needs ?? [],
		}));
		let others: Array<{ capabilities: string[] | undefined; needs: readonly string[] }> = [];
		for (let connection of connections.list(repositoryId)) {
			if (isPool(connection)) continue;
			// Their own connected machines count whether or not storage keeps machines.
			if (connection.owner === owner) {
				own.push({ capabilities: connection.about?.capabilities, needs: channel.needs ?? [] });
				continue;
			}
			if (
				!guests || !takesGuests(connection)
				|| !await sharedReaches(connection.machineId, documentId)
			) continue;
			others.push({ capabilities: connection.about?.capabilities, needs: channel.needs ?? [] });
		}
		let able = [...pool, ...own, ...others];
		if (!able.length) return [];
		if (able.some(value => !lacking(value.capabilities, value.needs).length)) return [poolPlace];
		// The pool's default OS is named only where the pool could take it.
		let needs = pool.length ? needsOnPool(channel.needs) : channel.needs ?? [];
		let missing = needs.filter(need => !able.some(value => value.capabilities?.includes(need)));
		fail("no-capable-machine", noCapableMessage(needs, missing.length ? missing : needs));
	}
	/** Where `owner`'s work on a document waits, or `no-workspace` when nothing could take it. */
	async function choose(owner: string, repositoryId: string, documentId: string) {
		let [place] = await takers(owner, repositoryId, documentId);
		if (!place) fail("no-workspace");
		return place;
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
	let tenantKeys: JWTVerifyGetKey | undefined;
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
	 * Planner asked for, or their Planner waiting on a question. A machine the line placed it on
	 * runs their Planner until one goes PLANNER_IDLE_MS unused. Forgotten with a restart.
	 */
	let inUse = new Map<string, number>();
	/**
	 * The machine the line gave each document's Planner to, kept while that machine can run it, so a
	 * working Planner never moves just because another machine came online.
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
	 * last said: each machine's owner, with the machine's own token (someone else's work runs on a
	 * machine only for a repository its owner could work on themselves, P1); and, as `appReader`,
	 * whether the App reads a repository for a person.
	 */
	let reach = new Map<string, { ok: boolean; until: number; repository?: ReachRepository }>();
	/**
	 * Whether GitHub last said yes to a held check that still holds: an answer past its time is no
	 * answer until it is asked again (`knowReach`, before each admission and each Planner poll).
	 */
	function reaches(key: string) {
		let known = reach.get(key);
		return !!known?.ok && known.until > auth.clock().getTime();
	}
	let reaching = new Map<string, Promise<ReachRepository | undefined>>();
	/**
	 * Whether a machine can run a document's Planner for `user` now: connected for its repository,
	 * able to run Planners, with every capability the document needs, and taking new work (or
	 * draining while it keeps a busy one there). Someone else's machine runs it only as a guest
	 * launch: a pool machine, or one whose owner can push to the repository as GitHub last said
	 * (P1), whose connector runs guest launches apart (P2, P3).
	 */
	function readyFor(machineId: string, channel: ChannelRecord, user: string) {
		// A document's runner keeps its Planner, whatever the document needs now: once the runner no
		// longer has it, it closes, and the Planner stops there only when idle (`settleRunners`).
		let runner = runnerOf(machineId);
		if (spent(runner)) return false;
		let ours = runnerOfKey(runner, runnerKey(channel.id, user));
		return connections.machine(machineId).some(value =>
			serves(value, channel.repositoryId) && runsPlanners(value)
			// A runner's own Planner stays while its runner keeps it: a drain closes the runner, which
			// stops it once saved or past its save bound (`runner-machine.ts`).
			&& (ours || !value.about?.draining || drainingKeeps(machineId, channel.id))
			&& (ours || !lacking(
				value.about?.capabilities,
				isPool(value) ? needsOnPool(channel.needs) : channel.needs ?? [],
			).length)
			&& (value.owner === user
				// A draining machine keeps a busy guest Planner, so its draining doesn't count here.
				|| !!value.about?.guests && !refusesGuests(value)
					&& (isPool(value) || reaches(reachKey(machineId, channel.repositoryId))))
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
	 * Whom a document's Planner is placed for: whoever's open or turn first asked for it while it had
	 * no host (`plannerUsed`), by document. Kept while it stays where it was placed; forgotten once
	 * nobody uses the document.
	 */
	let askedBy = new Map<string, string>();
	/**
	 * The machine a document's Planner runs on while someone uses it: the one whose connection
	 * dropped with its work kept, however long that machine is away, as another machine taking the
	 * document over would end that work; else the one the line admitted it to, while that machine can
	 * run it for whom it was placed. Otherwise it waits in the line and none runs it yet. None for a
	 * document nobody uses, or archived, or a child's.
	 */
	function defaultMachine(channel: ChannelRecord): string | undefined {
		if (!inUse.has(channel.id) || channel.archivedAt || channel.parentChannelId) {
			defaults.delete(channel.id);
			return undefined;
		}
		let held = options.attachments?.()?.holding(channel.id);
		if (held?.disconnected && held.machineId && !forfeited(held.machineId, held.userId, channel)) {
			defaults.set(channel.id, held.machineId);
			return held.machineId;
		}
		let next = poolPlannerMachine(channel);
		if (next) defaults.set(channel.id, next);
		else defaults.delete(channel.id);
		return next;
	}
	/** Whether a machine's connection dropped with a document's Planner work kept for it there. */
	function keptOn(machineId: string, channel: ChannelRecord) {
		let held = options.attachments?.()?.holding(channel.id);
		return !!held?.disconnected && held.machineId === machineId
			&& !forfeited(machineId, held.userId, channel);
	}
	/**
	 * Whether someone else's Planner work kept for a machine that went quiet may no longer stay
	 * there, as the machine said when it connected again: its connector no longer runs guest
	 * launches apart, or its owner can no longer push to the repository, as GitHub last said (P1).
	 * Then it moves, its copy there ended first. Unknown while the machine stays away: it is kept.
	 */
	function forfeited(machineId: string, userId: string, channel: ChannelRecord) {
		let connection = connections.newest(machineId);
		if (!connection || connection.owner === userId || isPool(connection)) return false;
		if (!connection.about?.guests || refusesGuests(connection)) return true;
		let known = reach.get(reachKey(machineId, channel.repositoryId));
		return !!known && !known.ok && known.until > auth.clock().getTime();
	}
	/**
	 * Whether a document's Planner is wanted on some machine: it's a top one, and someone uses it, or
	 * it holds work only an explicit end may take away (a reply, a question, or work kept for its
	 * machine), as after a restart, before anyone has opened it.
	 */
	function wantsPoolPlanner(channel: ChannelRecord) {
		return !channel.archivedAt && !channel.parentChannelId
			&& (inUse.has(channel.id) || !!options.attachments?.()?.keeping(channel.id));
	}
	/** What a document's people are told when its Planner gave its machine up after hours idle. */
	const PLANNER_DROPPED =
		"This Planner's machine was needed for other work after 4 hours idle; files it hadn't saved there were dropped.";
	/** What a document's people are told when its runner was released after its Planner sat idle. */
	const RUNNER_DROPPED =
		"This Planner's machine was released after 4 hours idle; files it hadn't saved there were dropped.";
	/** ... when its runner closed (its life was up, its OS changed, it drained) before it saved. */
	const RUNNER_CLOSED_DROPPED =
		"This Planner's pool machine closed before it saved; files it hadn't saved there were dropped.";
	/** ... when, after a restart, Chopin couldn't tell whether its files were saved. */
	const RUNNER_UNCONFIRMED_DROPPED =
		"Chopin restarted and couldn't confirm this Planner's files were saved; anything unsaved there was dropped.";
	/** What a document's people are told when its Planner didn't start on its runner in time. */
	const RUNNER_START_MOVED =
		"This Planner didn't start on its pool machine within 10 minutes, so it moved to a new machine.";
	/** What a document's people are told once it didn't start too often. */
	const RUNNER_START_STALLED =
		"This Planner didn't start on 2 pool machines in a row, within 10 minutes each. Send it a message to try again.";
	/** Why its status says it can't start, then. */
	const RUNNER_START_STALLED_REASON =
		"It didn't start on 2 pool machines in a row, within 10 minutes each";
	/** What a document's people are told when its Planner's machine stopped before saving a turn. */
	const PLANNER_LOST_UNSAVED =
		"The last turn's file changes were on a machine that stopped before they were saved; its messages are kept.";
	/** Why an investigation ended when the machine running it was lost. */
	const POOL_INVESTIGATION_LOST =
		"The machine running this stopped. Propose a new attempt to retry.";
	/** Why a Planner stopped on a machine that was lost. */
	const poolLostReason = "The machine running this document's Planner stopped; another takes it.";
	/**
	 * Since when each Planner the line placed has been idle (no turn running, no question it waits
	 * on), by line item, so one idle `POOL_PLANNER_YIELD_MS` may give its room to what waits.
	 */
	let poolIdle = new Map<string, number>();
	/**
	 * Whether this deployment has a pool, whether or not any VM of it is up now: pool machines pair
	 * by attestation here, a scaler token is live, or a pool machine has been paired, as storage last
	 * said (at start, at each sweep, and as one pairs or connects). A Planner asked for then waits in
	 * the line even while no machine is connected, so demand shows it and a scaler can start the pool
	 * from none.
	 */
	let poolPaired = false;
	let readPoolPaired = () =>
		Promise.all([auth.storage.machines.pool(), auth.storage.pool.scaled()]).then(
			([machines, scaled]) => {
				poolPaired ||= machines.length > 0 || scaled;
			},
			() => {},
		);
	let hasPool = () => !!auth.config.poolAttestation || poolPaired;
	void readPoolPaired();
	/**
	 * The machine running a document's Planner: the one the line admitted it to, while it can run it
	 * there for whom it was placed. Otherwise it waits in the line, asked for now, for whoever asked
	 * for it first, and none runs it yet.
	 */
	function poolPlannerMachine(channel: ChannelRecord): string | undefined {
		let id = plannerItem(channel.id);
		let machineId = poolQueue.machineOf(id);
		let admitted = machineId && poolQueue.admittedTo(machineId).find(value => value.id === id);
		if (machineId && admitted && readyFor(machineId, channel, admitted.userId)) return machineId;
		if (machineId && admitted) movePoolPlanner(admitted, machineId);
		// Nor while the copy a machine it left holds isn't ended, or while a machine that held it
		// before a start may still come back (`recoverPool`, which nothing is admitted before).
		if (poolCopies.has(id) || poolUnclaimed.has(id)) return undefined;
		// Nor once its runner was released, until its next turn asks for it: open, it would take a
		// fresh runner at once, and release it again.
		if (runnerReleased.has(channel.id)) return undefined;
		// Nor once it missed its start too often, until someone asks for it again.
		if (startStalledAt.has(channel.id)) return undefined;
		if (!poolRecovery) void recoverPool().catch(() => {});
		// It waits while some machine could take it, even while none is connected, so the pool's
		// demand shows it.
		if (!hasPool() && !connections.any()) return undefined;
		let placer = askedBy.get(channel.id) ?? channel.createdBy;
		let waiting = poolQueue.waiting().find(value => value.id === id);
		if (waiting && waiting.userId !== placer) poolQueue.cancel(id);
		poolQueue.enqueue({
			id,
			kind: "planner",
			userId: placer,
			documentId: channel.id,
			repositoryId: channel.repositoryId,
			at: waiting?.at ?? auth.clock().getTime(),
			needs: channel.needs ?? [],
		});
		connections.wakePool();
		if (!waiting) options.runnerChanged?.(channel.id);
		return undefined;
	}
	/**
	 * A Planner the line admitted to a machine that can no longer run it (it drains and the Planner
	 * is idle, it lacks what the document now needs, it is gone, or no longer takes it for whom it
	 * was placed) leaves it: its copy there ends (`settlePool`) before it waits in line again, for
	 * another. Where the machine is gone, what its client said wasn't saved is gone with it, and the
	 * document's people are told, as for a pool machine lost (`poolItemLost`).
	 */
	function movePoolPlanner(item: PoolItem, machineId: string) {
		if (!connections.machine(machineId).length) lostUnsaved(item.documentId);
		poolQueue.release(item.id);
		poolIdle.delete(item.id);
		yielding.delete(item.id);
		if (defaults.get(item.documentId) === machineId) defaults.delete(item.documentId);
		poolCopies.set(item.id, { machineId, item, after: "move" });
		connections.wakePool();
	}
	/**
	 * A document's Planner's machine is gone: if its client said its last turn's file changes
	 * weren't saved, its people are told they are gone with it, once, however many machines it is
	 * then lost on before it attaches again.
	 */
	function lostUnsaved(documentId: string) {
		let attachments = options.attachments?.();
		if (!attachments?.unsaved(documentId)) return;
		options.plannerNotice?.(documentId, PLANNER_LOST_UNSAVED);
		attachments.forgetUnsaved(documentId);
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
	 * Whether the App reads a repository for a person, as GitHub last said: a build or investigation
	 * of theirs runs on someone else's machine only then. None without the App.
	 */
	async function appReaches(userId: string, repository: ReachRepository): Promise<boolean> {
		let app = options.app;
		if (!app) return false;
		return !!await reached(reachKey(appReader(userId), repository.id), async () => {
			let person = await auth.storage.users.get(userId);
			if (!person) return undefined;
			try {
				let found = await launchRepository(app, repository.owner, repository.name, {
					login: person.login,
					nodeId: person.id,
				});
				return found?.id === repository.id && found.permissions.pull
					? { id: found.id, owner: found.owner, name: found.name }
					: undefined;
			} catch (error) {
				console.error("chopin: could not check what the App reads for a person -", error);
				return undefined;
			}
		});
	}
	/**
	 * GitHub, asked fresh, just said a machine's owner can't push to a repository: what was held of
	 * that goes, so the line places no one else's work of it there and a Planner of someone else's
	 * leaves at the machine's next poll, which is woken (G7).
	 */
	function ownerLostPush(machineId: string, repositoryId: string) {
		reach.set(reachKey(machineId, repositoryId), {
			ok: false,
			until: auth.clock().getTime() + SHARED_RETRY_MS,
		});
		connections.wakeMachine(machineId);
	}
	/** As `ownerLostPush`, for a repository GitHub named by owner and name. */
	function ownerLostPushTo(machineId: string, owner: string, name: string) {
		let prefix = `${machineId}\n`;
		for (let [key, known] of reach) {
			let repository = known.repository;
			if (
				key.startsWith(prefix) && repository
				&& repository.owner.toLowerCase() === owner.toLowerCase()
				&& repository.name.toLowerCase() === name.toLowerCase()
			) ownerLostPush(machineId, repository.id);
		}
	}
	/**
	 * Whether a machine's owner can push to a repository, as GitHub last said with the machine's own
	 * token.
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
					console.error("chopin: could not check a machine owner's repository access -", error);
				}
				return undefined;
			}
		});
	}
	/**
	 * The person a document's Planner on a machine runs for, its requester: whoever holds it there
	 * now, else whoever the line admitted it there for. Undefined when the machine isn't asked to
	 * run it. A requester who isn't the machine's owner makes it a guest launch.
	 */
	function plannerRequester(machineId: string, channel: ChannelRecord): string | undefined {
		let holder = options.attachments?.()?.holding(channel.id);
		if (holder?.machineId === machineId) return holder.userId;
		return poolQueue.admittedTo(machineId).find(value => value.id === plannerItem(channel.id))
			?.userId;
	}
	/**
	 * The documents whose Planner a connection should run, in the repositories it serves: those the
	 * line placed on its machine, each for whom it was placed, and those held for the machine, each
	 * for whom it is held. Never one whose Planner another machine holds.
	 */
	async function plannerDocuments(connection: Connection): Promise<PlannerAssignment[]> {
		if (!runsPlanners(connection)) return [];
		let documents: Array<PlannerAssignment & { repositoryId: string; requester: string }> = [];
		let seen = new Set<string>();
		/** Ask for a document's Planner, placed here for `requester`. */
		let add = async (channel: ChannelRecord, requester: string) => {
			// Never one whose yield began here: its link is closed and its copy ends next.
			if (seen.has(channel.id)) return;
			if (yielding.get(plannerItem(channel.id))?.machineId === connection.machineId) return;
			if (runnerStops.get(plannerItem(channel.id)) === connection.machineId) return;
			seen.add(channel.id);
			documents.push({
				id: channel.id,
				url: new URL(await documentUrl(channel, auth.storage.channels), auth.config.origin).href,
				repositoryId: channel.repositoryId,
				// Whose it is here, as its credentials will say.
				requester: plannerRequester(connection.machineId, channel) ?? requester,
			});
		};
		for (let documentId of inUse.keys()) {
			let channel = await auth.storage.channels.get(documentId);
			if (
				!channel || !serves(connection, channel.repositoryId)
				|| defaultMachine(channel) !== connection.machineId
			) continue;
			let requester = plannerRequester(connection.machineId, channel);
			if (requester === undefined) continue;
			// Someone else's, only while it may run there, as for one kept for a quiet machine.
			if (requester !== connection.owner && !await guestMay(connection, channel)) continue;
			// Never one another account holds, which is never taken over; nor one another machine
			// holds: its Planner attached, or dropped with its work kept there.
			let holder = options.attachments?.()?.holding(documentId);
			if (
				holder && (holder.userId !== requester
					|| (holder.attached || holder.disconnected) && holder.machineId !== connection.machineId)
			) continue;
			await add(channel, requester);
		}
		for (let documentId of options.attachments?.()?.parkedForMachine(connection.machineId) ?? []) {
			if (seen.has(documentId)) continue;
			let channel = await auth.storage.channels.get(documentId);
			if (!channel || channel.archivedAt || !serves(connection, channel.repositoryId)) continue;
			let holder = options.attachments?.()?.holding(documentId);
			if (holder && holder.machineId !== connection.machineId) continue;
			let requester = holder?.userId ?? channel.createdBy;
			// Someone else's Planner held for the machine goes back to it only while it may run there.
			if (requester !== connection.owner && !await guestMay(connection, channel)) continue;
			await add(channel, requester);
		}
		// A machine that drains starts no Planner, and keeps one only while it is busy there, or, as a
		// runner, while the runner keeps its own (`readyFor`).
		if (connection.about?.draining) {
			let runner = runnerDocument(runnerOf(connection.machineId));
			documents = documents.filter(document =>
				drainingKeeps(connection.machineId, document.id) || runner === document.id
			);
		}
		let told = new Map(dispatched.get(connection.machineId));
		// Whether each goes to this machine as someone else's, so that withdrawing it before its first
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
	 * Whether someone else's Planner may run on a connection's machine now: its connector runs guest
	 * launches apart and it isn't a Windows machine (P2, P3; a draining one may still keep a busy
	 * one), and on someone's machine only while its owner can push to the repository, as GitHub says
	 * when asked again (P1).
	 */
	async function guestMay(connection: Connection, channel: ChannelRecord) {
		return !!connection.about?.guests && !refusesGuests(connection) && (isPool(connection)
			|| await ownerReaches(connection.machineId, {
				id: channel.repositoryId,
				owner: channel.repositoryOwner,
				name: channel.repositoryName,
			}));
	}
	/**
	 * Someone uses a document: they opened it, or asked its Planner for something. Its Planner waits
	 * in the line for a machine, if none runs it yet, placed for whoever asked first while it had no
	 * host (`by`, else its creator). A child's Planner is its root's. `ask` asks the machines again
	 * even if this document is already in use, which is what a person pressing for a Planner that is
	 * not there is owed. One placed for someone who can no longer run it (no live sign-in here) is
	 * placed again for whoever asks now.
	 */
	async function plannerUsed(documentId: string, ask = false, by?: string, turn = false) {
		if (!options.planners || !auth.machines.durable) return;
		let channel = await auth.storage.channels.get(documentId);
		if (channel?.parentChannelId) {
			channel = await auth.storage.channels.get(channel.parentChannelId);
		}
		if (!channel || channel.archivedAt) return;
		// A turn asked of a Planner whose runner was released takes a fresh one, as does one that
		// missed its start too often.
		let unstalled = (ask || turn) && startStalledAt.delete(channel.id);
		if (unstalled) startsMissed.delete(channel.id);
		let unreleased = (ask || turn) && runnerReleased.delete(channel.id) || unstalled;
		let fresh = !inUse.has(channel.id) || unreleased;
		inUse.set(channel.id, auth.clock().getTime());
		let holder = options.attachments?.()?.holding(channel.id);
		if (by !== undefined && !holder) {
			let placed = askedBy.get(channel.id);
			if (placed === undefined) askedBy.set(channel.id, by);
			else if (placed !== by && !await auth.sessions.forUser(placed)) {
				// Placed for someone with no sign-in here now: whoever asks takes it over.
				askedBy.set(channel.id, by);
				let id = plannerItem(channel.id);
				let machineId = poolQueue.machineOf(id);
				let item = machineId && poolQueue.admittedTo(machineId).find(value => value.id === id);
				if (machineId && item) movePoolPlanner(item, machineId);
				else poolQueue.cancel(id);
			}
		}
		if (!fresh && !ask) return;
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
	 * Whose machine is about to run a document's Planner, when nothing holds it yet: the one the
	 * line placed it on, which launch it waits on once one has exited before attaching (`attempt`,
	 * one more than the launches in a row that did), and why its backend keeps failing to start once
	 * it has more than once in a row; or, while it waits in the line for a machine with room, the
	 * line (`POOL_CHOICE`) and its place there (`waiting`). Undefined when no machine will.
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
			/** The machine is one of the pool's. */
			pool?: true;
		} | undefined
	> {
		if (!options.planners || !auth.machines.durable) return undefined;
		// Whether this deployment has a pool, and its runners, are known before it is placed.
		await readPoolRunners();
		if (options.attachments?.()?.holding(documentId)) return undefined;
		let channel = await auth.storage.channels.get(documentId);
		if (!channel || channel.archivedAt) return undefined;
		let placed = defaultMachine(channel);
		for (let machineId of placed ? [placed] : []) {
			let live = connections.machine(machineId).find(value =>
				serves(value, channel.repositoryId) && runsPlanners(value)
			);
			if (!live) continue;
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
				...(isPool(live) ? { pool: true as const } : {}),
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
		// Stopped for missing its start too often: why, until someone asks for it again.
		let stalledAt = startStalledAt.get(documentId);
		if (stalledAt !== undefined) {
			return {
				login: POOL_LOGIN,
				machineId: POOL_CHOICE,
				pool: true,
				failure: {
					attempts: POOL_START_MISSES,
					reason: RUNNER_START_STALLED_REASON,
					at: new Date(stalledAt).toISOString(),
				},
			};
		}
		// Waiting in the line for a machine with room: its place there.
		let position = poolQueue.position(plannerItem(documentId));
		if (position !== undefined) {
			return { login: POOL_LOGIN, machineId: POOL_CHOICE, waiting: position };
		}
		return undefined;
	}
	/**
	 * A document stops being used once nobody has had it open, and its Planner has been replying
	 * to nobody and waiting on no question, for PLANNER_IDLE_MS: the machine the line gave its
	 * Planner stops running it. Work under way and a question never time out by this route, however
	 * long they take.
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
			runnerReleased.delete(documentId);
			yielding.delete(plannerItem(documentId));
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
	 * The runner a pool machine is leased as now: its key, document, and who asked for the work that
	 * leased it. None for a machine that isn't a pool machine, or isn't leased, or is spent or
	 * revoked: credentials go only to launches of the runner a machine is leased as (`runnerKey`).
	 */
	async function leasedRunner(
		machineId: string,
	): Promise<{ key: string; document: string; userId: string } | undefined> {
		let machine = await auth.storage.machines.get(machineId);
		if (!machine || machine.owner.kind !== "pool" || machine.revokedAt || machine.spentAt) {
			return undefined;
		}
		let lease = machine.lease;
		return lease && { key: lease.key, document: lease.document, userId: lease.userId };
	}
	/**
	 * The one gate for every credential a machine is handed and every use of a live one (see
	 * `MachineMay`): never an unknown or revoked machine; a person's machine as its own checks
	 * decide; a pool machine only for a launch of the document it is leased as the runner of, open
	 * or closing, and never once it is spent or gone, as storage and this process's runner state
	 * (`holds`) both say. After a restart, a pool machine's ask waits until storage's runners are
	 * read (`runnersRead`), and is answered then. A pool machine refused is said in the log, by
	 * purpose.
	 */
	async function machineMay(
		machine: string | StoredMachine,
		purpose: CredentialPurpose,
		documentId?: string,
		requester?: string,
	): Promise<boolean> {
		let stored = typeof machine === "string" ? await auth.storage.machines.get(machine) : machine;
		let may = machineMayOf(stored, documentId, requester);
		if (may && stored?.owner.kind === "pool" && documentId !== undefined) {
			await readPoolRunners();
			// Where the launch's requester isn't known, as for a login a sweep finds, the runner's own
			// stands for it, as in `machineMayOf`.
			let runner = runnerOf(stored.id);
			may = holds(runner, runnerKey(documentId, requester ?? runnerLease(runner)?.userId ?? ""));
		}
		if (!may && stored?.owner.kind === "pool") {
			console.info(
				`chopin: pool machine ${stored.id} is not ${documentId ?? "a document"}'s runner, so it `
					+ `gets no ${purpose}`,
			);
		}
		return may;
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
	 * A machine connected or disconnected: the line may place on it what waits, or must place
	 * elsewhere what ran there, so every machine polls again, and each document whose Planner it ran
	 * says who starts it now.
	 */
	async function plannersMoved(machineId: string) {
		let documents = new Set([
			...dispatched.get(machineId)?.keys() ?? [],
			...poolQueue.admittedTo(machineId).filter(item => item.kind === "planner")
				.map(item => item.documentId),
		]);
		connections.wakePool();
		for (let documentId of documents) options.plannerStatus?.(documentId);
	}
	/**
	 * A connection ended: its machine's Planners stop in each repository it served that none of the
	 * machine's other connections able to run Planners serves, and the line places them again.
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
		).then(() => plannersMoved(connection.machineId)).catch(
			error => console.error("chopin: could not stop a disconnected machine's Planner -", error),
		);
		if (connections.machine(connection.machineId).length) return;
		// A pool machine with no connection left is lost: what the line admitted there goes back in
		// it, or ends saying so. Someone's own machine may come back and carry on what it started,
		// within its window (`CHOPIN_BUILD_RESUME_MS`), so only what it hadn't started goes back.
		void (isPool(connection) ? poolMachineLost : poolDrained)(connection.machineId).catch(error =>
			console.error("chopin: could not hand back a lost machine's work -", error)
		);
	};
	/**
	 * Admit to a machine what it can take now from the line, one item at a time under the line's
	 * lock, each bound to it in storage before the next is admitted: a build or an investigation
	 * moves from the line to this connection. What no longer waits is let go.
	 */
	async function admitPool(connection: Connection): Promise<boolean> {
		// A machine that drains takes nothing new, but what it let go of still ends there now.
		if (connection.about?.draining) {
			await connections.locked("pool", () => settlePool());
			return false;
		}
		await knowReach(connection);
		// A prototype Chopin started here by itself runs alone, as an investigation does.
		machineAlone.set(
			connection.machineId,
			(await machineWork(connection, ["running", "publishing"])).some(item =>
				poolQueue.machineOf(item.id) !== connection.machineId
			),
		);
		let admitted = false;
		await connections.locked("pool", async () => {
			await settlePool();
			await givenBack(connection);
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
		if (admitted) await runnersMoved();
		return admitted;
	}
	/**
	 * Builds the line gave a machine that no longer hold one of its slots, as when it said it runs
	 * fewer builds at once before claiming them, go back in the line at their place, for any machine
	 * with room. Under the line's lock.
	 */
	async function givenBack(connection: Connection) {
		for (let item of poolQueue.admittedTo(connection.machineId)) {
			if (
				item.kind !== "run" || item.alone || connections.holding(connection.id, item.documentId)
			) {
				continue;
			}
			if (await service.store.get(item.id)) continue;
			let back = await options.implementations?.()?.lostPool(
				item.documentId,
				item.id,
				connection.machineId,
				true,
			);
			if (back === "requeued") poolQueue.requeue(item.id);
		}
	}
	/**
	 * Every connected machine takes what it can from the line now, as its next poll would: one at a
	 * time, in the order they connected, each under the line's lock.
	 */
	async function admitNow() {
		let seen = new Set<string>();
		for (let connection of connections.all()) {
			if (seen.has(connection.machineId)) continue;
			seen.add(connection.machineId);
			let newest = connections.newest(connection.machineId);
			if (newest) await admitPool(newest);
		}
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
		// A yield that began here (its link closed) is finished first, whatever waits now.
		for (let [id, begun] of yielding) {
			if (begun.machineId !== machineId) continue;
			let item = poolQueue.admittedTo(machineId).find(value => value.id === id);
			if (!item) yielding.delete(id);
			else return await finishYield(machineId, item, begun.dropped);
		}
		let now = auth.clock().getTime();
		let attachments = options.attachments?.();
		let planners = poolQueue.admittedTo(machineId).filter(item => item.kind === "planner");
		let idleFor = (item: PoolItem) => now - (poolIdle.get(item.id) ?? now);
		// One whose client said its last turn is saved where another machine resumes it
		// (`portable-idle`). Only for what admission would take next here: never for someone their
		// cap holds back.
		let idle = planners.filter(item =>
			idleFor(item) >= POOL_PLANNER_YIELD_MS && !!attachments?.portable(item.documentId)
		);
		let yielded = idle.length ? poolQueue.yieldFor(machineId, idle) : undefined;
		let dropped = false;
		if (!yielded) {
			// One whose client can't say whether its turns are saved gives its room, losing what it
			// hadn't saved here, only after hours idle, and only to work no other machine can take now:
			// otherwise the scaler adds a machine.
			let stale = planners.filter(item =>
				idleFor(item) >= NONPORTABLE_YIELD_MS && !attachments?.offersPortable(item.documentId)
			);
			let others = connections.all().map(value => value.machineId);
			yielded = stale.length ? poolQueue.yieldFor(machineId, stale, others) : undefined;
			dropped = true;
		}
		if (!yielded) return false;
		// Idle still: a turn or a question that started since it was last seen idle keeps it.
		if (attachments?.busy(yielded.documentId) || attachments?.waiting(yielded.documentId)) {
			poolIdle.delete(yielded.id);
			return false;
		}
		// Its link closes first, then its copy ends, which a later poll tries again should storage fail.
		yielding.set(yielded.id, { machineId, dropped });
		let leaving = yielded.documentId;
		await stopPlanners(
			machineId,
			label =>
				`Nobody used this document's Planner for a while, so ${label} let someone else's work `
				+ "run in its place. It starts again on the pool the next time it's used.",
			documentId => documentId !== leaving,
			leaving,
		);
		return await finishYield(machineId, yielded, dropped);
	}
	/**
	 * A yield's last step: the Planner's copy on the machine ends, and only then its room frees and
	 * its connector hears it yielded. False, the yield kept for the machine's next poll, while
	 * storage can't end the copy: until then it holds the machine, and nothing new is admitted in its
	 * place.
	 */
	async function finishYield(machineId: string, item: PoolItem, dropped: boolean) {
		try {
			await endLaunchCopy(machineId, item);
		} catch (error) {
			console.error("chopin: could not end an idle Planner's copy on its machine -", error);
			return false;
		}
		poolQueue.release(item.id);
		poolIdle.delete(item.id);
		yielding.delete(item.id);
		if (dropped) options.plannerNotice?.(item.documentId, PLANNER_DROPPED);
		if (defaults.get(item.documentId) === machineId) defaults.delete(item.documentId);
		// Its connector hears it yielded, so it removes what the Planner kept there.
		let told = yieldedOn.get(machineId) ?? new Set<string>();
		told.add(item.documentId);
		yieldedOn.set(machineId, told);
		connections.wakeMachine(machineId);
		return true;
	}
	/**
	 * The documents whose Planner yielded a machine (`yieldIdlePlanner`), by machine, until its
	 * connector's Planner poll is told so in `yielded`. Forgotten with a restart.
	 */
	let yieldedOn = new Map<string, Set<string>>();
	/**
	 * Planners whose yield began on a machine (their link there closed) and whose copy there hasn't
	 * ended yet, by line item, and whether what they hadn't saved is dropped with it. One that leaves
	 * the machine another way (it is lost, moved, released or placed again) is forgotten.
	 */
	let yielding = new Map<string, { machineId: string; dropped: boolean }>();
	/**
	 * Bind an item the line admitted to a machine's connection; false when it no longer waits. A pool
	 * machine is leased as the item's runner first, in storage, unless it is that runner already:
	 * false, and nothing offered, where it can't be.
	 */
	async function bindPool(item: PoolItem, connection: Connection): Promise<boolean> {
		let lease = () => !isPool(connection) || leaseRunner(connection.machineId, item);
		if (item.kind === "planner") {
			let channel = await auth.storage.channels.get(item.documentId);
			if (!channel || !wantsPoolPlanner(channel) || !await lease()) return false;
			// Placed here, before the machine's next Planner poll asks for it.
			defaults.set(channel.id, connection.machineId);
			poolIdle.delete(item.id);
			yielding.delete(item.id);
			connections.wakeMachine(connection.machineId);
			options.plannerStatus?.(channel.id);
			return true;
		}
		let investigation = await service.store.get(item.id);
		if (investigation) {
			if (investigation.state !== "queued" || investigation.connectionId !== POOL_CHOICE) {
				return false;
			}
			if (!await lease()) return false;
			let placed = false;
			await service.mutate(item.id, value => {
				if (value.state !== "queued" || value.connectionId !== POOL_CHOICE) return;
				value.connectionId = connection.id;
				placed = true;
			});
			if (placed) connections.wakeMachine(connection.machineId);
			return placed;
		}
		if (!await lease()) return false;
		return !!await options.implementations?.()?.placePool(item.documentId, item.id, connection);
	}
	/**
	 * Let go of what the pool counts but no longer runs or waits: a build or investigation that
	 * ended, or was stopped while it waited. Every way a launch ends passes here, so none keeps its
	 * person's cap or its machine's room.
	 */
	async function settlePool() {
		// Storage's runners first, so what a machine ran before this process started is kept or
		// ended knowing which documents have one.
		await readPoolRunners();
		await claimPool();
		// What ends on a machine counts as its last work: it has been idle since then.
		let release = (item: PoolItem) => {
			let machineId = poolQueue.machineOf(item.id);
			if (machineId !== undefined) poolIdleSince.delete(machineId);
			poolQueue.release(item.id);
			yielding.delete(item.id);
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
				if ((!channel || !wantsPoolPlanner(channel)) && machineId !== undefined) {
					// Its copy where it was admitted ends before it may be admitted anywhere again, as
					// one adopted after a restart may still hold live credentials there (G5).
					poolIdleSince.delete(machineId);
					movePoolPlanner(item, machineId);
					if (await endPoolCopy(machineId, item, "move")) options.plannerStatus?.(item.documentId);
				} else if (!channel || !wantsPoolPlanner(channel)) {
					release(item);
					poolIdle.delete(item.id);
				} else if (
					machineId !== undefined && !readyFor(machineId, channel, item.userId)
					// One whose machine went quiet with its work kept waits for that machine, however long.
					&& !keptOn(machineId, channel)
				) {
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
		await settleRunners();
	}
	/**
	 * Each live runner, under the line's lock, observes what is so of its document's work there now
	 * and hears the time (`runnerEvent`): `runner-machine.ts` decides whether it closes (its life is
	 * up, its document needs what it hasn't, its connector drains), is released, stops its Planner,
	 * or is spent, and in what order; what it owes is carried out again. A spare that went owes its
	 * spend.
	 */
	async function settleRunners() {
		for (let [machineId, state] of Array.from(runners())) {
			if (runnerDocument(state) !== undefined) await runnerEvent(machineId, { type: "tick" });
			else await carryOut(machineId);
		}
	}
	/**
	 * Whether a build or investigation of a runner's document has started there: running, its claim
	 * and the start of its sandbox behind it.
	 */
	async function runStarted(machineId: string) {
		let live = new Set(connections.machine(machineId).map(value => value.id));
		for (let item of poolQueue.admittedTo(machineId)) {
			if (item.kind !== "run") continue;
			let investigation = await service.store.get(item.id);
			if (investigation) {
				if (investigation.state === "running" && live.has(investigation.connectionId ?? "")) {
					return true;
				}
				continue;
			}
			let build = await options.implementations?.()?.poolBuild(item.documentId, item.id);
			if (build?.state === "running") return true;
		}
		return false;
	}
	/**
	 * A pool machine is gone: what the pool admitted there goes back in its line ahead of what was
	 * asked for after it, unless it had started, when it ends saying so: a build as `MACHINE_LOST`,
	 * an investigation as interrupted (as any machine's disconnection ends one).
	 */
	async function poolMachineLost(machineId: string, why: "lost" | "revoked" = "lost") {
		await connections.locked("pool", async () => {
			await readPoolRunners();
			if (runnerDocument(runnerOf(machineId)) !== undefined) {
				// A runner gone, once it has observed what of its document is there: what ran there goes
				// back in line or is reported once its copy there ends, and it is spent only then
				// (`runner-machine.ts`).
				await runnerEvent(machineId, { type: "gone", why });
				return;
			}
			// A Planner it ran before a start, not kept since, needn't wait out its time.
			for (let [id, { machineId: on, item }] of poolUnclaimed) {
				if (on !== machineId) continue;
				poolUnclaimed.delete(id);
				if (await endPoolCopy(machineId, item, "lost")) await poolItemLost(machineId, item);
			}
			for (let item of poolQueue.machineLost(machineId)) {
				yielding.delete(item.id);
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
	 * Planners a machine (anyone's, or the pool's) held before this process started, by line item,
	 * whose machine hasn't connected since to keep them: each is admitted nowhere meanwhile. Once its
	 * machine connects, it is adopted there, where it runs; past POOL_RECOVERY_MS its copy there is
	 * ended (`poolCopies`) before it waits in line again, so no other machine starts it while that
	 * copy holds live credentials. Found once, from the Planner credentials and holds storage keeps.
	 */
	let poolUnclaimed = new Map<string, { machineId: string; item: PoolItem; until: number }>();
	let poolRecovery: Promise<void> | undefined;
	/** When this process started: what an earlier one left is what was issued before it. */
	let started = auth.clock().getTime();
	function recoverPool() {
		poolRecovery ??= (async () => {
			let now = auth.clock();
			// Expired ones too, while what their launch was given may still last.
			let credentials = await auth.storage.plannerCredentials.live(
				new Date(now.getTime() - PLANNER_CREDENTIAL_KEPT_MS),
			);
			// Each machine still paired: a revoked one's credentials ended with it, and it never comes
			// back to keep a Planner.
			let paired = new Map<string, StoredMachine | undefined>();
			let pairedMachine = async (machineId: string) => {
				if (!paired.has(machineId)) {
					let machine = await auth.storage.machines.get(machineId);
					paired.set(machineId, machine && !machine.revokedAt ? machine : undefined);
				}
				return paired.get(machineId);
			};
			// Whom each one ran for: its requester, else, on someone's own machine, its owner.
			let found: Array<{ machineId: string; documentId: string; requester: string }> = [];
			for (let value of credentials) {
				// Only one an earlier process issued: what this one gave out it knows the place of. One
				// issued in the very millisecond this one started counts as the earlier's: it may be.
				if (value.expiresAt.getTime() - PLANNER_CREDENTIAL_MS > started) continue;
				let machine = await pairedMachine(value.machineId);
				if (!machine) continue;
				let requester = value.requester ?? machineUser(machine);
				if (requester === undefined) continue;
				found.push({ machineId: value.machineId, documentId: value.channelId, requester });
			}
			// And every machine's holds, restored or kept for it.
			for (let { machineId, documentId } of options.attachments?.()?.parkedOnMachines() ?? []) {
				if (!await pairedMachine(machineId)) continue;
				let holder = options.attachments?.()?.holding(documentId);
				if (holder) found.push({ machineId, documentId, requester: holder.userId });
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
						needs: channel.needs ?? [],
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
	 * A runner read back after a restart whose connector says it runs its document's Planner (its
	 * Planner poll's `planners`), as one told to start it just before a hand-over says while it is
	 * still starting, with no hold or credential to show for it: the Planner is adopted there, as
	 * what a restart finds running is, since storage's lease says the runner is that document's,
	 * rather than the connector being told to stop it.
	 */
	async function adoptReported(machineId: string, running: ReadonlySet<string>) {
		await readPoolRunners();
		let documentId = runnerDocument(runnerOf(machineId));
		if (documentId === undefined || !running.has(documentId)) return;
		await runnerEvent(machineId, { type: "planner-reported" });
	}
	/**
	 * Adopt on a runner the Planner its connector reports running there (`adopt-reported`), unless
	 * the line already has it somewhere, or a copy of it elsewhere is still ending.
	 */
	async function adoptPlanner(machineId: string, lease: RunnerLease) {
		let id = plannerItem(lease.document);
		if (poolQueue.machineOf(id) !== undefined || poolCopies.has(id) || poolUnclaimed.has(id)) {
			return;
		}
		let channel = await auth.storage.channels.get(lease.document);
		if (!channel || channel.archivedAt) return;
		poolQueue.adopt({
			id,
			kind: "planner",
			userId: lease.userId,
			documentId: lease.document,
			repositoryId: channel.repositoryId,
			at: auth.clock().getTime(),
			needs: channel.needs ?? [],
		}, machineId);
		defaults.set(lease.document, machineId);
		inUse.set(lease.document, auth.clock().getTime());
	}
	/**
	 * The Planners found at start (`poolUnclaimed`): adopted where their machine is connected again,
	 * whoever's it is, or, past their time, sent to have their copy there ended before they wait in
	 * line again.
	 */
	async function claimPool() {
		await recoverPool();
		let now = auth.clock().getTime();
		for (let [id, { machineId, item, until }] of poolUnclaimed) {
			let runner = liveRunner(runnerKey(item.documentId, item.userId));
			if (runner !== undefined && runner !== machineId) {
				// Its document has a runner elsewhere, which runs its Planner: the copy here ends.
				poolUnclaimed.delete(id);
				poolCopies.set(id, { machineId, item, after: "move" });
			} else if (connections.machine(machineId).length) {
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
			// What its last turn changed in files, if its client said it wasn't saved, is gone with it.
			lostUnsaved(item.documentId);
			// Its placement goes, and the hold of its link there with it, so the machine that takes it
			// next can attach; it waits again in the pool's line, at its place.
			if (defaults.get(item.documentId) === machineId) defaults.delete(item.documentId);
			await options.attachments?.()?.stopMachine(item.documentId, machineId, poolLostReason);
			poolIdle.delete(item.id);
			let channel = await auth.storage.channels.get(item.documentId);
			// It needs what its document needs now, which may have changed since it was asked for.
			if (channel && wantsPoolPlanner(channel)) {
				poolQueue.enqueue({ ...item, needs: channel.needs ?? [] });
			}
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
		if (requeued) {
			let channel = await auth.storage.channels.get(item.documentId);
			poolQueue.enqueue({ ...item, needs: channel?.needs ?? item.needs });
		}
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
				let answer = await action(request, params);
				// What a request with a machine's token is handed, or told it wrote, goes out only while that
				// is still the machine's token: one replaced as the request was answered gets nothing.
				let asked = askedAs.get(request);
				if (
					asked && answer.ok
					&& !sameToken(
						await machineRefusal(() => auth.machines.current(asked.id)),
						asked.tokenHash,
					)
				) fail("machine-revoked");
				return answer;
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
						|| code.startsWith("machine-") && code !== "machine-leased"
						? 401
						: code.includes("forbidden") || code === "pairing-key-invalid"
								|| code === "pool-key-invalid" || code === "operator-required"
								|| code === "attestation-invalid" || code === "attestation-not-a-vm"
						? 403
						: code === "not-found" || code === "pool-disabled" || code === "attestation-disabled"
						? 404
						: code === "pairing-key-rate-limited"
						? 429
						: code === "pool-labels-invalid"
						? 422
						: code === "unavailable"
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
		// A pool machine is known by what it says it is from its pairing (its OS and size), so the pool
		// counts it before it first connects.
		let capabilities = aboutMachine(request).capabilities;
		if (asked && typeof asked === "object" && "attestation" in asked) {
			return json(
				await attested(attestedPairingSchema.parse(asked).attestation, capabilities),
			);
		}
		let { key, pool, ...input } = pairingSchema.parse(asked);
		if (pool) return json(await pooled(key, input.label, capabilities));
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
		let { autoRun } = z.object({ autoRun: z.boolean().optional() }).strict().parse(
			await body(request),
		);
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		if (auth.machines.durable && !keys.authorized(session.user.id, session.session.id)) {
			return json({ authorize: "/auth/github/connector?key" });
		}
		return json(keys.mint(session.user.id, session.session.id, autoRun));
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
	async function pooled(key: string | undefined, label: string, capabilities?: string[]) {
		if (!auth.config.operators?.size) fail("pool-disabled");
		if (!key?.startsWith(POOL_KEY_PREFIX)) fail("pool-key-invalid");
		// Before its key is spent, so a machine set up wrong can pair once it is set up right.
		poolLabelsSaid(capabilities);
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
		poolPaired = true;
		await auth.storage.pool.pairedWith(keyId, machine.id);
		if (capabilities) await auth.storage.machines.reportCapabilities(machine.id, capabilities);
		// A VM coming: the documents waiting for one of its OS may be starting now.
		await runnersMoved();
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
	async function attested(token: string, capabilities?: string[]) {
		let config = auth.config.poolAttestation;
		if (!config) fail("attestation-disabled");
		// Before its VM pairs, which it does once ever.
		poolLabelsSaid(capabilities);
		let keys = tenantKeys ??= options.tenantKeys ?? remoteTenantKeys();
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
		if (capabilities) {
			await auth.storage.machines.reportCapabilities(paired.machine.id, capabilities);
		}
		await runnersMoved();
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
				...(grant ? { grant } : {}),
			});
			connections.paired(id, machine.id, token);
		}
		return `${MACHINES_PATH}?pairing=${id}`;
	}
	auth.pairings.complete = complete;
	route("POST", "/api/connector/pairings/:id/approve", async (request, params) => {
		// Automatic work is opt-in, as the machine is paired; off unless asked for.
		let { autoRun } = z.object({ autoRun: z.boolean().optional() }).strict().parse(
			await body(request),
		);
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
		let machine = await machineOf(request);
		// A pool machine is placed by what its labels say it is: one that doesn't say is refused,
		// before anything of it is written.
		if (machine.owner.kind === "pool") poolLabelsSaid(about.capabilities);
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
			if (problem) await auth.storage.machines.vmProblem(machine.id, problem, machine.tokenHash);
			microvmsOnly(request, auth.config.origin, recommended);
		}
		let input = connectionSchema.parse(await body(request));
		if (machine.vmProblem) {
			await auth.storage.machines.vmProblem(machine.id, undefined, machine.tokenHash);
		}
		// A connection says what its machine has and applies; one from before machine resources
		// says nothing, and the Machines page asks to update it rather than offer limits it ignores.
		if (!sameResources(about.resources, machine.resourceReport)) {
			await auth.storage.machines.reportResources(machine.id, about.resources, machine.tokenHash);
		}
		// Kept with the machine, so a launch it could take is told so while it is away.
		if ((about.capabilities ?? []).join(",") !== (machine.capabilities ?? []).join(",")) {
			await auth.storage.machines.reportCapabilities(
				machine.id,
				about.capabilities,
				machine.tokenHash,
			);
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
					tokenHash: machine.tokenHash,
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
		// Its token replaced while it opened, the connection ends: its token's issuers can't have
		// heard of it.
		if (
			!sameToken(await machineRefusal(() => auth.machines.current(machine.id)), machine.tokenHash)
		) {
			connections.revoke(connection.id);
			fail("machine-revoked");
		}
		await auth.machines.seen(machine);
		// A pool machine has no database of its own to note the setup of.
		if (machine.owner.kind !== "pool") {
			await options.machineStores?.report(machine.id, about.storeProblem, machine.tokenHash).catch(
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
			}, machine.tokenHash);
		}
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
		// What waits in the line may go to it now.
		void plannersMoved(machine.id).catch(error =>
			console.error("chopin: could not ask a connected machine for Planners -", error)
		);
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
		let machine = await machineOf(request);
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
		let documentId = id;
		let channel = pooled
			? await placedDocument(id)
			: (await documentAccess(await machineCaller(machine), id, true).catch(
				async (error: unknown) => {
					// Its owner can no longer push there, so no one else's work of it runs here either (G7).
					if (error instanceof ExperimentError && error.code === "repository-forbidden") {
						let gone = await auth.storage.channels.get(documentId);
						if (gone) ownerLostPush(machine.id, gone.repositoryId);
					}
					throw error;
				},
			)).channel;
		// A teammate's Planner here (a guest launch) runs as the person whose request placed it, who
		// must be able to write the document too, asked with their own live sign-in, never the
		// owner's; the owner's own access above keeps the machine to repositories they can push to.
		let requester = plannerRequester(machine.id, channel);
		if (
			pooled
			&& (requester === undefined
				|| !await machineMay(machine, "planner-credential", channel.id, requester))
		) fail("run-unknown", "Chopin no longer runs this document's Planner on this machine.");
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
		let issued = await machineRefusal(() => planners.issue(machine, channel.id, guest));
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
		await machineOf(request);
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
		let machine = await machineOf(request);
		let { document, failure } = z.object({
			document: z.string().min(1).max(2048),
			failure: z.object({
				attempts: z.number().int().min(1).max(1_000_000),
				how: z.string().max(2000),
				reason: z.string().max(2000).optional(),
				at: z.number().int().positive(),
			}).strict().optional(),
		}).strict().parse(await body(request));
		let stillHolds = async () =>
			sameToken(await machineRefusal(() => auth.machines.current(machine.id)), machine.tokenHash);
		if (!await stillHolds()) fail("machine-revoked");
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
		// Recorded only while the token it was said with is still the machine's, read right before.
		if (!await stillHolds()) fail("machine-revoked");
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
			machineLive: (machineId, tokenHash) =>
				auth.machines.current(machineId).then(
					machine => sameToken(machine, tokenHash),
					(error: unknown) => {
						if (error instanceof MachineError) return false;
						throw error;
					},
				),
		})
		: undefined;
	// What this process handed out under a machine's token ends with the machine, and with its token
	// when that is replaced (`MachineIssuer`); elsewhere, as it is next used.
	auth.machines.issuer({
		name: "connections",
		replaced: machine => {
			for (let connection of connections.machine(machine.id)) {
				if (!sameToken(machine, connection.tokenHash)) connections.revoke(connection.id);
			}
		},
		// Every way of ending a machine disconnects its connections itself (`disconnectMachine`),
		// interrupting what they run, which this would leave undone.
		ended: () => {},
	});
	auth.machines.issuer({
		name: "GitHub App tokens",
		replaced: machine => appTokens?.tokenReplaced(machine),
		ended: machineId => appTokens?.machineRevoked(machineId),
	});
	// Its database password, kept beside the token, may have been read with it: it is replaced
	// too, and the machine's next ask for its login gets the new one. A machine revoked has its
	// login turned off as it is (`Options.revoked`); one to be authorized again keeps it.
	auth.machines.issuer({
		name: "machine database login",
		replaced: async machine => {
			let stores = options.machineStores;
			if (!stores || machine.owner.kind !== "user") return;
			if (await auth.storage.machineDatabases.get(machine.id)) await stores.rotate(machine);
		},
		ended: () => {},
	});
	auth.machines.onEnded(machineId => {
		void (async () => {
			// A pool machine's launches go back in the line once their copy there ends
			// (`disconnectMachine`); someone's machine hands back what the line gave it that it hadn't
			// started, and only then ends the rest.
			if ((await auth.storage.machines.get(machineId))?.owner.kind === "pool") return;
			await poolDrained(machineId);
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
		machineMay,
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
		let machine = await machineOf(request);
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
		let machine = await machineOf(request);
		let { run } = z.object({ run: z.string().min(1).max(1024) }).strict().parse(
			await body(request),
		);
		let live = await liveRun(mcpSources, machine, run, "ai-launch");
		let expiresAt = auth.clock().getTime() + RUN_AI_LAUNCH_MS;
		let handed;
		try {
			handed = await handOut(credentials, {
				userId: live.userId,
				machineId: machine.id,
				machineTokenHash: machine.tokenHash,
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
		let machine = await machineOf(request);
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
		let minted = launch.machineToken
			? new Uint8Array(Buffer.from(launch.machineToken, "base64url"))
			: undefined;
		if (!sameToken(machine, minted)) return undefined;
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
		let machine = await machineOf(request);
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
					ownerCannotPush: ownerLostPushTo,
					machineMay,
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
		let machine = await machineOf(request);
		let owner = machineUser(machine);
		let user = owner === undefined ? undefined : await auth.storage.users.get(owner);
		return json({ id: machine.id, label: machine.label, login: user?.login ?? null });
	});
	/** `chopin unpair`: the machine revokes itself with its own token. */
	route("POST", "/api/connector/machine/revoke", async request => {
		compatible(request, auth.config.origin, recommended);
		let token = bearer(request);
		let machine = await auth.machines.revoker(token);
		if (!machine) fail("machine-revoked");
		// Revoked only while the token still is the machine's, checked in the write: one replaced since
		// it was read here revokes nothing, and disconnects nothing.
		let owner = machineUser(machine);
		let revoked = owner === undefined
			? await auth.machines.revokePool(machine.id, token).catch((error: unknown) => {
				if (error instanceof MachineCutoffError) return error;
				throw error;
			})
			: await revokeMachine(machine.id, owner, token);
		if (!revoked) fail("machine-revoked");
		await disconnectMachine(machine.id);
		if (revoked instanceof MachineCutoffError) {
			return cutoffIncomplete(revoked, "run `chopin unpair` again");
		}
		if (machine.revokedAt) fail("machine-revoked");
		return json({ revoked: true });
	});
	/**
	 * A machine that found its token may have been read asks for a new one with it, or with the one
	 * pending: the new token replaces it at its first use (`Machines.issueToken`).
	 */
	route("POST", "/api/connector/machine/token", async request => {
		compatible(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		let issued = await machineRefusal(() => auth.machines.issueToken(machine));
		if ("token" in issued) return json({ token: issued.token });
		let response = json({ error: "token-rate-limited" }, 429);
		response.headers.set("retry-after", String(Math.ceil(issued.retryAfterMs / 1000)));
		return response;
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
		let machine = await machineOf(request);
		let text = z.string().min(1).max(SANDBOX_TEXT_LIMIT);
		let said = z.object({ reason: text, fix: text.optional() }).strict().parse(await body(request));
		let reason = plainText(said.reason).slice(0, SANDBOX_TEXT_LIMIT);
		let fix = said.fix && plainText(said.fix).slice(0, SANDBOX_TEXT_LIMIT);
		if (!reason) fail("invalid-request");
		await auth.storage.machines.vmProblem(
			machine.id,
			{ reason, ...fix ? { fix } : {} },
			machine.tokenHash,
		);
		return json({ reported: true });
	});
	route("POST", "/api/connector/machine-store", async request => {
		let stores = options.machineStores;
		if (!stores) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		let { problem } = z.object({ problem: z.string().max(4_000).optional() }).strict().parse(
			await body(request),
		);
		// A machine that couldn't set up the login it was handed says why, as `chopin pair` does
		// before any connection would.
		if (problem !== undefined) {
			let reported = plainText(problem).slice(0, MACHINE_STORE_REASON_LIMIT);
			if (!reported) fail("invalid-request");
			await stores.report(machine.id, reported, machine.tokenHash);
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
			// Whom the Planner runs for: a pool machine's always has a requester.
			let userId = issued.requester ?? machineUser(machine);
			let runs = async () =>
				userId !== undefined
				&& await machineMay(machine.id, "repository-login", documentId, userId);
			if (!await runs()) {
				fail("run-unknown", "Chopin no longer runs this document's Planner on this machine.");
			}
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
					return !!document && !document.archivedAt && await runs();
				},
			};
		}
		if ("run" in asked) {
			let live = await liveRun(mcpSources, machine, asked.run, "repository-login");
			let channel = await auth.storage.channels.get(live.documentId);
			if (!channel) fail("run-unknown", "Chopin has no such run on this machine now.");
			return {
				machineId: machine.id,
				repositoryId: channel.repositoryId,
				slot: { kind: "run", documentId: live.documentId, runId: live.runId },
			};
		}
		let slot = { kind: "spare" as const, spareId: asked.spare };
		// A spare is for no document, so a pool machine, whose every launch is a document's, holds none.
		if (!await machineMay(machine, "repository-login")) {
			fail("run-unknown", "Chopin runs no spare Planner on this machine.");
		}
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
						machineMay,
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
		let machine = await machineOf(request);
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
		return machineStoreAnswer(async () => {
			let opened = "login" in asked && asked.login && launch.slot.kind === "planner"
				? await stores.bind(asked.login, { ...launch, slot: launch.slot })
				: await stores.open(launch);
			// Its machine's token replaced while it was made, the login ends, as that token's
			// issuers ended the others (`launchIssuers`).
			if (
				!sameToken(await machineRefusal(() => auth.machines.current(machine.id)), machine.tokenHash)
			) {
				await stores.end(machine.id, opened.login);
				fail("machine-revoked");
			}
			return json(opened);
		});
	});
	/** A launch's machine ends its repository login as the launch ends. */
	route("POST", "/api/connector/repository-store/end", async request => {
		let stores = options.repositoryStores;
		if (!stores) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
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
	route("GET", "/api/connector/machines", async request => {
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		let machines = await auth.machines.list(session.user.id);
		let stores = await options.machineStores?.statuses(machines.map(machine => machine.id));
		return json({
			// The server's pool, where operators run one: the size its runners are made at, which only
			// an operator changes, and what runs and waits there now per OS.
			...auth.config.operators?.size
				? {
					pool: {
						sizes: await poolSizes(),
						...await isOperator(session.user.id) ? { operator: true } : {},
						counts: poolCounts(await auth.storage.machines.pool())
							.filter(count => count.os !== "none")
							.map(({ os, runners, spares, waiting }) => ({ os, runners, spares, waiting })),
					},
				}
				: {},
			machines: await Promise.all(machines.map(async machine => ({
				id: machine.id,
				label: machine.label,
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
				// Its chopin is from before guest launches, so it takes none of the team's work
				// until its owner updates it (a Windows one takes none yet whatever its release).
				...(tooOld(machine.id) ? { guestsUpdate: true } : {}),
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
		});
	});
	/**
	 * Whether a connected machine's chopin is too old to take the team's work: none of its live
	 * connections runs a guest launch apart (P3). A Windows machine takes none yet, whatever its
	 * release (P2), so it is never told to update for that.
	 */
	function tooOld(machineId: string) {
		let live = connections.machine(machineId);
		return live.length > 0 && !live.some(value => value.about?.guests)
			&& !live.some(value => refusesGuests(value));
	}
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
		let waiting = investigations.filter(item => item.queued);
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
		poolPaired = true;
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
		// Its runner, if it is one, is gone: spent once what ran there is ended, and its document leases
		// nothing else meanwhile.
		await poolMachineLost(machine.id, "revoked");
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
		let left = copiesLeftOn(machineId);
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
	 * The documents whose work waits for a new runner, in the order the line admits them (by their
	 * item admission takes first, `PoolQueue.admissionOrder`): none open for them (no live runner, or a closing one), and their Planner on
	 * no person's machine. Each with that item, its OS, and what a spare needs to take it: the
	 * document's needs, its OS (the pool's default where it names none) and the pool's size for it.
	 */
	function runnerWaits() {
		let found = new Map<string, { item: PoolItem; os: RunnerOs; needs: string[] }>();
		for (let item of poolQueue.admissionOrder()) {
			if (found.has(item.documentId)) continue;
			let open = liveRunner(runnerKey(item.documentId, item.userId));
			if (open && !closing(open) || plannerOnPersonal(item.documentId)) continue;
			let os = osOf(item.needs);
			let needs = [...needsOnPool(item.needs), sizeLabel(poolCores[os])].toSorted();
			found.set(item.documentId, { item, os, needs });
		}
		return [...found.values()];
	}
	/** Pool machines whose labels don't say what they are, already logged as a deploy error. */
	let osless = new Set<string>();
	/**
	 * The OS a pool machine runs, as its labels say (`poolLabels`). `none` only for one stored before
	 * its pairing and connections were refused without them, logged once as its deploy's error: the
	 * pool's demand shows such a machine apart, and places nothing on it.
	 */
	function poolOs(machine: StoredMachine): "linux" | "windows" | "none" {
		let found = poolLabels(machine.capabilities);
		if (found.ok) return found.labels.os;
		if (!osless.has(machine.id)) {
			osless.add(machine.id);
			console.error(`chopin: pool machine ${machine.id}'s labels are wrong: ${found.problem}`);
		}
		return "none";
	}
	/**
	 * Refuses a pool machine whose labels don't say what it is (`poolLabels`), as its pairing or a
	 * connection of it asks, with what is missing or wrong: stored, it could only wait unplaced.
	 */
	function poolLabelsSaid(capabilities: readonly string[] | undefined) {
		let found = poolLabels(capabilities);
		if (!found.ok) fail("pool-labels-invalid", found.problem);
	}
	/**
	 * The pool now, per OS: its runners (leased, not yet spent), its spares (connected, taking work,
	 * neither leased nor spent), its spent VMs, the VMs paired but not connected since, and the
	 * documents whose work waits for a runner of that OS (none open for them). Linux and Windows
	 * always, then `none` for machines that report no OS.
	 */
	function poolCounts(machines: readonly StoredMachine[]) {
		let counts = new Map(
			(["linux", "windows", "none"] as const).map(os => [os, {
				os,
				runners: 0,
				spares: 0,
				spent: 0,
				pairing: 0,
				waiting: 0,
			}]),
		);
		for (let machine of machines) {
			let count = counts.get(poolOs(machine))!;
			let connected = connections.machine(machine.id).length > 0;
			if (machine.spentAt || spentMachine(machine.id)) count.spent++;
			else if (machine.lease || runnerDocument(runnerOf(machine.id))) count.runners++;
			else if (connected) {
				// One that reports no OS or no size stands under `none`, where the deploy sees it.
				if (count.os === "none" || spareNow(machine)) count.spares++;
			} else if (machine.lastSeenAt.getTime() <= machine.createdAt.getTime()) count.pairing++;
		}
		for (let { os } of runnerWaits()) counts.get(os)!.waiting++;
		let all = [...counts.values()];
		return all.filter(count =>
			count.os !== "none" || count.runners || count.spares || count.spent || count.pairing
		);
	}
	/**
	 * Whether a pool machine is a spare a document could lease now: connected and taking work (no
	 * drain marked, nor its connector draining), neither leased nor spent, and made at its OS's size.
	 */
	function spareNow(machine: StoredMachine) {
		let os = poolOs(machine);
		return os !== "none" && spare(runnerOf(machine.id)) && !machine.lease && !machine.spentAt
			&& !machine.drainingAt && !connections.drained(machine.id)
			// Its newest connection, as the line reads it (`lineTakes`): one its connector drains takes
			// nothing.
			&& [connections.newest(machine.id)].some(value =>
				!!value && !value.about?.draining
				&& madeAt(value.about?.capabilities, os, poolCores[os])
			);
	}
	/** Whether a person is one of CHOPIN_OPERATORS, as the users who signed in here hold them. */
	async function isOperator(userId: string) {
		let logins = auth.config.operators;
		if (!logins?.size) return false;
		return (await auth.storage.users.byLogins([...logins])).some(user => user.id === userId);
	}
	/**
	 * The scaler, or an operator, marks a pool machine draining: nothing new is placed there,
	 * running launches finish, and its idle Planners move off. The mark outlives a restart.
	 */
	route("POST", "/api/pool/machines/:id/drain", async (request, params) => {
		await scalerOrOperator(request);
		// Under the line's lock, as a lease is written: a document's runner is never drained, as its
		// document's work would then wait for it until it closes (`machine-leased`); a spare or a spent VM is.
		let found = await connections.locked("pool", async () => {
			// What ended, or a runner since lost or released, settles first.
			await settlePool();
			if ((await auth.storage.machines.get(params.id))?.owner.kind !== "pool") return false;
			// Its runner decides; the mark is stored before it is taken as so.
			let effects = await runnerEvent(params.id, { type: "drain-requested" });
			if (answerOf(effects)?.error === "machine-leased") fail("machine-leased");
			return effects !== false;
		});
		if (!found) fail("not-found");
		await poolDrained(params.id);
		connections.wakePool();
		// A spare drained is no VM coming for what waits.
		await runnersMoved();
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
		// Under the line's lock, as a drain: its runner hears it first, and the mark goes only where
		// it takes work again, a spare made at its OS's size; any other stays drained.
		let found = await connections.locked("pool", async () => {
			await settlePool();
			let machine = await auth.storage.machines.get(params.id);
			if (!machine || machine.owner.kind !== "pool" || machine.revokedAt) return false;
			let os = poolOs(machine);
			// Its runner decides; the mark's end is stored before it is taken as so.
			return await runnerEvent(params.id, {
				type: "undrain-requested",
				currentSize: os !== "none" && madeAt(machine.capabilities, os, poolCores[os]),
			}) !== false;
		});
		if (!found) fail("not-found");
		connections.wakePool();
		// A spare taking work again is a VM coming for what waits.
		await runnersMoved();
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
				// Its runner decides: never a document's runner, nor one whose spend isn't done
				// (`machine-leased`), nor one not drained.
				let answer = answerOf(await runnerEvent(params.id, { type: "retire-requested", draining }));
				if (answer?.error === "machine-leased") fail("machine-leased");
				let running = await poolHeld(params.id);
				if (answer?.status !== 204 || running.planners || running.runs) {
					return { draining, running };
				}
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
			let spent = spentMachine(machine.id) || !!machine.spentAt;
			let leased = !!runnerDocument(runnerOf(machine.id)) || !!machine.lease;
			return {
				id: machine.id,
				label: machine.label,
				...(machine.resourceId ? { resourceId: machine.resourceId } : {}),
				connected,
				draining,
				leased,
				closing: leased && !spent && closing(machine.id),
				spent,
				spare: spareNow(machine),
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
			count: number;
			oldestWaitMs: number;
			reason: "no-room" | "no-capable-connected";
		}>();
		// Each document that needs a new runner (none, or a closing one) and that no spare takes now,
		// in the order they lease: a spare one document takes is no spare for the next.
		let taken = new Set<string>();
		for (let { item, needs } of runnerWaits()) {
			let capable = shown.filter(machine =>
				machine.spare && !taken.has(machine.id) && !lacking(machine.capabilities, needs).length
			);
			let spare = capable.find(machine =>
				poolRoom(machine.id, item, poolQueue.admittedTo(machine.id))
			);
			if (spare) {
				taken.add(spare.id);
				continue;
			}
			let reason = capable.length ? "no-room" as const : "no-capable-connected" as const;
			let key = `${needs.join(",")}\n${reason}`;
			let group = groups.get(key) ?? { needs, count: 0, oldestWaitMs: 0, reason };
			group.count++;
			group.oldestWaitMs = Math.max(group.oldestWaitMs, now - item.at);
			groups.set(key, group);
		}
		return json({
			at: now,
			machines: shown.map(({ spare: _, ...machine }) => machine),
			unplaceable: [...groups.values()],
			queued: poolQueue.waiting().length,
			sizes: { ...poolCores },
			counts: poolCounts(machines),
		});
	});
	/** The size new pool VMs of each OS are made at, in cores. */
	async function poolSizes() {
		await readPoolRunners();
		return { ...poolCores };
	}
	/**
	 * An operator sets the size new pool VMs of an OS are made at, in cores: Linux 2 to 32, Windows 4
	 * to 32, each a step of its ladder. Runners keep the size they were made at until they're spent.
	 */
	route("PUT", "/api/pool/sizes", async request => {
		let who = await operator(request);
		let asked = z.object({
			linux: z.number().int().refine(cores => isRunnerCores("linux", cores)).optional(),
			windows: z.number().int().refine(cores => isRunnerCores("windows", cores)).optional(),
		}).strict().parse(await body(request));
		await readPoolRunners();
		for (let os of ["linux", "windows"] as const) {
			let cores = asked[os];
			if (cores === undefined) continue;
			await auth.storage.pool.setSize(os, cores, who.id, auth.clock());
			// Spares made at another size take nothing from now; runners keep theirs until spent.
			poolCores[os] = cores;
		}
		connections.wakePool();
		// Spares of another size are no VMs coming for what waits.
		await runnersMoved();
		return json({ ...poolCores });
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
	 * Where a document's work runs, as a person sees it beside the document, read-only: what it needs
	 * of a machine, who runs its Planner and where (`plannerState`), and the person's own machines,
	 * by which a page names one of them ("your machine"). Nobody chooses: the line places it.
	 */
	async function placement(userId: string, channel: ChannelRecord) {
		let own = await auth.machines.list(userId);
		return {
			needs: channel.needs ?? [],
			planner: await plannerState(userId, channel, own),
			// The person's own machines, so the one a Planner of theirs runs on is drawn as it stands.
			machines: own.map(machine => {
				let live = connections.machine(machine.id);
				return {
					id: machine.id,
					label: machine.label,
					connected: live.some(value => serves(value, channel.repositoryId)) || backed(machine.id),
					reauthorize: !!machine.reauthorizeAt,
					createdAt: machine.createdAt.getTime(),
					lastSeenAt: machine.lastSeenAt.getTime(),
					version: live.find(value => value.version)?.version ?? null,
					...described(live),
					// An offline machine keeps its server or computer icon.
					service: live.length
						? live.some(value => value.about?.service)
						: !!connections.about(machine.id)?.service,
				};
			}),
		};
	}
	/**
	 * Who runs the document's Planner, as a person sees it, or null when Chopin does not run Planners
	 * on machines: `held` by another account (named), `attached` through the person's own account
	 * (with which of their machines, if one), `disconnected` when that account's Planner dropped with
	 * its work kept for it, `starting` while the machine the line placed it on has yet to attach,
	 * `waiting` while it waits in the line for a machine, else `none`. The machine is named by its
	 * id where it is the person's own, else by its label and its owner's login, or as the pool.
	 */
	async function plannerState(userId: string, channel: ChannelRecord, own: Array<{ id: string }>) {
		if (!options.planners || !auth.machines.durable) return null;
		let mine = (id: string | undefined) => !!id && own.some(value => value.id === id);
		/**
		 * The machine as the person sees it: theirs by id, else by its label and its owner's login,
		 * or as the pool.
		 */
		let host = async (machineId: string | undefined) => {
			if (!machineId) return { machine: null };
			if (mine(machineId)) return { machine: machineId };
			let machine = await auth.storage.machines.get(machineId);
			if (!machine) return { machine: null };
			if (machine.owner.kind === "pool") {
				return { machine: null, label: POOL_LOGIN, pool: true as const };
			}
			let owner = machineUser(machine);
			let login = owner === undefined ? undefined : (await auth.storage.users.get(owner))?.login;
			return { machine: null, label: machine.label, ...(login ? { owner: login } : {}) };
		};
		let holder = options.attachments?.()?.holding(channel.id);
		if (holder && holder.userId !== userId) {
			return { state: "held" as const, login: holder.login, ...await host(holder.machineId) };
		}
		if (holder?.attached) {
			return { state: "attached" as const, login: holder.login, ...await host(holder.machineId) };
		}
		if (holder?.disconnected) {
			return {
				state: "disconnected" as const,
				login: holder.login,
				...await host(holder.machineId),
			};
		}
		let starting = await plannerStarting(channel.id);
		// One that can't start on the pool says so where it is placed, never that it waits.
		if (starting?.machineId === POOL_CHOICE && starting.failure) {
			return {
				state: "starting" as const,
				login: null,
				machine: null,
				label: POOL_LOGIN,
				pool: true as const,
			};
		}
		if (starting?.machineId === POOL_CHOICE) {
			return {
				state: "waiting" as const,
				login: null,
				machine: null,
				...(starting.waiting ? { place: starting.waiting } : {}),
			};
		}
		if (starting) {
			return {
				state: "starting" as const,
				login: mine(starting.machineId) ? null : starting.login,
				...await host(starting.machineId),
			};
		}
		return { state: "none" as const, login: null, machine: null };
	}
	/** Where a document's work runs, read-only. */
	route("GET", "/api/documents/:id/machine", async (request, params) => {
		let { session, channel } = await access(
			await auth.sessions.authenticate(request),
			params.id,
			false,
		);
		return json(await placement(session.user.id, channel));
	});
	/**
	 * A writer sets the capability labels a document needs of a machine that takes a teammate's or
	 * pool launch of it, such as os:windows or tool:verus; an empty list needs none. With `{ os }`
	 * instead, as the composer's OS menu sends, only its OS changes and the rest are kept.
	 */
	route("PUT", "/api/documents/:id/needs", async (request, params) => {
		let { channel } = await access(await auth.sessions.authenticate(request), params.id, true);
		let asked = z.union([
			z.object({ needs: z.array(z.string().max(100)).max(64) }).strict(),
			z.object({ os: z.enum(["linux", "windows"]) }).strict(),
		]).parse(await body(request));
		let saved = await auth.storage.channels.setNeeds({
			id: channel.id,
			needs: checkedNeeds("needs" in asked ? asked.needs : withOs(channel.needs ?? [], asked.os)),
		});
		if (saved.changed) await needsChanged(saved.channel);
		return json({ needs: saved.channel.needs ?? [] });
	});
	/**
	 * A document's needs changed: what of it waits in the pool's line needs them, its machines poll
	 * again, so a Planner on one that no longer has them moves, and what its people are told of its
	 * Planner may have changed. Its runner hears it before this returns: one that no longer has what
	 * the document needs closes, so no turn asked after starts there.
	 */
	async function needsChanged(channel: ChannelRecord) {
		// What of it waits in the line needs them from now on (a pool machine adding its default OS).
		poolQueue.renew(channel.id, channel.needs ?? []);
		connections.wake(channel.repositoryId);
		options.plannerStatus?.(channel.id);
		options.runnerChanged?.(channel.id);
		await connections.locked("pool", () => settlePool()).catch(error =>
			console.error("chopin: could not settle a document's runner -", error)
		);
	}
	/**
	 * Where this server runs a pool (it has operators), a document's runner as its people see it: the
	 * OS it runs (Windows when the document's needs ask for it, else the pool's default), and how far
	 * the runner its next launch will use has come (`phase`), none while the document has no work on
	 * the pool and no runner:
	 * - `ready`: its open runner, where a launch of it has started;
	 * - `connecting`: its open runner is connected, and its first launch there is being prepared;
	 * - `starting`: its open runner is coming back, or it waits for a runner at a place no later than
	 *   the VMs coming for its OS: paired but not yet connected, or connected spares of its size;
	 * - `waiting`: no VM is coming for it yet; `position` is its place among the documents waiting
	 *   for a runner of its OS, from 1.
	 * None without a pool.
	 */
	async function runnerStatus(documentId: string): Promise<
		| {
			os: "linux" | "windows";
			phase?: "waiting" | "starting" | "connecting" | "ready";
			position?: number;
			reason?: "no-machine-for-os";
		}
		| undefined
	> {
		if (!auth.config.operators?.size) return undefined;
		let channel = await auth.storage.channels.get(documentId);
		if (!channel) return undefined;
		let os = osOf(channel.needs);
		await readPoolRunners();
		let open = [...runners()].find(([machineId, state]) =>
			runnerDocument(state) === documentId && !closing(machineId)
		)?.[0];
		// Its Planner attached there, or a run of it started there, is a launch of it started, said as
		// soon as it is, before a settle tells its runner.
		let holder = options.attachments?.()?.holding(documentId);
		let started = !!open && (launched(runnerOf(open))
			|| holder?.machineId === open && holder.attached || await runStarted(open));
		let waits = runnerWaits().filter(value => value.os === os);
		let place = waits.findIndex(value => value.item.documentId === documentId);
		let item = waits[place]?.item;
		// Coming for it: VMs of its OS and size paired but not yet connected, and spares connected and
		// not yet leased that the line would let take its work were it first (`PoolQueue.considers`),
		// so a VM that connects ahead of its lease keeps it starting, and one that would refuse it
		// never does.
		let machines = open || !item ? [] : await auth.storage.machines.pool();
		// Whether the App reads its repository for a build's requester, as a spare asks before it takes
		// one, is asked now, so what is coming never depends on what happens to be known.
		if (item?.kind === "run" && machines.length) {
			await appReaches(item.userId, {
				id: channel.repositoryId,
				owner: channel.repositoryOwner,
				name: channel.repositoryName,
			});
		}
		let coming = machines.filter(machine =>
			poolOs(machine) === os && (
				spareNow(machine)
					? !!item && poolQueue.considers(machine.id, item)
					: !connections.machine(machine.id).length && !machine.lease && !machine.drainingAt
						&& unspent(machine)
						&& machine.lastSeenAt.getTime() <= machine.createdAt.getTime()
						&& madeAt(machine.capabilities, os, poolCores[os])
						&& !!item && !lacking(machine.capabilities, needsOnPool(item.needs)).length
			)
		).length;
		let phase = runnerPhase(
			!!open,
			started,
			!!open && connections.machine(open).length > 0,
			place,
			coming,
		);
		if (phase === "none") return { os };
		if (phase !== "waiting") return { os, phase };
		// Unschedulable, not silent: the pool has no VM of its OS at all, not even one being made.
		let none = !machines.some(machine =>
			poolOs(machine) === os && !machine.drainingAt && unspent(machine)
		);
		return {
			os,
			phase,
			position: runnerPosition(phase, place),
			...(none ? { reason: "no-machine-for-os" as const } : {}),
		};
	}
	/**
	 * Whether a document's attached Planner is on a runner that starts nothing new there now, Planner
	 * turns included (`closingAt`): it closes, or is gone, or its life is up, or it no longer has what
	 * the document needs, whether or not a settle has told it yet. A turn asked then waits for the
	 * document's next runner. Answered once storage's runners are read; its runner then hears all
	 * that, and the turn asked, so a Planner idle with its turn saved stops there.
	 */
	async function runnerTurnHeld(documentId: string): Promise<boolean> {
		await readPoolRunners();
		let machineId = options.attachments?.()?.holding(documentId)?.machineId;
		if (machineId === undefined || runnerDocument(runnerOf(machineId)) !== documentId) return false;
		let covered = await runnerCovers(machineId, documentId);
		// On the runner as it is once that is known.
		let state = runnerOf(machineId);
		if (
			runnerDocument(state) !== documentId || !closingAt(state, auth.clock().getTime(), covered)
		) return false;
		// Its runner hears what its Planner did since the last settle before it closes, so a turn under
		// way, or one not saved, is kept to its save bound; then the turn asked.
		void connections.locked("pool", async () => {
			await settlePool();
			await runnerEvent(machineId, { type: "turn-asked" });
		}).catch(error => console.error("chopin: could not hold a turn on a closing runner -", error));
		return true;
	}
	/**
	 * The pool runner a document's attached Planner runs on, if it runs on its document's runner.
	 */
	function attachedRunner(documentId: string): string | undefined {
		let machineId = options.attachments?.()?.holding(documentId)?.machineId;
		if (machineId === undefined || !isPoolMachine(machineId)) return undefined;
		return runnerDocument(runnerOf(machineId)) === documentId ? machineId : undefined;
	}
	/**
	 * Before a turn starts on a document's attached Planner, on its runner: one step of the runner,
	 * under the line's lock, decides it (`turn-begin`). `held` where the runner starts nothing new now;
	 * else the runner counts it as running from then, so a close that comes before it is sent keeps
	 * it to its end. Its start is then stored, after every change of the record asked before, so a
	 * restart in the middle of it, or before its client says it saved, never reads a saved state from
	 * before it: `unrecorded`, and the turn doesn't start, where storage can't. A turn of the
	 * Planner's own begins its next turn; a background job's only makes its files unsaved.
	 */
	async function runnerTurnStart(
		documentId: string,
		start: TurnStart,
	): Promise<"held" | "unrecorded" | undefined> {
		await readPoolRunners();
		let begun = await connections.locked("pool", async () => {
			let machineId = attachedRunner(documentId);
			if (machineId === undefined) return undefined;
			return { machineId, effects: await runnerEvent(machineId, { type: "turn-begin" }) };
		});
		if (!begun) return undefined;
		if (!begun.effects) return "unrecorded";
		if (begun.effects.some(effect => effect.type === "hold-turn")) return "held";
		let { machineId } = begun;
		let recorded = await plannerRecord(
			machineId,
			start.kind === "planner"
				? from => ({ n: (from?.n ?? 0) + 1, turn: start.turn, jobs: from?.jobs ?? {} })
				// A job's files are unsaved from its start: the Planner is, until the job says they are saved.
				: from => ({
					...from ?? { n: 0 },
					jobs: { ...from?.jobs, [start.session]: start.turn },
				}),
		).catch(error => {
			console.error("chopin: could not record a pool runner's turn starting -", error);
			return false;
		});
		return recorded ? undefined : "unrecorded";
	}
	/**
	 * A document's attached Planner's client said whether its last turn, `turn`, is saved
	 * (`flushed`): on its runner, kept only while `turn` is the turn begun last there, by its id,
	 * after every change of its record asked before, so a word of an older turn changes nothing,
	 * whenever it comes. It is kept while a background job's files aren't known saved, though the
	 * Planner isn't saved till they are. Its runner hears it once stored; one not stored stays not
	 * known.
	 */
	async function runnerFlushed(documentId: string, turn: PlannerTurnId, flushed: boolean) {
		await plannerSaid(
			documentId,
			from => from?.turn === turn ? { ...from, saved: flushed } : undefined,
		);
	}
	/**
	 * A background job's client said whether its files, as its turn `turn` in `session` left them,
	 * are saved (`flushed`): only its own word on the turn it began last there makes them so. Once
	 * the last of them is, the Planner is saved where its own last turn is.
	 */
	async function runnerJobFlushed(
		documentId: string,
		session: string,
		turn: string,
		flushed: boolean,
	) {
		await plannerSaid(documentId, from => {
			if (from?.jobs[session] !== turn) return undefined;
			if (!flushed) return from;
			let { [session]: _saved, ...jobs } = from.jobs;
			return { ...from, jobs };
		});
	}
	/**
	 * What a client said of its files, on the document's runner, as `change` makes the runner's
	 * Planner record of it (none: of nothing that runs there now). Its runner hears it once stored:
	 * where the record now says the Planner is saved (its own last turn, and no job's files
	 * pending), that it is saved, whatever its link can say (one whose Planner ran no turn of its own
	 * since it was placed says nothing). So a closing runner whose Planner waited only on this stops
	 * now, not at its next tick, and never with a note that it dropped files it hadn't saved.
	 */
	async function plannerSaid(
		documentId: string,
		change: (from: PlannerTurnRecord | undefined) => PlannerTurnRecord | undefined,
	) {
		let machineId = runnerStates ? attachedRunner(documentId) : undefined;
		if (machineId === undefined) return;
		let recorded = await plannerRecord(machineId, change).catch(error => {
			console.error("chopin: could not record whether a pool runner's Planner saved -", error);
			return undefined;
		});
		if (recorded === false) {
			console.info(`chopin: pool machine ${machineId}'s word of an older turn was not kept`);
		}
		if (!recorded) return;
		await connections.locked("pool", async () => {
			let record = plannerTurns.get(machineId);
			let saved = record?.saved === true && Object.keys(record.jobs).length === 0;
			await runnerEvent(machineId, saved ? { type: "saved", flushed: true } : { type: "tick" });
		}).catch(error =>
			console.error("chopin: could not tell a pool runner its Planner saved -", error)
		);
	}
	/**
	 * What a link attaching from `machineId` for a document's Planner takes as what it ran there
	 * (`AttachOutcome.saving`): on the document's runner, the turn begun last there and whether its
	 * client said it is saved, and the background jobs whose files aren't known saved, as storage
	 * has them, so what it says of them on this link, after a restart or a reconnect, is heard. None
	 * where it runs nothing of the document's runner.
	 */
	async function runnerSaving(documentId: string, machineId: string) {
		await readPoolRunners();
		if (!isPoolMachine(machineId) || runnerDocument(runnerOf(machineId)) !== documentId) {
			return undefined;
		}
		let last = plannerTurns.get(machineId);
		if (!last) return undefined;
		return {
			...(last.turn === undefined
				? {}
				: {
					lastTurn: {
						turn: last.turn,
						...(last.saved === undefined ? {} : { flushed: last.saved }),
					},
				}),
			...(Object.keys(last.jobs).length ? { jobs: { ...last.jobs } } : {}),
		};
	}
	/**
	 * What storage has of each pool runner's Planner (`PlannerTurnRecord`). Read back with the runners
	 * (`readPoolRunners`); changed only by `plannerRecord`, once storage has the change.
	 */
	let plannerTurns = new Map<string, PlannerTurnRecord>();
	/** Each pool runner's Planner record's changes, one after another, in the order they were asked. */
	let plannerWrites = new Map<string, Promise<unknown>>();
	/**
	 * Changes a runner's Planner record, after every change of it asked before: `change` decides, from
	 * the record as storage has it then, what it becomes (none, or the record itself: nothing). It is
	 * written whole, only while storage's turn number is still the one it was decided from, and the
	 * record here changes only once storage took it. True where it changed; false where `change`
	 * decided nothing or storage refused it; throws what storage throws, the record unchanged.
	 */
	function plannerRecord(
		machineId: string,
		change: (from: PlannerTurnRecord | undefined) => PlannerTurnRecord | undefined,
	): Promise<boolean> {
		let done = (plannerWrites.get(machineId) ?? Promise.resolve()).then(async () => {
			let from = plannerTurns.get(machineId);
			let to = change(from);
			if (!to) return false;
			if (to === from) return true;
			let written = await auth.storage.machines.plannerRecord(machineId, {
				plannerTurn: to.n,
				...(to.turn === undefined ? {} : { plannerTurnId: to.turn }),
				...(to.saved === undefined ? {} : { plannerSaved: to.saved }),
				...(Object.keys(to.jobs).length ? { plannerJobs: to.jobs } : {}),
			}, from?.n);
			if (!written) return false;
			plannerTurns.set(machineId, to);
			return true;
		});
		plannerWrites.set(machineId, done.catch(() => {}));
		return done;
	}
	/**
	 * Whether a runner still has what its document needs of a pool machine, as its connector last
	 * said (or storage, while it is away); not for a document gone.
	 */
	async function runnerCovers(machineId: string, documentId: string) {
		let channel = await auth.storage.channels.get(documentId);
		let capabilities = connections.newest(machineId)?.about?.capabilities
			?? (await auth.storage.machines.get(machineId))?.capabilities;
		return !!channel && !(capabilities && lacking(capabilities, needsOnPool(channel.needs)).length);
	}
	/** A pool machine's runner as this process holds it now, for the credential gate. */
	function runnerState(machineId: string): RunnerState {
		return runnerOf(machineId);
	}
	/**
	 * What every document waiting for a runner, or with one, may now be told of it: their places in
	 * line move as the documents ahead of them are placed.
	 */
	async function runnersMoved() {
		await readPoolRunners();
		let documents = new Set(poolQueue.waiting().map(item => item.documentId));
		for (let state of runners().values()) {
			let document = runnerDocument(state);
			if (document) documents.add(document);
		}
		for (let documentId of documents) options.runnerChanged?.(documentId);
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
		// It waits in the line until a machine admits it: a new attempt anew, wherever an earlier
		// attempt of it was admitted.
		if (connection === poolPlace) {
			poolQueue.release(result.id);
			poolQueue.enqueue({
				id: result.id,
				kind: "run",
				userId: session.user.id,
				documentId: params.id,
				repositoryId: channel.repositoryId,
				at: auth.clock().getTime(),
				needs: channel.needs ?? [],
				alone: true,
			});
			options.runnerChanged?.(params.id);
			// A machine with room takes it now, as its next poll would.
			await admitNow();
			return json(publicInvestigation(await service.store.get(result.id) ?? result));
		}
		connections.use(params.id, connection.id);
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
		// What the line gave it and it hadn't started goes back in the line; a pool machine's started
		// launches end as lost too.
		await (pooled ? poolMachineLost : poolDrained)(machineId);
		await stopPlanners(
			machineId,
			label =>
				`${label} was disconnected from Chopin, so it stopped running this document's Planner.`,
		);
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
	 * The limits a connection was last told its machine's agents run under, so a poll that would wait
	 * answers at once when they changed since. `told` records them and gives the field an answer
	 * carries them in: none while there are none, which a connector reads as its host's defaults.
	 */
	let limitsTold = new WeakMap<Connection, string>();
	function told(connection: Connection, machine: StoredMachine): { resources?: ResourceLimits } {
		let limits = limitsOf(connection, machine);
		limitsTold.set(connection, JSON.stringify(limits));
		return Object.keys(limits).length ? { resources: limits } : {};
	}
	function untold(connection: Connection, machine: StoredMachine) {
		// One told nothing yet runs its agents under the defaults.
		return (limitsTold.get(connection) ?? "{}") !== JSON.stringify(limitsOf(connection, machine));
	}
	/**
	 * The limits a machine's agents run under: a pool machine's, those of the size its connection
	 * says it was made at (`poolLimits`), the same on every host it may land on; a person's, those
	 * they saved, `{}` while none are.
	 */
	function limitsOf(connection: Connection, machine: StoredMachine): ResourceLimits {
		if (!isPool(connection)) return savedLimits(machine);
		return poolLimits(connection.about?.capabilities ?? machine.capabilities) ?? {};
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
			await auth.storage.machines.reportResources(
				connection.machineId,
				report,
				connection.tokenHash,
			);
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
		let own = request.headers.get(CONNECTOR_DRAINING_HEADER) === "1";
		connections.ownDraining(connection.id, own);
		let draining = own || connections.drained(connection.machineId);
		if (draining === !!connection.about?.draining) return;
		await connections.admitting(connection.machineId, async () => {
			let { draining: _was, ...about } = connection.about ?? {};
			connection.about = draining ? { ...about, draining: true } : about;
			connections.resized(connection.id);
		});
		// A pool machine that starts draining hands back to the pool what it hasn't started.
		// What the line gave it that it hasn't started goes back for another machine, whoever's it is.
		if (draining) await poolDrained(connection.machineId);
	}
	async function disconnect(connection: Connection) {
		connections.revoke(connection.id);
		let gone = !connections.machine(connection.machineId).length;
		// A pool machine's work is the pool's: once the machine has no connection left it goes back in
		// line, or ends as lost (`poolMachineLost`), each only once its copy there is ended.
		if (isPool(connection)) {
			if (gone) await poolMachineLost(connection.machineId);
			return;
		}
		// What the line gave someone's machine that it hadn't started goes back in the line for
		// another; what it was running ends.
		if (gone) await poolDrained(connection.machineId);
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
		// Opened with a machine token replaced since, as another process that replaced it may not have
		// told this one: it ends, and the connector registers again with the token it has.
		if (!sameToken(machine, found.connection.tokenHash)) {
			connections.revoke(found.connection.id);
			fail("connection-unavailable");
		}
		let caller = await machineCaller(machine);
		let refused = async (error: unknown, repositoryId?: string): Promise<never> => {
			if (error instanceof ExperimentError && error.code.startsWith("machine-")) {
				await disconnectMachine(machine.id, error.code);
			}
			if (
				repositoryId && error instanceof ExperimentError && error.code === "repository-forbidden"
			) ownerLostPush(machine.id, repositoryId);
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
			let documentId = found.grant.run.documentId;
			await target(caller, found.connection, documentId)
				.catch(async error =>
					refused(error, (await auth.storage.channels.get(documentId))?.repositoryId)
				);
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
	 *
	 * Work asked for in the line (`poolPlace`) may run on any machine that takes it, so it starts
	 * from GitHub, read as the requester with the App's reader. Without the App, or where it can't
	 * read the repository, it starts as it would on the requester's own connected machine, and only
	 * their own machines take it (`appReaches`).
	 */
	async function sourceFor(
		connection: Connection,
		documentId: string,
		plan?: PlanSource,
		requester = connection.owner,
	): Promise<Source> {
		let channel = await auth.storage.channels.get(documentId);
		if (!channel) fail("not-found");
		if (connection === poolPlace) {
			// Of their own, one with a checkout of the repository first.
			let mine = connections.list(channel.repositoryId, requester);
			let own = mine.find(value => !!checkoutOf(value, channel.repositoryId)) ?? mine[0];
			if (!own) return sourceAs(connection, channel, plan, requester);
			if (options.app) {
				try {
					return await sourceAs(connection, channel, plan, requester);
				} catch (error) {
					if (!(error instanceof ExperimentError) || error.code !== "repository-forbidden") {
						throw error;
					}
				}
			}
			return sourceAs(own, channel, plan, requester);
		}
		return sourceAs(connection, channel, plan, requester);
	}
	async function sourceAs(
		connection: Connection,
		channel: ChannelRecord,
		plan: PlanSource | undefined,
		requester: string,
	): Promise<Source> {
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
						+ `${found.fullName} on GitHub. Push it, or rebuild the plan.`,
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
				await connections.locked("pool", () => adoptReported(connection.machineId, running));
				let changed = async (): Promise<PlannerControl | undefined> => {
					// A pool machine takes what it can from the pool's line, the Planners it asks for
					// placed as it asks.
					await admitPool(connection);
					let planners = await plannerDocuments(connection);
					if (await admitPool(connection)) planners = await plannerDocuments(connection);
					// Checked again just before it answers, and before anything is taken as told: a token
					// replaced meanwhile gets no answer, and what it would have been told waits for the next.
					({ machine } = await connector(token));
					let told = toldUrls.get(connection.id) ?? new Map<string, string>();
					toldUrls.set(connection.id, told);
					// A document renamed since this connection was told about it is a change too.
					let moved = planners.some(value =>
						told.has(value.id) && told.get(value.id) !== value.url
					);
					for (let value of planners) if (!told.has(value.id)) told.set(value.id, value.url);
					let asked = takeRetries(connection.machineId, new Set(planners.map(value => value.id)));
					let retry = asked.length ? { retry: asked } : {};
					let listed = new Set(planners.map(value => value.id));
					// Why each it no longer lists stopped, and which yielded, are told until they are, even
					// when the lists agree: a connector whose backend left by itself already leaves it out.
					let reasons = stopReasons.get(connection.machineId);
					let yielding = yieldedOn.get(connection.machineId);
					// One placed here again since it stopped or yielded runs here as any other: nothing to
					// tell, then or should it stop later for no reason of its own.
					for (let id of listed) {
						yielding?.delete(id);
						reasons?.delete(id);
					}
					let untoldStop = [...reasons?.keys() ?? []].some(id => !listed.has(id));
					let untoldYield = [...yielding ?? []].some(id => !listed.has(id));
					if (
						!moved && !untoldStop && !untoldYield && planners.length === running.size
						&& planners.every(value => running.has(value.id))
					) {
						return asked.length ? { kind: "planners", planners, ...retry } : undefined;
					}
					toldUrls.set(connection.id, new Map(planners.map(value => [value.id, value.url])));
					let stopped: Record<string, string> = {};
					for (let [id, reason] of reasons ?? []) if (!listed.has(id)) stopped[id] = reason;
					let yielded = [...yielding ?? []].filter(id => !listed.has(id));
					// Told only by an answer that goes out: a poll its connector gave up on, as one whose
					// backend just left by itself does, leaves them for the next.
					if (!request.signal.aborted) {
						for (let id of Object.keys(stopped)) reasons!.delete(id);
						for (let id of yielded) yielding!.delete(id);
					}
					return {
						kind: "planners",
						planners,
						...Object.keys(stopped).length ? { stopped } : {},
						...yielded.length ? { yielded } : {},
						...retry,
					};
				};
				// Limits saved since this connection's last answer are an answer of their own.
				let control = await changed();
				if (!control && !untold(connection, machine)) {
					await connections.wait(connection, request.signal, wakes);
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
					// A machine that drains starts nothing new. What the line gave it, oldest first, while
					// it may still take it.
					if (connection.about?.draining) return;
					let waiting = (await work(connection, ["queued"])).toSorted((a, b) =>
						a.createdAt - b.createdAt
					);
					for (let item of waiting) {
						if (await mayTake(connection, requesterOf(item), item.documentId)) {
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
				// Checked again just before it answers: a token replaced meanwhile gets no work.
				({ machine } = await connector(token));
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
						if (gone) ownerLostPush(connection.machineId, gone.repositoryId);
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
				// Checked again just before it answers: a token replaced meanwhile gets no work.
				await connector(token);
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
								"This machine no longer takes your work. Run it again for another machine to take it.",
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
								// Whoever asked for the run: a pool machine is nobody's.
								uploadedBy: current.requester,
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
	/** When the log last named documents waiting long for a runner. */
	let unplaceableLogged = 0;
	/**
	 * Once each `POOL_UNPLACEABLE_LOG_MS`, the log names the documents that have waited that long for
	 * a runner, by OS and what a spare needs, so an operator sees a pool too small (its scaler says
	 * when its ceiling holds them back).
	 */
	function logUnplaceable() {
		let now = auth.clock().getTime();
		if (now - unplaceableLogged < POOL_UNPLACEABLE_LOG_MS) return;
		let long = runnerWaits().filter(value => now - value.item.at >= POOL_UNPLACEABLE_LOG_MS);
		if (!long.length) return;
		unplaceableLogged = now;
		for (let { item, os, needs } of long) {
			console.warn(
				`chopin: document ${item.documentId} has waited ${
					Math.round((now - item.at) / 60_000)
				} minutes for a ${os} runner with ${needs.join(", ")}`,
			);
		}
	}
	async function sweep() {
		connections.sweep();
		// A run that ended without a word here, as one its machine never came back for, has its
		// GitHub tokens revoked too, whatever the rest of the sweep meets.
		await appTokens?.check();
		announceStalled();
		await plannersIdle().catch(error =>
			console.error("chopin: could not stop an unused document's Planner -", error)
		);
		// Automatic work (rebuilds, prototypes) resumes once the stored choices can be read.
		keys.sweep();
		await service.recover();
		await readPoolPaired();
		await readPoolRunners();
		logUnplaceable();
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
						needs: channel.needs ?? [],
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
		leasedRunner,
		runnerStatus,
		runnerTurnHeld,
		runnerTurnStart,
		runnerFlushed,
		runnerJobFlushed,
		runnerSaving,
		runnerState,
		/** Storage's runners read, as before anything is admitted: `runnerState` holds them after. */
		runnersRead: () => readPoolRunners(),
		machineMay,
		/** A build of a document ended: the GitHub tokens of each of its runs that is over are revoked. */
		buildEnded: (documentId: string) => void appTokens?.check(documentId),
		route,
		body,
		json,
		sweep,
		takers,
		mayTake,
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
				options.runnerChanged?.(documentId);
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
			 * A build a machine was given but can no longer take (it drains, or lacks what its document
			 * now needs) goes back in the line at its place, needing what its document needs now; or,
			 * when no machine that could take it has that, it ends saying so. Called under its
			 * document's lock, so the line's is never waited on here.
			 */
			async handBack(build: BuildRequest, documentId: string) {
				let item = await buildItem(build, documentId);
				try {
					await takers(build.user, build.repositoryId, documentId);
				} catch (error) {
					if (!(error instanceof ExperimentError) || error.code !== "no-capable-machine") {
						throw error;
					}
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
			/** Every connected machine takes what it can from the line now. */
			admitNow,
			/**
			 * Whether a connected machine may take a person's work in a repository now: one of their own,
			 * or, with the App, anyone else's that runs guest launches.
			 */
			connected: (userId: string, repositoryId: string) =>
				connections.list(repositoryId).some(value =>
					!value.about?.draining && (value.owner === userId || !!options.app && takesGuests(value))
				),
			/** Where a waiting pool launch stands in the pool's line, from 1. */
			position: (id: string) => poolQueue.position(id),
		},
	};
}
