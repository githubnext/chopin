import { z } from "zod";
import type { ClientMessageOf } from "@chopin/agent-link";
import { capabilities, ExperimentError, limits, sourceSchema } from "@chopin/experiment";
import { publicInvestigation as publicRecord } from "@chopin/experiment/records";
import { selectionPatchSchema } from "@chopin/experiment/selection";
import type { Investigation, InvestigationProvenance } from "@chopin/experiment/records";
import type { HostedAuth } from "../auth/routes";
import { AdmissionDenied } from "../auth/admission";
import { ownOrigin, relayServed } from "../auth/config";
import { MachineCutoffError, MachineError, sameToken } from "../auth/machines";
import type { StartBreaker, StartBreakerChange, StartBreakerEvent } from "./start-breaker";
import { fit, unreadBody } from "./unread-body";
import { machineUser } from "../storage/model";
import type {
	BuilderLeaseRecord,
	ChannelRecord,
	IssuedMemoryKey,
	RepositoryLoginSlot,
	SnapshotBase,
	SnapshotChange,
	SnapshotMemory,
	SnapshotState,
	StoredMachine,
} from "../storage/model";
import { signedOutSince, signOutGeneration } from "../auth/session";
import type { AuthenticatedSession } from "../auth/session";
import type { Router } from "../http/router";
import { canonical as canonicalReport } from "../mcp/create";
import { parse } from "@chopin/dialect";
import {
	AGENT_KINDS,
	AGENT_MEMORY_RESERVE_MIB,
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
	CONNECTOR_SNAPSHOT_KEYS_HEADER,
	CONNECTOR_UPDATE_REQUIRED,
	CONNECTOR_VERSION_HEADER,
	parseCapabilities,
	parseResourcesReport,
	parseSandboxReport,
	POOL_CHOICE,
	runsAgentsApart,
	SANDBOX_TEXT_LIMIT,
	SNAPSHOT_FORK_CAPABILITY,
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
import { launchLines, logLaunchLines } from "../launch-lines";
import {
	checkedHow,
	isStartFailureKind,
	START_FAILURE_SIDE,
	startFailureKind,
	startFailureSaid,
} from "@chopin/protocol/planner-start";
import type { StartFailureKind } from "@chopin/protocol/planner-start";
import { NOTICES, RUN_REASONS, START_REASONS } from "@chopin/protocol/reasons";
import type {
	AgainReason,
	RunnerReason,
	SilentStart,
	StartCode,
	UnsavedThing,
} from "@chopin/protocol/reasons";
import { documentUrl } from "../channels/document-url";
import { isChannelId } from "../channels/id";
import type { PlannerAttachments } from "../harness/remote/attachments";
import type { PlannerTurnId, TurnReservation, TurnStart } from "../harness/remote/link";
import { attachedLink } from "../harness/remote/registry";
import {
	PLANNER_CREDENTIAL_KEPT_MS,
	PLANNER_CREDENTIAL_MS,
	signedOut,
} from "../harness/remote/machine-planners";
import type { MachinePlanners } from "../harness/remote/machine-planners";
import {
	ANY_REPOSITORY_PROTOCOL,
	connectionOwner,
	Connections,
	ConnectLater,
	isPool,
	NVX_PROTOCOL,
	NVX_RELEASE,
	POOL_LOGIN,
	POOL_OWNER,
	serves,
	takesGuests,
} from "./connections";
import type { Caps } from "./fair-share";
import type { JWTVerifyGetKey } from "jose";
import { launchRepository, withRepositoryReader } from "./launch-reader";
import {
	allowedPoolVm,
	AttestationRefused,
	attestedMachine,
	scaleSetId,
	tenantKeys as remoteTenantKeys,
	virtualMachine,
	windowsPoolVm,
} from "./pool-attestation";
import {
	attestPoolImageChallenge,
	issuePairChallenge,
	issuePoolKeyChallenge,
	PoolImageAdmission,
	poolImageAnswer,
	PoolImageBusy,
	poolImagePublicKey,
	PoolImageTimingRefused,
	readPoolImageChallenge,
	registerPoolImageKey,
} from "./pool-image-challenges";
import { type ImdsVerifier, verifyImdsDocument } from "./pool-imds";
import {
	publicKeyFromRaw,
	SignedObjectRefused,
	trustedKeys,
	verifyPoolKeyProof,
} from "./pool-signed";
import {
	attestedBase,
	BASE_ACTIVE_MS,
	BASE_DESCRIPTOR_BYTES,
	BASE_PUSH_EVERY_MS,
	BASE_REFRESH_MS,
	BASE_RETRY_MS,
	BaseBuilds,
	BaseRefused,
	builderLeaseFor,
	CONTENT_ID,
	publishedBase,
	SHA256,
	signBuilderLease,
} from "./pool-bases";
import type { BaseKey, BaseWait, RepositoryName } from "./pool-bases";
import {
	type AttestedMemory,
	checkpointFingerprint,
	GuestBaseMissing,
	signBaseRecord,
	signWakeRecord,
	verifyCheckpoint,
	wakeGuestBase,
} from "./snapshot-checkpoint";
import { type DiskBootReason, PLANNER_CREDENTIAL_SET, restoreCompatibility } from "./memory-resume";
import { beginSnapshotAlias, canPublishAlias, finishSnapshotAlias } from "./snapshot-alias";
import {
	readAliasCandidate,
	readAliasPreparation,
	readRollbackCandidate,
} from "../snapshot-store/checkpoint-head";
import { finishRollback, requestRollback } from "./snapshot-rollback";
import type {
	MemoryWriteKey,
	SnapshotBaseKey,
	SnapshotDataKey,
	SnapshotKeys,
} from "../snapshot-store/data-keys";
import {
	acknowledgeSnapshot,
	decideSnapshotStart,
	markSnapshotLoss,
	prepareSnapshotWake,
	resolveSnapshotLoss,
	storeIssuedSnapshotTurn,
} from "./snapshot-generations";
import type { SnapshotWake } from "./snapshot-generations";
import {
	lacking,
	osOf as documentOs,
	POOL_DEFAULT_NEEDS,
	poolNeeds,
	setDocumentNeeds,
	withOs,
} from "./needs";
import { RUNNER_CORES } from "@chopin/protocol/pool-size";
import { madeAt, poolImage, poolLabels, poolLimits, sizeLabel } from "./pool-labels";
import {
	CLOSED as CLOSED_BREAKER,
	leasable as breakerLeasable,
	POOL_START_BREAKER_DOCUMENTS,
	POOL_START_BREAKER_MISSES,
	step as stepBreaker,
	view as breakerView,
} from "./start-breaker";
import type { RunnerOs } from "@chopin/protocol/pool-size";
import { type LeaseCause, mayLease } from "./lease-cause";
import { FOCUS_KEEPALIVE_MS, TYPING_WAKE_EXPIRY_MS } from "./view-activity";
import { runnerKey } from "./runner-key";
import { machineMayOf } from "./machine-may";
import type { CredentialPurpose } from "./machine-may";
import { runnerPhase, runnerPosition } from "./runner-phase";
import {
	admits,
	awaitsConnection,
	awake,
	builderDue,
	builderOf,
	builds,
	canTransmitTurn,
	closingAt,
	holds,
	launched,
	live,
	mayRevoke,
	nothingStarted,
	owed,
	owes,
	plannerUnsaved,
	POOL_BUILDER_LIFE_MS,
	POOL_RUNNER_MAX_LIFE_MS,
	POOL_RUNNER_RECOVERY_MS,
	POOL_RUNNER_RELEASE_MS,
	readableBack,
	releaseMsFor,
	restore,
	runnerCloseWhy,
	runnerDocument,
	runnerLease,
	runnerOfKey,
	runnerReleaseTime,
	savedBeforeUnsentTurn,
	saveWordWait,
	spare,
	spareRunner,
	spent,
	startingDispatched,
	step,
	turnHeldAt,
	waitsForSignIn,
} from "./runner-machine";
import type {
	PendingEffect,
	PersistedRunner,
	RunnerEffect,
	RunnerEvent,
	RunnerFacts,
	RunnerLease,
	RunnerState,
} from "./runner-machine";
import { plannerItem, PoolQueue } from "./pool-queue";
import type { PoolItem } from "./pool-queue";
import { AppInstallationTokens, gitAccess, type GitAccessSources, ROLE_MS } from "./git-access";
import { registerGitProxyRoutes } from "./git-routes";
import { deleteGitHubStagingRef, sweepStaleStagingRefs } from "./git-staging-sweep";
import {
	botAccount,
	launchGitHubToken,
	refuseUnadmitted,
	toGitHubIdentity,
} from "./machine-github";
import { AppSigner, SignerRefusal } from "../github/app-signer";
import { TwoClockMoment } from "../two-clocks";
import type { Admitted, GitHubIdentity, LaunchRun, PlannerHolder } from "./machine-github";
import { issuedTokens } from "./issued-tokens";
import { runnerFence } from "./runner-fence";
import { EndedRuns } from "./ended-runs";
import {
	credentialDigest,
	LAUNCH_TOKEN_MS,
	liveMcpLaunch,
	liveRun,
	McpTokens,
	mintMcpToken,
} from "./mcp-token";
import type { McpLaunch, McpTokenSources } from "./mcp-token";
import { exchangeRefusal } from "./token-exchange";
import type { ExchangeAnswer, ExchangeAsked } from "../oauth/exchange";
import type { AccessDecision } from "../git-proxy/access";
import { AiCredentialError } from "../ai/credentials";
import {
	AiLaunchRefused,
	endLaunch,
	handOut,
	ownedRun,
	RUN_AI_LAUNCH_MS,
	runOwner,
} from "../ai/launches";
import { sameAttempt } from "../auth/launch-token-read";
import { AI_ACCOUNT_UNCHECKED_RUN, NO_AI_ACCOUNT_RUN } from "@chopin/protocol/ai-credentials";
import type { AiCredentials } from "../ai/credentials";
import type { CallReport } from "../mcp";
import type { HostedCaller } from "../mcp/hosted";
import type { GitHubApp } from "../github/app";
import type { GitHubTools } from "../github/as-app";
import type { PullRequestApi } from "../github/pull-requests";
import type { About, Connection } from "./connections";
import type { Source } from "@chopin/experiment";
import type { BuildRequest, PlanSource, WaitingForPlanner } from "@chopin/protocol/implementation";
import { REPOSITORY_LOGIN } from "../machine-store/names";
import { MachineStoreRefusal } from "../machine-store/server";
import {
	ChannelArchived,
	ChannelMissing,
	PoolImageProofRequired,
	PoolVmMappingMissing,
	StorageError,
	WriteGivenUp,
} from "../storage/errors";
import type { MachineStores } from "../machine-store/service";
import type { RepositoryLaunch, RepositoryStores } from "../machine-store/repositories";
import { Experiments, fail } from "./service";
import type { InvestigationAttempt, StoredInvestigation } from "../storage/experiments";
import { datasetCsv } from "./export";
import { investigationSummary } from "./document";
import { ARCHIVED, implementationSchemas } from "../tasks/connector";
import type { ImplementationConnector } from "../tasks/connector";
import { connectorSchemas } from "./mcp-schema";
import type { Lease, SnapshotGeneration } from "../storage/model";
import type { PoolWork } from "../storage/pool-work";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { GitHubError, GitHubTokenError } from "../github/client";
import { githubAsApp, storedPullRequestRefs } from "../github/as-app";
import { GitHubPullRequestApi } from "../github/pull-requests";
import { imagePath } from "../images/format";
import { MAX_IMAGE_REQUEST_BYTES, prepareImage } from "../mcp/image";
import { spikeReport, spikeSubmissionSchema } from "./spikes";
import {
	snapshotCorrelation,
	SnapshotProbeBusy,
	SnapshotStoreError,
} from "../snapshot-store/store";
import type { SnapshotStore } from "../snapshot-store/store";
import { arrivedAt, BASE_REPORT_SECONDS } from "../http/timeout";
import {
	ENVELOPE_BYTES,
	type ObjectKeys,
	objectKeys,
	openObject,
	sealedDataObject,
	storedName,
} from "../snapshot-store/encrypted-objects";

/**
 * How long Chopin has to answer a builder's report, its base key, its descriptor and its sealed
 * compact image read whole, leaving time to record it before its connection's own limit
 * (`BASE_REPORT_SECONDS`) closes it.
 */
const BASE_REPORT_ANSWER_MS = (BASE_REPORT_SECONDS - 20) * 1_000;

export type ExperimentRuntime = ReturnType<typeof registerExperimentRoutes>;

/** How often one process writes a base's ask to storage at most, and runs the daily base pass. */
const BASE_ASK_WRITE_MS = 60 * 60_000;
const BASE_REFRESH_CHECK_MS = 60 * 60_000;
type Options = {
	/**
	 * This process's monotonic clock, in milliseconds, for when base builds may start or be asked
	 * again (`BaseBuilds`), for each pool runner's waits (`runner-machine.ts`), for how long documents
	 * go unused (`inUse`, `lastWork`, `typingWakes`, `poolIdle`), and, with the wall clock, for how
	 * long GitHub's answers are relied on (`reach`, `roles`, `admittedByApp`); `performance.now()`
	 * unless a test gives another.
	 */
	monotonic?: () => number;
	/** GitHub's pull request endpoints for `/mcp`'s pull request tools; GitHub's own unless a test gives another. */
	pullRequestApi?: PullRequestApi;
	/** People's AI credentials, from which a run on a paired machine is handed stand-ins. */
	ai?: () => AiCredentials | undefined;
	machineStores?: MachineStores;
	/** Launches' logins to their repositories' databases; set with the machine store. */
	repositoryStores?: RepositoryStores;
	/** Where pool Planners keep their saved files (`SNAPSHOT_STORE_URL`). */
	snapshotStore?: SnapshotStore;
	/**
	 * Documents' snapshot data keys, while snapshot encryption is on: a wake hands its document's disk key
	 * to the machine that runs its Planner, which its snapshot engine encrypts the saved files under.
	 */
	snapshotKeys?: SnapshotKeys;
	implementations?: () => ImplementationConnector | undefined;
	lease: () => Lease;
	context: (id: string) => Promise<{ source: string; revision: number } | undefined>;
	/** The document's recorded creation base branch (no `refs/` prefix), when Chopin has one. */
	documentBaseBranch?: (id: string) => Promise<string | undefined>;
	changed: (id: string) => void;
	canMutate?: (id: string) => Promise<boolean>;
	place?: (
		documentId: string,
		experiment: string,
		view: string,
		decision: string,
		remove: boolean,
	) => Promise<void>;
	/** The chopin release this server recommends, which a refusal names for a pool machine's image. */
	connectorVersion?: string;
	/** Planner credentials for paired machines; set only under HARNESS=remote with AGENT on. */
	planners?: MachinePlanners;
	/** The Entra tenant's signing keys pool machines' attestations are checked with; read from it unless given. */
	tenantKeys?: JWTVerifyGetKey;
	verifyPoolImds?: ImdsVerifier;
	/** The GitHub App acting as itself, when the server has its key: it mints machines' tokens. */
	app?: GitHubApp;
	/** What mints launches' tokens; made from `app` unless given. */
	signer?: AppSigner;
	/** Who holds each document's Planner under HARNESS=remote, which a chosen machine's backend joins. */
	attachments?: () => PlannerAttachments | undefined;
	/**
	 * Whether someone has a document, or one of its children, in view with focus in Chopin now: a
	 * page open but hidden or unfocused doesn't count.
	 */
	documentFocused?: (documentId: string) => boolean;
	/**
	 * Says something in a document's Chat about its Planner, such as what a lost machine took with
	 * it. With `id`, posts at most once for that id across restarts (`Chat.noticeOnce`); returning
	 * `false` (or rejecting) means the notice wasn't persisted and may be tried again.
	 */
	plannerNotice?: (documentId: string, text: string, id?: string) => unknown;
	/**
	 * Posts an operator's line in a document's Chat, once for `id` however often it is asked
	 * (`POST /api/pool/notices`); resolves once it is there.
	 */
	operatorNotice?: (
		documentId: string,
		notice: { id: string; text: string },
	) => Promise<"posted" | "skipped" | void>;
	snapshotNotice?: (documentId: string, notice: { id: string; text: string }) => Promise<boolean>;
	/**
	 * Keep an automatic instruction for the document's Planner, once per `id`, for work the person
	 * `userId` (`handle`) already asked for: it may reach the Planner without a later request.
	 */
	plannerInstruction?: (
		documentId: string,
		instruction: { id: string; userId: string; handle: string; text: string },
	) => Promise<void>;
	/** Who may start a document's Planner changed, so what Chat says about it may have. */
	plannerStatus?: (documentId: string) => void;
	/** What a document's runner runs or how far it has come changed (`runnerStatus`). */
	runnerChanged?: (documentId: string) => void;
	/**
	 * A turn held on a document's closing runner while its Planner's word on the turn before was due
	 * may run there now: the document's line is started again.
	 */
	resumeTurns?: (documentId: string) => void;
	/** What one person may run at once on a machine that isn't theirs; no cap unless set. */
	caps?: Caps;
	/** POOL_DEFAULT_NEEDS: what a pool launch needs of its OS when its document names none. */
	poolDefaultNeeds?: string[];
	/**
	 * POOL_RUNNER_RELEASE_MINUTES: how long a runner of any OS stays with nothing of its document to
	 * do before it is released; unset, each OS keeps its own when snapshot images are on
	 * (`releaseMsFor`), or 30 minutes for every OS while snapshot images are off.
	 */
	poolRunnerReleaseMs?: number | undefined;
	/** POOL_CONNECTIONS_MAX: how many live pool connections this process takes at once (`POOL_CONNECTIONS_MAX` in connections.ts unless set). */
	poolConnectionsMax?: number;
};

/**
 * One launch on a pool machine as the pool's list counts it: what it is, and, while it waits, its
 * place among the machine's waiting builds, or waiting investigations, from 1.
 */
type MachineWork = { kind: "build" | "investigation" | "planner"; waiting?: number };

/** What one settle of the pool reads, each once (`settleReads`). */
type SettleReads = {
	channel(documentId: string): Promise<ChannelRecord | undefined>;
	active(): Promise<StoredInvestigation[]>;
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

function publicInvestigation({ claim: _claim, ...value }: StoredInvestigation) {
	return publicRecord(value);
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
				...applied.held
					? [applied.held.builds, applied.held.planners, applied.held.memoryMib]
					: ["", "", ""],
				applied.sharedBudget ?? "",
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
 * A machine's resources as the pool's list reports them: its host's size and the limits its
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
/** A name an operator gives a pool machine: one line of at most 64 characters. */
const machineLabel = z.string().trim().min(1).max(64).regex(/^[^\p{Cc}]+$/u);
/**
 * A pairing: a pool machine's with an operator's one-time key (`pool`), as `chopin connect` asks,
 * else a person's machine's, as an older chopin asked, which Chopin refuses.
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
 * The key of a held access check: who was asked (the App for a person, `appReader`), and what.
 */
function reachKey(who: string, repositoryId: string) {
	return `${who}\n${repositoryId}`;
}

/** Who a held check of what the App reads for a person was asked as. */
function appReader(userId: string) {
	return `app:${userId}`;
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
 * Most due documents whose OS idle time `plannersIdle` reads from storage in one 15-second sweep
 * when snapshot images are on without an operator override: keeps recovery and cleanup in the same
 * sweep responsive under a large burst, draining remaining due documents on subsequent sweeps.
 */
const MAX_IDLE_OS_READS_PER_SWEEP = 32;
/** How often a running builder's lease is read from storage at the least, on the monotonic clock. */
const BUILDER_RECHECK_MS = 5 * 60_000;
/**
 * How long a Planner the pool placed must have been idle (no turn running, no question it waits
 * on) before it gives its room to work waiting for a pool machine.
 */
export const POOL_PLANNER_YIELD_MS = 5 * 60_000;
export { POOL_RUNNER_MAX_LIFE_MS, POOL_RUNNER_RELEASE_MS } from "./runner-machine";
/** How often the log names documents that have waited this long for a runner. */
export const POOL_UNPLACEABLE_LOG_MS = 10 * 60_000;
/**
 * How long after a start a pool machine that held a Planner has to connect again to keep it,
 * before its copy there is ended and the Planner may start on another.
 */
export const POOL_RECOVERY_MS = 2 * 60_000;
/**
 * The longest admission waits for storage to write a pool machine's lease. A lease not written by
 * then isn't written at all: its launch keeps its place in line, no spare is leased for as long
 * again, and then a machine's next poll tries again, so a busy database never holds the pool's line.
 */
export const POOL_LEASE_WITHIN_MS = 2_000;
/**
 * The longest a reader of the pool (`GET /api/pool/demand`) waits for the pool to settle before it
 * answers from what the server knows then.
 */
export const POOL_READ_SETTLE_MS = 2_000;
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
 * Protocol 9 withholds GitHub App tokens from launches that declare `github-tools` when this
 * server advertises `githubTools`, and sets `CHOPIN_GITHUB_TOOLS=1` so they use `/mcp`'s pull
 * request tools; `/api/connector/github-token` refuses protocol 9+ requests for `github-tools`
 * launches. Protocol 10 seals each repository base it builds under the key its job names: with
 * snapshot encryption on, an older builder is leased nothing (`SEALED_BASE_PROTOCOL`).
 */
/** Cached App bot commit identity per GitHubApp, so `/oauth/token` git renewals need no GitHub lookup. */
const botIdentities = new WeakMap<GitHubApp, GitHubIdentity>();

export const CONNECTOR_PROTOCOLS: { min: number; max: number } = { min: 2, max: 10 };
const GITHUB_TOOLS_PROTOCOL = 9;
/** The first connector protocol whose builder seals the base it builds under its job's key. */
const SEALED_BASE_PROTOCOL = 10;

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
	/**
	 * What its client named as not saved when it last said the Planner's own last turn isn't: what a
	 * notice that its files were dropped names. None once it says that turn is saved.
	 */
	unsaved?: UnsavedThing[];
};
type StartFailure = { attempts: number; reason: string; at: number; kind: StartFailureKind };

/** A document's Planner's start, as `starts` keeps it. */
type DocumentStart = {
	/** Runners in a row it didn't start on. */
	missed: number;
	/** Why it last didn't, where its machine said. */
	why?: string;
	/** Since when it stalled, until someone asks for it again. */
	stalledAt?: number;
	/** Why it is starting again, until it attaches. */
	again?: AgainReason;
};

/**
 * What Chopin saw itself of a machine starting a document's Planner, which needs nothing from its
 * connector: when it began to wait, and each time the connector asked for a credential to launch
 * the backend with. A launch that attached ends it, so more than one without that is a backend
 * that exited before it attached.
 */
type StartTrail = {
	/** When it began, as the wall clock read then, for people to read. */
	since: number;
	/** When it began on this process's monotonic clock, which its patience runs on. */
	waitedFrom: number;
	launches: number;
	lastLaunch?: number;
	stalled?: boolean;
};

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
 * The release a connector is told to make its pool machine's image again with: the one this server
 * recommends, or, where that one is older than `NVX_RELEASE`, that one, since this server takes no
 * work from a connector before it. Undefined where it recommends none: the newest release, then.
 */
function releaseToInstall(recommended: string | undefined): string | undefined {
	return recommended && olderThan(recommended, NVX_RELEASE) ? NVX_RELEASE : recommended;
}

/**
 * The chopin a pool machine's image is made again with when this server takes no work from its own:
 * `release`, or, where none is named, the newest. A pool machine's chopin never updates itself: a
 * machine of the new image takes its place.
 */
function imageChopin(release: string | undefined): string {
	return release ? `chopin ${release}` : "the newest chopin";
}

/**
 * Why a machine asked to run a Planner has not attached one, from what Chopin itself saw: `launches`
 * is how many times it asked for a credential to start a backend with. A connector that cannot say
 * why a backend exited (releases before `PLANNER_REPORTS_FROM`) is named with what to update.
 */
function silentReason(
	launches: number,
	version: string | undefined,
): { code: StartCode; reason: string } {
	let silent: SilentStart = launches >= 2
		? "stopped-silently"
		: launches === 1
		? "not-connected-yet"
		: "not-answering";
	if (!olderThan(version, PLANNER_REPORTS_FROM)) {
		return { code: silent, reason: START_REASONS[silent]() };
	}
	return {
		code: "image-outdated",
		reason: START_REASONS["image-outdated"](silent, version!, imageChopin(undefined)),
	};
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
	let sent = header !== null;
	header ??= "1";
	if (!/^\d{1,9}$/.test(header)) fail("invalid-request");
	let protocol = Number(header);
	let { min, max } = CONNECTOR_PROTOCOLS;
	if (protocol >= min && protocol <= max) return;
	// Only a release version is echoed.
	let release = releaseVersion(request);
	let fix = !sent
		? `To call ${origin} yourself, send the ${CONNECTOR_PROTOCOL_HEADER} header with a protocol `
			+ `from GET /api/connector/version. To update a connector, download it again: mkdir -p `
			+ `~/.chopin && curl -fsSL ${origin}/connector.js -o ~/.chopin/connector.js`
		: !release
		? "Download the connector again: mkdir -p ~/.chopin && curl -fsSL "
			+ `${origin}/connector.js -o ~/.chopin/connector.js`
		: recommended || protocol < min
		? `Make this pool machine's image again with ${imageChopin(recommended)}.`
		: "Make this pool machine's image again with an older chopin, or ask whoever runs this "
			+ "Chopin server to update it.";
	fail(
		CONNECTOR_UPDATE_REQUIRED,
		`${release ? `chopin ${release}` : "This connector"} ${
			sent ? "speaks" : `sent no ${CONNECTOR_PROTOCOL_HEADER} header, so it speaks`
		} connector protocol ${protocol}, `
			+ `but ${origin} needs protocol ${min === max ? min : `${min} to ${max}`}. ${fix}`,
	);
}

/** Why a connector that runs each agent in a virtual machine of its own takes no work yet. */
const VM_NOT_YET =
	"It runs each agent in a virtual machine of its own, which this Chopin doesn't send work to yet.";

/**
 * Refuse a connection, a launch's credential or a machine's login to a connector that would start
 * agents outside a sandbox of their own. One speaking a protocol before `NVX_PROTOCOL` ran them in
 * the system's process sandbox, or none, whatever it says of them: it is told what its image needs,
 * which stops it without retrying. A current one must say it runs each agent apart: in an MXC
 * sandbox, a Windows session, or, from a connector before MXC, an NVX microVM.
 */
function microvmsOnly(request: Request, origin: string, recommended: string | undefined) {
	if (protocolOf(request) >= NVX_PROTOCOL) {
		let sandbox = parseSandboxReport(name => request.headers.get(name) ?? undefined);
		if (runsAgentsApart(sandbox)) return;
		fail(
			"microvm-required",
			`This machine can't run Chopin's work: Chopin runs each agent apart, in a sandbox of its own. ${
				sandbox?.engine === "none"
					? sandbox.reason
					: sandbox?.engine === "vm"
					? VM_NOT_YET
					: "Its connector didn't say it runs them."
			}`,
		);
	}
	let release = releaseVersion(request);
	fail(
		CONNECTOR_UPDATE_REQUIRED,
		`${release ? `chopin ${release}` : "This connector"} runs agents outside a sandbox of their `
			+ `own, and ${origin} runs each agent in a sandbox of its own. Make this pool machine's image `
			+ `again with ${imageChopin(recommended)}.`,
	);
}

async function raw(request: Request, max: number) {
	let size = 0;
	let chunks: Uint8Array[] = [];
	if (!request.body) fail("invalid-request", "The request has no body: send its fields as JSON.");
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
/** The body of a request that takes no fields: none, an empty one, or `{}`. */
async function noFields(request: Request) {
	let text = request.body ? (await raw(request, MAX_BODY_BYTES)).toString("utf8").trim() : "";
	if (text === "" || text === "{}") return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = undefined;
	}
	if (!z.object({}).strict().safeParse(parsed).success) {
		fail("invalid-request", "This route takes no fields: send no body, or {}.");
	}
}
/** What a route that hands out a document's saved files says while snapshot images are off. */
const SNAPSHOT_IMAGES_OFF = "Snapshot images are off on this Chopin: a document's saved files need "
	+ "SNAPSHOT_IMAGES=on as well as SNAPSHOT_STORE_URL.";
/** What a person's saved points routes say while snapshot images are off: theirs to ask for. */
const SAVED_POINTS_OFF = "Snapshot images are off on this Chopin, so its Planners keep no saved "
	+ "points. Ask its operator to set SNAPSHOT_IMAGES=on as well as SNAPSHOT_STORE_URL.";
/**
 * Why a connector reports that the memory image a wake consumed wasn't restored: the image helper's refusal of it
 * (`attach-disk`'s codes), a launch it doesn't match, a restore that failed or didn't answer in time, or an image
 * that couldn't be fetched or unpacked.
 */
const MEMORY_REFUSALS = [
	"other-document",
	"not-terminal",
	"digest-mismatch",
	"already-restored",
	"bad-snapshot",
	"not-found",
	"state-unavailable",
	"config-mismatch",
	"compat-mismatch",
	"restore-failed",
	"restore-timeout",
	"fetch-failed",
	"apply-failed",
] as const;
/** What a route that needs the snapshot store says while snapshots are off. */
const SNAPSHOTS_OFF = "This Chopin has no snapshot store: SNAPSHOT_STORE_URL is unset, "
	+ "or its server's log says why it couldn't use it.";
/** Azure didn't hand out a snapshot credential; the server's log says why, and what to change. */
function snapshotStoreUnavailable() {
	return json({
		error: "snapshot-store-unavailable",
		message: "Chopin can't reach its snapshot store just now. Its server's log says why.",
	}, 503);
}
function json(value: unknown, status = 200) {
	return Response.json(value, {
		status,
		headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
	});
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

/** Every OS the pool runs, each with a start breaker of its own. */
const RUNNER_OSES: readonly RunnerOs[] = ["linux", "windows"];

/** When an open start breaker tries again: never, for a closed one. */
function retryOf(breaker: StartBreaker) {
	return breaker.phase === "closed" ? Number.POSITIVE_INFINITY : breaker.retryAt;
}

export function registerExperimentRoutes(router: Router, auth: HostedAuth, options: Options) {
	/**
	 * The time Planner credentials are judged by: the database's clock, which every process sharing
	 * storage reads alike, or this process's when storage is kept in it.
	 */
	let storedNow = async () => auth.storage.now ? await auth.storage.now() : auth.clock();
	/**
	 * The time a read of Planner credentials judges them at: none where storage has a clock of its
	 * own, which judges them on it in the statement that reads them, so no time read earlier stands in
	 * for it; else this process's.
	 */
	let storedAt = () => auth.storage.now ? undefined : auth.clock();
	/** What mints every token a launch is handed or used for, with the App: the signer alone. */
	let signer = options.signer ?? (options.app
		? new AppSigner({
			app: options.app,
			workflowEdits: repository => !!auth.config.workflowRepositories?.has(repository),
		})
		: undefined);
	let connections = new Connections(
		undefined,
		auth.config.encryptionKey,
		options.poolConnectionsMax,
	);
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
		about: { guests: true },
	};
	/**
	 * Each pool machine as a runner (`runner-machine.ts`), by machine: what it is, what of its
	 * document holds it, and what it owes. None until storage's are read (`readPoolRunners`), once,
	 * before anything is admitted: `runners()` throws if asked before, so nothing reads or changes a
	 * runner before then. From then on a runner changes only through `runnerEvent`, or as its row is
	 * read back after a lease write that may have landed unheard (`readBack`), under the line's lock
	 * (this process alone writes leases and spends). A pool machine paired since is a spare until
	 * leased.
	 */
	let runnerStates: Map<string, RunnerState> | undefined;
	let poolRunnersRead: Promise<void> | undefined;
	/**
	 * This process's monotonic clock, in milliseconds: what decides when to look again, and what
	 * times every runner's waits (`step`'s `mono`).
	 */
	let monotonic = options.monotonic ?? (() => performance.now());
	/**
	 * Now, on the wall clock and this process's monotonic clock at once: how long a GitHub answer is
	 * relied on is counted from it on both (`TwoClockMoment`), so neither setting the wall clock back
	 * nor a suspend, which the monotonic clock doesn't count, keeps an answer past its time.
	 */
	let moment = () => new TwoClockMoment(() => auth.clock().getTime(), monotonic);
	/**
	 * The base builds this process wants (`pool-bases.ts`), with snapshot images on and a snapshot
	 * store to keep bases in: none otherwise, and no machine is leased as a builder.
	 */
	let baseBuilds = auth.config.snapshotImages && options.snapshotStore
		? new BaseBuilds(
			key =>
				auth.storage.machines.currentBaseDue(
					key.repositoryId,
					key.os,
					key.image,
					BASE_REFRESH_MS,
					auth.clock(),
				),
			monotonic,
			key => auth.storage.machines.baseRetryLeft(key, BASE_RETRY_MS, auth.clock()),
		)
		: undefined;
	/**
	 * When this process last wrote each base's ask (`noteBaseAsk`), so storage gets at most one an
	 * hour per repository, OS and image; and when the daily pass (`refreshActiveBases`) last ran:
	 * both on this process's monotonic clock.
	 */
	let baseAsksWritten = new Map<string, number>();
	/** Each wanted base's revision this process asked for last (`takeBasePushes`), by key. */
	let wantedSeen = new Map<string, number>();
	let basesRefreshedAt: number | undefined;
	const MAX_TOLD_TOO_LARGE = 10_000;
	let toldTooLarge = new Map<string, symbol>();
	function tellBaseTooLarge(key: BaseKey, commit: string, documents: readonly string[]) {
		let post = options.plannerNotice;
		if (!post || documents.length === 0) return;
		let line = NOTICES["base-too-large"](commit.slice(0, 7));
		let scope = `${key.repositoryId}\0${key.os}\0${key.image}\0${commit}`;
		let digest = createHash("sha256").update(scope).digest("hex").slice(0, 24);
		for (let documentId of documents) {
			let seen = `${documentId}\0${scope}`;
			let existing = toldTooLarge.get(seen);
			if (existing !== undefined) {
				toldTooLarge.delete(seen);
				toldTooLarge.set(seen, existing);
				continue;
			}
			if (toldTooLarge.size >= MAX_TOLD_TOO_LARGE) {
				let oldest = toldTooLarge.keys().next().value;
				if (oldest !== undefined) toldTooLarge.delete(oldest);
			}
			let attempt = Symbol();
			toldTooLarge.set(seen, attempt);
			let noticeId = `base-too-large:${documentId}:${digest}`;
			let result: unknown;
			try {
				result = post(documentId, line, noticeId);
			} catch {
				if (toldTooLarge.get(seen) === attempt) toldTooLarge.delete(seen);
				continue;
			}
			void Promise.resolve(result).then(
				posted => {
					if (posted === false && toldTooLarge.get(seen) === attempt) toldTooLarge.delete(seen);
				},
				() => {
					if (toldTooLarge.get(seen) === attempt) toldTooLarge.delete(seen);
				},
			);
		}
	}
	/**
	 * Each builder lease being written to storage as its machine is leased (`persist-lease`), with
	 * the token its machine asked with, which must still be its own as it is written, and, for a
	 * build a push asked for, the spacing storage holds it to by its own clock (`everyMs`).
	 */
	let leasingBuilders = new Map<
		string,
		{ builder: BuilderLeaseRecord; tokenHash: Uint8Array; everyMs?: number }
	>();
	/**
	 * When each builder's lease is next read from storage, on this process's monotonic clock: at the
	 * end storage gave it, and at least every `BUILDER_RECHECK_MS`, so no step of this process's wall
	 * clock, forward or back, decides when it ends.
	 */
	let builderChecks = new Map<string, number>();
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
				// A builder comes back as storage's clock finds its lease, whatever this process's clock
				// says: one whose base was recorded ends as built; one still open runs to the end storage
				// gives it, counted from before it was asked; any other ends, holding no base build.
				let asked = auth.clock().getTime();
				let checked = performance.now();
				let found = machine.builder
					? await auth.storage.machines.builderLeaseState(machine.builder.id, auth.clock())
					: undefined;
				let left = found && "leftMs" in found ? found.leftMs : undefined;
				let state = storedRunner(
					machine,
					machine.builder
						? {
							id: machine.builder.id,
							at: left === undefined
								? machine.builder.at.getTime()
								: asked + left - POOL_BUILDER_LIFE_MS,
							...(left !== undefined
								? {}
								: { ended: found ? "built" as const : "over" as const }),
						}
						: undefined,
				);
				read.set(machine.id, state);
				// A builder still building holds its base build: no other is leased for it meanwhile.
				let building = builderOf(state);
				if (building !== undefined && left !== undefined) {
					builderChecks.set(machine.id, checked + Math.min(left, BUILDER_RECHECK_MS));
				}
				if (building !== undefined && left !== undefined && baseBuilds) {
					let held = await auth.storage.machines.builderLease(building);
					if (held) baseBuilds.restore(held);
				}
			}
			runnerStates = read;
		})().catch(error => {
			poolRunnersRead = undefined;
			throw error;
		});
		return poolRunnersRead;
	}
	/** A pool machine's runner as storage holds it, as a starting server reads it back. */
	function storedRunner(machine: StoredMachine, builder?: PersistedRunner["builder"]): RunnerState {
		if (machine.plannerTurn !== undefined) {
			plannerTurns.set(machine.id, {
				n: machine.plannerTurn,
				// Storage keeps only what a Planner session's turn wrote there.
				...(machine.plannerTurnId === undefined
					? {}
					: { turn: machine.plannerTurnId as PlannerTurnId }),
				...(machine.plannerSaved === undefined ? {} : { saved: machine.plannerSaved }),
				jobs: machine.plannerJobs ?? {},
				...(machine.plannerUnsaved ? { unsaved: machine.plannerUnsaved } : {}),
			});
		}
		return restore({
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
			...(builder ? { builder } : {}),
			spent: !!machine.spentAt,
			draining: !!machine.drainingAt,
			connected: connections.machine(machine.id).length > 0,
			...plannerSavedOf(machine),
			plannerKnown: machine.plannerTurn !== undefined,
		}, monotonic());
	}
	/**
	 * Pool machines whose lease write may have landed though admission didn't hear it did: it failed
	 * after it began, or admission stopped waiting for it. Also each whose lease storage refused while
	 * its runner here was a spare: storage holds it, or the lease's key, as this process doesn't know.
	 * By machine, whether that write has ended, and whether the pool's rows are being read back
	 * (`readBack`). Each takes nothing until it is read back.
	 */
	let unread = new Map<string, { ended: boolean; reading: boolean }>();
	/**
	 * How many times each pool machine's runner has changed here, or its machine was lost or revoked:
	 * a read back taken before such a change is never adopted over it (`readBack`).
	 */
	let runnerChanges = new Map<string, number>();
	function runnerChanged(machineId: string) {
		runnerChanges.set(machineId, (runnerChanges.get(machineId) ?? 0) + 1);
	}
	/** Pool machines a revocation is being written for here, with how many. */
	let revoking = new Map<string, number>();
	/**
	 * Revoke a pool machine in storage. Its runner counts as changed as the revocation starts and
	 * again once its outcome is known, and no read back is adopted for it meanwhile, so none read
	 * before or during the revocation is adopted over it (`readBack`).
	 */
	async function revokePoolMachine(id: string, token?: string) {
		return await whileRevoking(id, () => auth.machines.revokePool(id, token));
	}
	/**
	 * `revokePoolMachine`, only while the work storage records on the machine hashes to `expect`; with
	 * `signer`, its snapshot signer goes in the same write.
	 */
	async function revokePoolMachineIfWork(id: string, expect: string, signer: boolean) {
		return await whileRevoking(id, () => auth.machines.revokePoolIfWork(id, expect, signer));
	}
	/** Runs `revoke` with pool machine `id` counted as being revoked, as `revokePoolMachine` says. */
	async function whileRevoking<T>(id: string, revoke: () => Promise<T>): Promise<T> {
		revoking.set(id, (revoking.get(id) ?? 0) + 1);
		runnerChanged(id);
		try {
			return await revoke();
		} finally {
			runnerChanged(id);
			let left = (revoking.get(id) ?? 1) - 1;
			if (left > 0) revoking.set(id, left);
			else revoking.delete(id);
		}
	}
	/**
	 * Whether a pool machine may take work now: true unless it waits to be read back (`unread`). Once
	 * its write has ended, its read back starts, apart from the line's lock, and this never waits for
	 * it. Under the line's lock.
	 */
	function readBackDone(machineId: string): boolean {
		let waiting = unread.get(machineId);
		if (!waiting) return true;
		if (waiting.ended && !waiting.reading) void readBack(machineId, waiting);
		return false;
	}
	/**
	 * Read the pool's rows back for a machine, apart from the line's lock, so a slow database holds no
	 * other machine's admission. Then, under the lock, and only while the machine still waits for this
	 * read back: its runner becomes what storage holds, as does any other machine's that storage holds
	 * leased (the runner of the key a refused lease was for), drain marks included. Each only where it
	 * is no live runner here, isn't spent and owes nothing, hasn't changed here, nor been lost or
	 * revoked, since the read began, and isn't being revoked; a
	 * change to the machine itself leaves it waiting for a read back begun after. Their next polls
	 * take work again. A read that fails leaves it waiting: the next poll reads again.
	 */
	async function readBack(machineId: string, waiting: { ended: boolean; reading: boolean }) {
		waiting.reading = true;
		try {
			let before = new Map(runnerChanges);
			let unchanged = (id: string) =>
				(runnerChanges.get(id) ?? 0) === (before.get(id) ?? 0) && !revoking.has(id);
			let machines = await auth.storage.machines.pool();
			await connections.locked("pool", async () => {
				if (unread.get(machineId) !== waiting || !unchanged(machineId)) return;
				for (let machine of machines) {
					if (machine.id !== machineId && !machine.lease) continue;
					// Never over a live runner, a spent one, or one owing anything here; and never from a
					// row that holds a builder lease, which only the pool's start reads back, with storage's
					// clock.
					if (machine.builder || !unchanged(machine.id) || !readableBack(runnerOf(machine.id))) {
						continue;
					}
					runners().set(machine.id, storedRunner(machine));
					runnerChanged(machine.id);
					forgetUnreported(machine.id);
				}
				unread.delete(machineId);
			});
			connections.wakePool();
		} catch (error) {
			console.error(`chopin: could not read pool machine ${machineId} back -`, error);
		} finally {
			waiting.reading = false;
		}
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
		reads?: SettleReads,
	): Promise<RunnerEffect[] | false> {
		if (OBSERVING.has(event.type)) {
			await applyRunner(machineId, {
				type: "observed",
				facts: await runnerFacts(machineId, reads),
			});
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
	async function runnerFacts(machineId: string, reads?: SettleReads): Promise<RunnerFacts> {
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
				claimed: false,
				queued: false,
				revoked,
				drained,
				covered: true,
				signedIn: true,
			};
		}
		let attachments = options.attachments?.();
		let id = plannerItem(documentId);
		let holder = attachments?.holding(documentId);
		let here = holder?.machineId === machineId;
		let person = plannerPerson(machineId, documentId);
		let held = await poolHeld(machineId, await reads?.active());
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
			saveWordAwaited: here && !!attachments?.saveWordAwaited(documentId),
			runs: Math.max(0, held.runs - left),
			runStarted: await runStarted(machineId),
			claimed: here || await runStarted(machineId, true),
			queued: poolQueue.waiting().some(item => item.documentId === documentId),
			revoked,
			drained,
			covered: await runnerCovers(machineId, documentId, reads),
			signedIn: person === undefined || auth.sessions.signedIn(person),
		};
	}
	/**
	 * The person a runner's document's Planner runs for there: whoever holds it there, else whoever
	 * the line placed it there for, else whoever its runner was leased for.
	 */
	function plannerPerson(machineId: string, documentId: string): string | undefined {
		let holder = options.attachments?.()?.holding(documentId);
		if (holder?.machineId === machineId) return holder.userId;
		let id = plannerItem(documentId);
		return poolQueue.admittedTo(machineId).find(item => item.id === id)?.userId
			?? runnerLease(runnerOf(machineId))?.userId;
	}
	/** A span for the server's log, in whole seconds, none below 0 where the clock stepped back. */
	let seconds = (ms: number) => `${Math.max(0, Math.round(ms / 1_000))}s`;
	/**
	 * How long a pool machine's runner stays with nothing of its document to do before it is released
	 * (`runnerReleaseTime`), from its connection's labels. Read at once, with no wait, so a runner's
	 * step decides on the state its caller saw.
	 */
	function runnerReleaseMs(machineId: string): number {
		return runnerReleaseTime(
			connections.newest(machineId)?.about?.capabilities,
			options.poolRunnerReleaseMs,
			!!auth.config.snapshotImages,
		);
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
		let releaseMs = runnerReleaseMs(machineId);
		let from = runnerOf(machineId);
		let now = auth.clock();
		let { state, effects } = step(
			from,
			event,
			now.getTime(),
			releaseMs,
			monotonic(),
		);
		let snapshotLossDocument: string | undefined;
		// What storage must hold first: the step is committed only once it does.
		for (let effect of effects) {
			if (
				auth.config.snapshotImages && options.snapshotStore && effect.type === "notice"
				&& effect.why === "gone" && effect.document
				&& (effect.notice === "unsaved-dropped" || effect.notice === "unconfirmed-dropped")
			) {
				let marked = await auth.storage.machines.editSnapshots(
					options.lease(),
					effect.document,
					machineId,
					view => markSnapshotLoss(view, now.getTime()),
				);
				if (marked) snapshotLossDocument = effect.document;
			}
			if (effect.type === "persist-lease" && effect.builder !== undefined) {
				let leasing = leasingBuilders.get(effect.builder);
				// Its lease runs from this step, as its runner's does: one instant for both clocks.
				let builder = leasing && {
					...leasing.builder,
					leasedAt: now,
					expiresAt: new Date(now.getTime() + POOL_BUILDER_LIFE_MS),
				};
				let ok = !!leasing && !!builder && builder.machineId === machineId
					&& await auth.storage.machines.leaseBuilder(
						options.lease(),
						builder,
						now,
						leasing.tokenHash,
						leasing.everyMs,
					).catch(error => {
						console.error("chopin: could not lease a pool machine as a builder -", error);
						return false;
					});
				if (!ok) return false;
				builderChecks.set(machineId, performance.now() + BUILDER_RECHECK_MS);
			} else if (effect.type === "persist-lease") {
				let lease = effect.lease;
				// Written within its bound, or not at all: storage that can't throws, and nothing changes.
				let ok = !!lease && await auth.storage.machines.lease(
					options.lease(),
					machineId,
					{
						key: lease.key,
						document: lease.document,
						userId: lease.userId,
					},
					now,
					POOL_LEASE_WITHIN_MS,
				);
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
		// The OS of the Planner this runner had, read before what this step carries out takes its line
		// item, and maybe its machine's last connection, away: the start breaker its miss or try is of.
		let starting = runnerDocument(from);
		let startingOs = starting === undefined ? undefined : plannerOs(starting, machineId);
		let osBefore = (documentId: string | undefined) =>
			documentId === starting && startingOs ? startingOs : plannerOs(documentId, machineId);
		runners().set(machineId, state);
		runnerChanged(machineId);
		// A check held for its Planner's word on its last turn lasts only while that wait does, on this
		// runner, with that Planner keeping it. Once it ends with no save (`resume-turns`), what it held
		// asks no other runner, and runs there; ended by a save, or by the runner or Planner going, it
		// goes, as the Planner's stop or move wakes what waits.
		let hold = saveWordHolds.get(machineId);
		if (hold && (runnerDocument(state) !== hold.document || saveWordWait(state) !== hold.due)) {
			saveWordHolds.delete(machineId);
			if (effects.some(effect => effect.type === "resume-turns")) {
				plannerChanged(hold.document);
				options.resumeTurns?.(hold.document);
			}
		}
		forgetUnreported(machineId);
		for (let effect of effects) {
			if (effect.type === "released" || effect.type === "planner-started" && admits(state)) {
				if (effect.document) plannerRequests.delete(effect.document);
			}
		}
		for (let effect of effects) {
			switch (effect.type) {
				case "requeue-or-report": {
					let lost = poolQueue.machineLost(machineId, effect.kind);
					for (let [id, value] of poolUnclaimed) {
						if (value.machineId !== machineId) continue;
						if (effect.kind !== undefined && value.item.kind !== effect.kind) continue;
						poolUnclaimed.delete(id);
						lost.push(value.item);
					}
					for (let item of lost) yielding.delete(item.id);
					lostWith.set(machineId, [...lostWith.get(machineId) ?? [], ...lost]);
					break;
				}
				case "notice":
					if (!effect.document) break;
					console.info(
						`chopin: pool runner notice machine=${machineId} document=${effect.document} `
							+ `notice=${effect.notice}${effect.why ? ` reason=${effect.why}` : ""}`,
					);
					if (effect.notice === "start-deadline" || effect.notice === "start-failed") {
						runnerStartMissed(effect.document, machineId, effect.notice, osBefore(effect.document));
					} else if (effect.notice === "signed-out") {
						let person = plannerPerson(machineId, effect.document);
						let user = person === undefined ? undefined : await auth.storage.users.get(person);
						options.plannerNotice?.(
							effect.document,
							NOTICES["signed-out"](user?.login ?? person ?? "someone", auth.config.origin),
						);
					} else if (effect.why === "gone" && snapshotLossDocument === effect.document) {
						options.attachments?.()?.forgetUnsaved(effect.document);
						await settleSnapshotLoss(effect.document, machineId);
					} else if (effect.why === "gone" && effect.notice === "unsaved-dropped") {
						lostUnsaved(effect.document, true);
					} else {
						options.plannerNotice?.(
							effect.document,
							effect.notice === "unconfirmed-dropped"
								? NOTICES["restart-unconfirmed"]()
								: NOTICES["closed-unsaved"](plannerTurns.get(machineId)?.unsaved),
						);
					}
					break;
				case "planner-started":
					snapshotStartWaiters.delete(machineId);
					snapshotRestoreStages.delete(machineId);
					// It started: its misses so far are forgiven, and Planners start on the pool.
					if (effect.document) {
						forgetStart(effect.document);
						toldLost.delete(effect.document);
					}
					plannerStartedOnPool(osBefore(effect.document));
					break;
				case "closed":
					if (effect.builder !== undefined) {
						console.info(
							`chopin: pool builder closed machine=${machineId} lease=${effect.builder} `
								+ `reason=${effect.why} leased=${seconds(effect.leasedMs)}`,
						);
						// A build that ended any way but with its base recorded left none. One that ended is no
						// longer wanted at the revision it read; one whose machine was lost waits again.
						let lost = effect.why === "gone";
						let key = baseBuilds?.building(effect.builder);
						let carried = baseBuilds?.carried(effect.builder);
						baseBuilds?.ended(effect.builder, lost ? "lost" : "none");
						if (!lost && key && carried !== undefined) fulfilWanted(key, carried);
						break;
					}
					console.info(
						`chopin: pool runner closed machine=${machineId} document=${effect.document} `
							+ `reason=${effect.why} leased=${seconds(effect.leasedMs)} attached=${
								effect.attachedMs === undefined ? "never" : seconds(effect.attachedMs)
							}`,
					);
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
		// A Planner that stopped starting here without attaching or missing (its runner went, or
		// closed for its document's sake): if it was the start breaker's try, another may try. One
		// that attached or missed has already told the breaker so.
		if (starting !== undefined && startingDispatched(from) && !startingDispatched(state)) {
			breakerStep({ type: "probe-ended", document: starting }, osBefore(starting));
		}
		// One that waits for its person to sign in again tells nothing of the pool: if it was the
		// start breaker's try, the next Planner to take a runner is.
		let waiting = runnerDocument(state);
		if (waiting !== undefined && waitsForSignIn(state) && !waitsForSignIn(from)) {
			breakerStep({ type: "probe-refused", document: waiting }, plannerOs(waiting, machineId));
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
	/**
	 * Once every GitHub App token this process handed a spent runner has ended (each confirmed revoked,
	 * or past its lifetime by elapsed time), records so, so a later writer's fence can trust it. Storage
	 * writes it only under the writer lease the runner was leased under: a process that took over
	 * meanwhile doesn't know the tokens and records nothing.
	 */
	async function recordTokensEnded(machineId: string) {
		try {
			await appTokens?.whenSettled(machineId);
			await auth.storage.machines.markTokensEnded(options.lease(), machineId);
		} catch (error) {
			console.error("chopin: could not record a spent runner's App tokens ended -", error);
		}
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
					await auth.storage.machines.spend(options.lease(), machineId, auth.clock());
					snapshotStartWaiters.delete(machineId);
					snapshotRestoreStages.delete(machineId);
				} catch (error) {
					console.error("chopin: could not spend a pool machine -", error);
					return false;
				}
				void recordTokensEnded(machineId);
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
		stopEpochs.delete(machineId);
		return true;
	}
	/**
	 * End a runner's Planner's copy there: its link closes, its credentials, App tokens, repository
	 * login and hold end, its place in the line goes, and its connector hears it left, so it removes
	 * what it kept. False where it can't be now: its runner still owes it, and it is ended again.
	 * One the machine couldn't start for want of restoring its saved files (`sentBack`), or whose
	 * restore there missed its start deadline, goes back in line where it stood, with its person's
	 * turn, before anyone's ask for it places it anew.
	 */
	async function endRunnerPlanner(machineId: string, documentId: string): Promise<boolean> {
		let id = plannerItem(documentId);
		runnerStops.set(id, machineId);
		bumpStopEpoch(machineId, documentId);
		try {
			await endLaunchCopy(machineId, { kind: "planner", id, documentId });
		} catch (error) {
			console.error("chopin: could not end a runner's Planner -", error);
			return false;
		}
		let runner = runnerOf(machineId);
		let retryRestore = snapshotRestoreStages.get(machineId) === documentId
			&& runnerCloseWhy(runner) === "start-deadline";
		if ((sentBack.get(id) === machineId || retryRestore) && poolQueue.machineOf(id) === machineId) {
			poolQueue.requeue(id);
		} else poolQueue.release(id);
		plannerStopped(machineId, documentId);
		snapshotRestoreStages.delete(machineId);
		if (plannerRequests.has(documentId)) {
			let channel = await auth.storage.channels.get(documentId);
			if (channel) poolPlannerMachine(channel);
		}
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
		sentBack.delete(id);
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
		return documentOs(needs, options.poolDefaultNeeds);
	}
	let plannerRequests = new Map<string, string | undefined>();
	/**
	 * By runner, the document a check told to wait for its Planner's word on its last turn, on a
	 * closing runner its Planner keeps (`turnHeldAt`), and the wait it was told to wait for (by its
	 * deadline, `due`): a turn's, a Build press's, or any other. Each is kept as it is told, so the end
	 * of that wait finds it, however soon it comes, and only that wait's.
	 */
	let saveWordHolds = new Map<string, { document: string; due: number }>();
	/**
	 * Each document's Planner's start, as one record, so it all ends at once (`forgetStart`): how
	 * many runners in a row it didn't start on, and why it last didn't where its machine said
	 * (`StartFailure.reason`); since when it stalled for missing too often (`POOL_START_MISSES`),
	 * until someone asks for it again; and why it is starting again
	 * (`PlannerAttachment.again`), until it attaches.
	 */
	let starts = new Map<string, DocumentStart>();
	/**
	 * The documents an operator's reset of the start breaker let start again but hasn't asked for yet:
	 * a reset that couldn't, as while the database is away, asks for them when sent again.
	 */
	let resetAsks = new Set<string>();
	/**
	 * A document's Planner's start ends: it attached, nobody has used its document for a while (unless
	 * it stalled), its document was deleted, an operator reset the pool's start breaker, or someone
	 * asked for a stalled one again. Every record of it goes:
	 * its own (`starts`), and what each machine said or Chopin saw of starting it
	 * (`forgetStartFailure`).
	 */
	function forgetStart(documentId: string) {
		starts.delete(documentId);
		forgetStartFailure(documentId);
	}
	/** Since when a document's Planner stalled for missing its start too often, if it did. */
	function stalledSince(documentId: string) {
		return starts.get(documentId)?.stalledAt;
	}
	/**
	 * A document's Planner didn't start on its runner, which closes: by its deadline, or its backend
	 * exited first (`how`). Its people are told it moved to a new machine, and why where its machine
	 * said; after `POOL_START_MISSES` in a row, it takes no new machine until someone asks for it
	 * again, and its status says why, as a crash loop backs off. The pool's start breaker counts it
	 * unless the machine last said it was the person's to fix (`START_FAILURE_SIDE`).
	 */
	function runnerStartMissed(
		documentId: string,
		machineId: string,
		how: "start-deadline" | "start-failed",
		os: RunnerOs,
	) {
		if (
			snapshotStartWaiters.has(machineId) || snapshotRestoreStages.get(machineId) === documentId
		) return;
		let said = startFailures.get(documentId)?.get(machineId);
		if (!said || START_FAILURE_SIDE[said.kind] === "machine") {
			breakerStep({ type: "miss", document: documentId, machine: machineId }, os);
		}
		let missed = (starts.get(documentId)?.missed ?? 0) + 1;
		let why = said ? { why: said.reason } : {};
		// A wake typing started takes one machine: missed there, it moves to no other, and the next
		// message asks again.
		let typed = typingWakes.delete(documentId);
		typingLeased.delete(documentId);
		if (missed < POOL_START_MISSES) {
			let again: AgainReason = how === "start-deadline" ? "start-moved" : "start-failed";
			starts.set(documentId, { missed, ...why, again });
			if (typed) {
				forgetPlannerRequest(documentId);
				return;
			}
			options.plannerNotice?.(
				documentId,
				NOTICES[how === "start-deadline" ? "start-moved" : how](said?.reason),
			);
			return;
		}
		// Stalled, it starts no more until someone asks: its status says so, not that it starts again.
		starts.set(documentId, { missed, ...why, stalledAt: auth.clock().getTime() });
		options.plannerNotice?.(documentId, NOTICES["start-stalled"](said?.reason));
		options.plannerStatus?.(documentId);
	}
	/** What the server log says as the pool's start breaker changes. */
	const BREAKER_WORDS: Record<StartBreakerChange, string> = {
		opened: `opened: Planners didn't start on ${POOL_START_BREAKER_MISSES} runners in a row, for `
			+ `${POOL_START_BREAKER_DOCUMENTS} documents or more; no Planner takes a runner until it `
			+ "tries one again",
		reopened: "stays open: its try failed too, so it waits twice as long before the next",
		rearmed:
			"stays open: its try ended without starting or failing, so it waits again before the next",
		"half-open": "is half-open: one Planner may try a runner",
		trying: "is trying one Planner on a runner; the rest wait for how it goes",
		closed: "closed: Planners take runners again",
	};
	/**
	 * The pool's start breakers (`start-breaker.ts`), one per OS: a fault every VM of one image shares
	 * holds back only the Planners of that OS. The routes feed them and read them, stepping them on
	 * the monotonic clock, so a step of the wall clock neither cuts a wait short nor stretches it.
	 */
	let startBreakers: Record<RunnerOs, StartBreaker> = {
		linux: CLOSED_BREAKER,
		windows: CLOSED_BREAKER,
	};
	/**
	 * When each OS's breaker last opened, as the wall clock read then: what people are shown, kept as it
	 * was however the wall clock steps after.
	 */
	let breakerOpened: Record<RunnerOs, number> = { linux: 0, windows: 0 };
	/**
	 * When an OS's open breaker opened and tries again, as the wall clock reads them: its try's time is
	 * the wait it has left on the monotonic clock, from the wall clock's now.
	 */
	function breakerTimes(os: RunnerOs) {
		let state = startBreakers[os];
		if (state.phase === "closed") return undefined;
		return {
			openedAt: breakerOpened[os],
			retryAt: auth.clock().getTime() + state.retryAt - monotonic(),
		};
	}
	/**
	 * The start breakers as the pool's demand and the Runners page tell them: each OS's
	 * (`startBreakers`), and one for the pool (`startBreaker`, as before them): closed while every
	 * OS's is, or else the OS's whose starts are held back, the one that tries again first.
	 */
	function breakerViews() {
		let held = RUNNER_OSES.filter(os => startBreakers[os].phase !== "closed")
			.toSorted((a, b) => retryOf(startBreakers[a]) - retryOf(startBreakers[b]));
		return {
			startBreaker: held.length
				? { ...breakerView(startBreakers[held[0]!], breakerTimes(held[0]!)), os: held[0]! }
				: breakerView(CLOSED_BREAKER),
			startBreakers: Object.fromEntries(
				RUNNER_OSES.map(os => [os, breakerView(startBreakers[os], breakerTimes(os))]),
			) as Record<RunnerOs, ReturnType<typeof breakerView>>,
		};
	}
	/**
	 * Steps the start breaker of `os`, or every OS's where none is named (the clock, a reset),
	 * telling what changed. Only a settle tells them the time (`probe-due`), so what reads them
	 * changes nothing.
	 */
	function breakerStep(event: StartBreakerEvent, os?: RunnerOs) {
		let changed = false;
		for (let each of os ? [os] : RUNNER_OSES) {
			let { state, change } = stepBreaker(startBreakers[each], event, monotonic());
			if (change === "opened") breakerOpened[each] = auth.clock().getTime();
			startBreakers[each] = state;
			if (!change) continue;
			changed = true;
			console.warn(`chopin: the pool's ${each} start breaker ${BREAKER_WORDS[change]}`);
		}
		if (changed) startBreakerChanged();
	}
	/**
	 * The OS a document's Planner runs on, for the start breaker it counts toward: its machine's,
	 * as that machine last said, or else its line item's.
	 */
	function plannerOs(documentId: string | undefined, machineId?: string): RunnerOs {
		let labels = machineId
			? poolLabels(connections.newest(machineId)?.about?.capabilities)
			: undefined;
		if (labels?.ok) return labels.labels.os;
		let item = documentId === undefined
			? undefined
			: [...poolQueue.admitted(), ...poolQueue.waiting()]
				.find(value => value.kind === "planner" && value.documentId === documentId);
		return osOf(item?.needs);
	}
	/** Whether a document's Planner, on `os`, may take a runner now (`leasable`). */
	function plannerLeasable(documentId: string, os: RunnerOs) {
		return breakerLeasable(startBreakers[os], documentId);
	}
	/**
	 * The start breaker holding a document's Planner back now, if one does: it waits in line for a
	 * runner, none is open for it, and its OS's breaker lets it ask for none (`runnerWaits`): while
	 * open, every Planner; while half-open, every one but its try.
	 */
	function breakerHolding(documentId: string) {
		if (typingWakeSpent(documentId, monotonic())) return undefined;
		let item = poolQueue.waiting().find(value =>
			value.kind === "planner" && value.documentId === documentId
		);
		if (!item) return undefined;
		let os = osOf(item.needs);
		let breaker = startBreakers[os];
		if (breaker.phase === "closed" || breaker.probe === documentId) return undefined;
		let open = liveRunner(runnerKey(documentId, item.userId));
		if (open && !closing(open)) return undefined;
		return runnerWaits().some(value => value.item.documentId === documentId)
			? undefined
			: { os, openedAt: breakerOpened[os] };
	}
	/** A Planner attached on the pool: Planners start there, and the breaker closes. */
	function plannerStartedOnPool(os: RunnerOs) {
		breakerStep({ type: "attach" }, os);
	}
	/**
	 * Every document whose Planner waits hears where it stands now, its runner's status with it,
	 * and the line looks again.
	 */
	function startBreakerChanged() {
		for (let item of poolQueue.waiting()) {
			if (item.kind !== "planner") continue;
			options.plannerStatus?.(item.documentId);
			options.runnerChanged?.(item.documentId);
		}
		connections.wakePool();
	}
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
	 * life is up, whether or not a settle has told it yet (`closingAt`). A change of what its
	 * document needs it hears from the settle that saving them waits for (`needsChanged`).
	 */
	function closing(machineId: string) {
		let state = runners().get(machineId);
		return !!state && closingAt(state, auth.clock().getTime(), true);
	}
	/**
	 * Whether a runner's Planner takes no turn there now (`turnHeldAt`): it closes, unless its
	 * Planner holds files it hasn't saved, which keeps it and its turns there until a save covers
	 * them.
	 */
	function turnHeld(machineId: string) {
		let state = runners().get(machineId);
		return !!state && turnHeldAt(state, auth.clock().getTime(), true, monotonic());
	}
	/**
	 * Whether a pool machine may take `item` as a runner: never once spent; as a document's runner,
	 * only its own key's items, and nothing new once it closes or is gone; as a spare, not draining,
	 * an item whose key has no live runner (its last one is spent, every copy taken from it ended),
	 * if the spare was made at the pool's size for the item's OS.
	 */
	function runnerTakes(machineId: string, connection: Connection, item: PoolItem) {
		let state = runnerOf(machineId);
		let key = runnerKey(item.documentId, item.userId);
		if (!spare(state)) return admits(state) && !closing(machineId) && runnerOfKey(state, key);
		if (item.kind === "planner" && !plannerCanLease(item)) return false;
		return !liveRunner(key)
			&& madeAt(connection.about?.capabilities, osOf(item.needs), poolCores[osOf(item.needs)]);
	}
	function plannerCanLease(item: PoolItem) {
		return plannerRequests.has(item.documentId)
			&& plannerLeasable(item.documentId, osOf(item.needs))
			&& !typingWakeSpent(item.documentId, monotonic())
			&& auth.sessions.signedIn(item.userId);
	}

	/**
	 * Until when no spare is leased, after storage failed to write a lease, or didn't within
	 * `POOL_LEASE_WITHIN_MS`: by this process's monotonic clock, never the server's, which can step
	 * back. Launches wait at their places meanwhile.
	 */
	let leasesPausedUntil = 0;
	/**
	 * A pool machine takes `item`: leased as the runner of its key first where it is a spare, in
	 * storage, before anything is offered it; false where it can't be, and nothing is offered.
	 * `busy` where storage didn't write the lease in time (`POOL_LEASE_WITHIN_MS`), or failed, or did
	 * so less than that long ago (`leasesPausedUntil`): nothing is offered, and the item may take a
	 * machine on a later try. A write that may have landed leaves the machine unread (`readBack`).
	 * `refused` where storage refused the lease though this spare could take it: nothing is offered,
	 * and the machine takes nothing until it is read back.
	 */
	async function leaseRunner(
		machineId: string,
		item: PoolItem,
	): Promise<boolean | "busy" | "refused"> {
		let key = runnerKey(item.documentId, item.userId);
		if (!spare(runnerOf(machineId))) {
			if (!admits(runnerOf(machineId)) || closing(machineId)) return false;
			if (!runnerOfKey(runnerOf(machineId), key)) return false;
			// Taken only where the step took it: its life may be up by now, and then it closed instead.
			let admitted = await runnerEvent(machineId, { type: "admit", kind: item.kind });
			return admitted !== false && admits(runnerOf(machineId));
		}
		if (item.kind === "planner" && !plannerCanLease(item)) return false;
		// Storage just failed to write one in time: every machine's poll would wait as long again.
		if (performance.now() < leasesPausedUntil) return "busy";
		if (item.kind === "planner") await settleSnapshotLoss(item.documentId);
		let threw = false;
		let leased = await runnerEvent(machineId, {
			type: "lease",
			key,
			document: item.documentId,
			userId: item.userId,
			kind: item.kind,
		}).catch((error: unknown) => {
			threw = true;
			leasesPausedUntil = performance.now() + POOL_LEASE_WITHIN_MS;
			// Unless storage says nothing was written, the lease may have landed (a COMMIT whose answer
			// was lost, or one still running): the machine takes nothing until it is read back.
			if (!(error instanceof WriteGivenUp) || error.ended) {
				let waiting = { ended: !(error instanceof WriteGivenUp), reading: false };
				unread.set(machineId, waiting);
				void (error as WriteGivenUp).ended?.finally(() => waiting.ended = true);
			}
			console.error(
				`chopin: pool machine ${machineId} wasn't leased now; its launch keeps its place in line, and no runner is leased for ${POOL_LEASE_WITHIN_MS} ms -`,
				error,
			);
			return undefined;
		});
		// What the step committed decides: one that threw after its lease was written took it.
		let took = leased !== false && runnerOfKey(runnerOf(machineId), key);
		if (!took && threw) return "busy";
		if (!took && leased === false) {
			// Storage holds this machine, or the item's key, as this process doesn't know.
			unread.set(machineId, { ended: true, reading: false });
			console.error(
				`chopin: storage refused to lease pool machine ${machineId}, which the server took for a spare; its launch keeps its place in line, and the machine takes nothing until it is read back`,
			);
			return "refused";
		}
		// A half-open breaker's one try: the first Planner to take a runner once it is.
		if (took && item.kind === "planner") {
			breakerStep({ type: "try", document: item.documentId }, osOf(item.needs));
		}
		// A wake typing started has its one machine now, however that machine ends.
		if (took && item.kind === "planner" && typingWakes.has(item.documentId)) {
			typingLeased.add(item.documentId);
		}
		return took;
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
	 * Whether a machine may take an item from the line: it is a pool machine, the item's runner (or
	 * a spare it may lease), whose connection serves the repository, runs launches apart from one
	 * another (the guests header), has every capability the item's document needs (with the pool's
	 * default OS), and runs Planners where the item is one. A build or investigation goes there only
	 * where the App reads the repository for its requester, as it starts from what the App read
	 * (`sourceFor`, `appReaches`, asked before admission: `knowReach`).
	 */
	let snapshotNeeds = new Map<string, string>();
	let snapshotHelpers = new Set<string>();
	let snapshotStartWaiters = new Set<string>();
	/**
	 * Each machine's wake of a Planner from its repository's base, by machine, until its ready report
	 * says how far the branch moved since: the base's commit, and the wake, one per machine and chain
	 * (a pool machine runs one document's Planner, and a reset starts a new chain).
	 */
	let baseWakes = new Map<string, { document: string; baseCommit: string; wake: string }>();
	/** The base wakes whose ready report was taken: a grant renewed for one doesn't arm it again. */
	let baseWakesTold = new Set<string>();
	let snapshotRestoreStages = new Map<string, string>();
	/**
	 * The Planners a machine couldn't start for want of restoring their saved files, by item, and that
	 * machine, until their copy there ends (`endRunnerPlanner`, tried again while it can't).
	 */
	let sentBack = new Map<string, string>();
	let snapshotWaitNotices = new Map<string, string>();

	function snapshotPlacementAllows(
		machineId: string,
		capabilities: string[] | undefined,
		document: string,
	) {
		if (!auth.config.snapshotImages || !snapshotNeeds.has(document)) return true;
		let labels = poolLabels(capabilities);
		return !!options.snapshotStore && snapshotHelpers.has(machineId) && labels.ok
			&& labels.labels.os === "linux";
	}

	function lineTakes(machineId: string, item: PoolItem) {
		let connection = connections.newest(machineId);
		if (
			!connection || !isPool(connection) || !takesGuests(connection)
			|| !serves(connection, item.repositoryId) || !runnerTakes(machineId, connection, item)
			|| !snapshotPlacementAllows(machineId, connection.about?.capabilities, item.documentId)
		) return false;
		if (lacking(connection.about?.capabilities, needsOnPool(item.needs)).length) return false;
		if (item.kind === "planner" && !runsPlanners(connection)) return false;
		return item.kind === "planner"
			|| reaches(reachKey(appReader(item.userId), item.repositoryId));
	}
	/**
	 * Ask GitHub, with the App, whether it reads each repository for the person a build or
	 * investigation waiting in the line or admitted to it waits for (`appReaches`), once each while
	 * the answer is held, so the line can tell what the machine may take and keep.
	 */
	async function knowReach(connection: Connection) {
		if (!isPool(connection) || !takesGuests(connection)) return;
		let asked = new Set<string>();
		// What it runs already too: someone's work stays only while it may still take it.
		for (let item of [...poolQueue.admittedTo(connection.machineId), ...poolQueue.waiting()]) {
			if (item.kind !== "run") continue;
			let key = `${item.userId}\n${item.repositoryId}`;
			if (asked.has(key)) continue;
			asked.add(key);
			let channel = await auth.storage.channels.get(item.documentId);
			if (!channel) continue;
			await appReaches(item.userId, {
				id: channel.repositoryId,
				owner: channel.repositoryOwner,
				name: channel.repositoryName,
			});
		}
	}
	/**
	 * Whether a machine has room for `item` beside what it was admitted, within the limits its owner
	 * (or the operator) set and its connector reports, less what it holds that Chopin didn't place
	 * there (`held`) and what Chopin started there by itself: an investigation runs alone; a build
	 * takes one of its build slots; and every launch takes its agent's memory and the reserve beside
	 * it within the machine's memory limit. A connector that holds a runner's launches under one
	 * budget (`sharedBudget`: its Planner's memory is reclaimed last, and a build or investigation is
	 * ended first when memory runs out, unless it lowered its own out-of-memory score; only its
	 * document's launches run there) has them share its memory limit instead: there it runs one
	 * Planner and its build slots, whatever their sizes. The connector's own admission still decides
	 * last.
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
		// A connector from before resources sizes nothing, and one with a runner's shared budget shares
		// its limit among them: one Planner and its build slots.
		if (!applied || applied.sharedBudget) {
			return item.kind === "run" || !admitted.some(value => value.kind === "planner");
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
	/** What every refusal names: never a release too old. */
	let recommended = releaseToInstall(options.connectorVersion);
	/** Revoke one of a person's machines; with `token`, as the machine revoking itself with it. */
	function revokeMachine(machineId: string, userId: string, token?: string) {
		return auth.machines.revoke(machineId, userId, token).catch((error: unknown) => {
			if (error instanceof MachineCutoffError) return error;
			throw error;
		});
	}
	function cutoffIncomplete(error: MachineCutoffError, again: string, listed: object = {}) {
		return json({
			error: "machine-store-unavailable",
			message: "The machine is disconnected, but Chopin couldn't turn off its database login yet ("
				+ `${error.reason}). Chopin keeps trying; ${again} to check now.`,
			...listed,
		}, 503);
	}
	let changed = (id: string) => {
		void auth.storage.channels.get(id).then(
			channel => channel && connections.wake(channel.repositoryId),
			() => {},
		);
		options.changed(id);
	};
	/** The runs this process saw end, so a credential checked as one ended isn't handed out. */
	let endedRuns = new EndedRuns();
	/**
	 * A run, a build or an investigation, ended here at its attempt `attempt` (an investigation's):
	 * nothing more is handed out for it, and its login to its repository's database ends, whichever
	 * machine holds it, unless a later attempt of the run, retried since, asked for it.
	 */
	function runEnded(runId: string, attempt?: number) {
		endedRuns.ended(runId);
		void options.repositoryStores?.runEnded(runId, attempt).catch(error => {
			console.error(
				"chopin: could not end an ended run's database login; the sweep ends it -",
				error instanceof MachineStoreRefusal
					? error.message
					: "the database server is out of reach",
			);
		});
	}
	let service = new Experiments(
		auth.storage.experiments,
		options.lease,
		changed,
		() => auth.clock().getTime(),
		runEnded,
	);
	/**
	 * Whether a run on a machine still runs: a build, investigation or prototype Chopin still has on
	 * its document, and, given what was handed out for one attempt of it (`said`), at that attempt
	 * (`sameAttempt`). Its AI launch ends with it.
	 */
	async function runLive(
		runId: string,
		documentId: string | undefined,
		said?: { attempt?: number },
	) {
		let run = await launchRun(runId, documentId);
		return run !== undefined && (said === undefined || sameAttempt(said.attempt, run.attempt));
	}
	/** Image hashes each spike run uploaded; a run may only cite its own screenshots. */
	let uploads = new Map<string, Set<string>>();
	function browser(session: AuthenticatedSession): Caller {
		return {
			userId: session.user.id,
			use: async operation => (await auth.sessions.use(session, operation)).value,
		};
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
	/**
	 * What a route does once its answer is final, past `stillAsked` as `route` returns it: nothing it
	 * does there outlives a refusal of the answer.
	 */
	let onAnswered = new WeakMap<Request, () => void>();
	/**
	 * The machine whose token `request` bears, or carries as `token` (a token exchange's actor),
	 * which `stillAsked` checks again before it answers.
	 */
	async function machineOf(request: Request, token = bearer(request)) {
		let machine = await machineRefusal(() => auth.machines.authenticate(token));
		askedAs.set(request, machine);
		return machine;
	}
	/**
	 * Refuses unless the machine `request` took a token for (`machineOf`) still has that token: what
	 * such a request is handed, or told it wrote, goes out only while it does.
	 */
	async function stillAsked(request: Request) {
		let asked = askedAs.get(request);
		if (
			asked
			&& !sameToken(await machineRefusal(() => auth.machines.current(asked.id)), asked.tokenHash)
		) fail("machine-revoked");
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
	/**
	 * Whether a connection may take work on a document now: a pool machine that takes new work (it
	 * isn't draining), runs launches apart from one another (the guests header), and has every
	 * capability the document needs.
	 */
	async function mayTake(connection: Connection, documentId: string) {
		return isPool(connection) && takesGuests(connection) && await covers(connection, documentId);
	}
	/** Whether a pool connection's machine has every capability a document needs. */
	async function covers(connection: Connection, documentId: string) {
		let channel = await auth.storage.channels.get(documentId);
		return !!channel && !lacking(connection.about?.capabilities, needsOnPool(channel.needs)).length;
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
	 * Where a build or investigation of a document waits: the line every pool machine takes from
	 * (`poolPlace`), while some pool machine could ever take it, with the App, which it starts from
	 * what it read for its requester: a paired one, connected or not, so it waits there for one, with
	 * every capability the document needs. Refused up front otherwise: `no-capable-machine`, naming
	 * what none has, when only the document's needs stand in the way, else `no-workspace`.
	 */
	async function takers(_owner: string, _repositoryId: string, documentId: string) {
		await readPoolRunners();
		let channel = await auth.storage.channels.get(documentId);
		if (!channel) fail("not-found");
		// A spent pool machine takes nothing ever again.
		let able = options.app ? (await auth.storage.machines.pool()).filter(unspent) : [];
		if (!able.length) return [];
		let needs = needsOnPool(channel.needs);
		if (able.some(machine => !lacking(machine.capabilities, needs).length)) return [poolPlace];
		let missing = needs.filter(need => !able.some(machine => machine.capabilities?.includes(need)));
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
	 * for within `RETRY_FRESH_MS` is forgotten: it was asked for then, not now. Timed on this
	 * process's monotonic clock, as every wait below that only this process keeps. Forgotten with a
	 * restart.
	 */
	let retryAsked = new Map<string, Map<string, number>>();
	const RETRY_FRESH_MS = 60_000;
	function takeRetries(machineId: string, listed: Set<string>) {
		let asked = retryAsked.get(machineId);
		if (!asked) return [];
		let now = monotonic();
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
	 * runs their Planner until one goes unused for its runner's release time (`plannerIdleMs`). On
	 * the monotonic clock, so a step of the wall clock neither puts a document in use to sleep nor
	 * keeps an unused one's Planner past its time. Forgotten with a restart.
	 */
	let inUse = new Map<string, number>();
	/**
	 * The machine the line gave each document's Planner to, kept while that machine can run it, so a
	 * working Planner never moves just because another machine came online.
	 */
	let defaults = new Map<string, string>();
	/**
	 * The documents whose unused Planner is being stopped now (`plannersIdle`): from the moment the
	 * stop is decided until it is done, no turn starts on that Planner (`runnerTurnStart`) and it
	 * isn't placed again (`mayQueuePlanner`), so a stop never cuts a turn and never withdraws a
	 * placement made while it ran.
	 */
	let idleStopping = new Set<string>();
	/**
	 * Documents whose unused check is already in flight (`plannersIdle`): a second overlapping sweep
	 * skips them rather than racing the first, while `inUse` stays set until `decide()` commits so a
	 * concurrent `settlePool` never tears the Planner down before `decide()` runs.
	 */
	let idleChecking = new Set<string>();
	/**
	 * Monotonic order in which `plannersIdle` last read a due document's OS from storage, so a large
	 * batch of long-timeout (Windows) documents never starves newer short-timeout (Linux) documents
	 * under `MAX_IDLE_OS_READS_PER_SWEEP`. Cleared when the document leaves `inUse`.
	 */
	let idleCheckSeq = 0;
	let idleCheckedOrder = new Map<string, number>();
	/**
	 * Monotonic stop counter per `(machineId, documentId)`: incremented whenever a Planner on
	 * `machineId` is stopped or yielded (`stopPlanners`, `endRunnerPlanner`, `endPoolCopy`). A poll
	 * records each offer's epoch before its awaits and drops any offer whose epoch moved or whose
	 * placement ended before the poll responds, even after `idleStopping`/`runnerStops` clear.
	 */
	let stopSeq = 0;
	let stopEpochs = new Map<string, Map<string, number>>();
	function stopEpochOf(machineId: string, documentId: string): number {
		return stopEpochs.get(machineId)?.get(documentId) ?? 0;
	}
	function bumpStopEpoch(machineId: string, documentId: string) {
		let byDoc = stopEpochs.get(machineId) ?? new Map<string, number>();
		byDoc.set(documentId, ++stopSeq);
		stopEpochs.set(machineId, byDoc);
	}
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
		let trail = trails.get(machineId)
			?? { since: auth.clock().getTime(), waitedFrom: monotonic(), launches: 0 };
		trails.set(machineId, trail);
		return trail;
	}
	/** Whether a machine has been waited on for `PLANNER_PATIENCE_MS` without attaching. */
	function stalled(trail: StartTrail) {
		return monotonic() - trail.waitedFrom >= PLANNER_PATIENCE_MS;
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
	 * Whether the App reads a repository for a person (`appReader`), by the repository id, as GitHub
	 * last said: when it was asked, and for how long it is relied on (`ms`).
	 */
	let reach = new Map<
		string,
		{ ok: boolean; asked: TwoClockMoment; ms: number; repository?: ReachRepository }
	>();
	/**
	 * Whether GitHub last said yes to a held check that still holds: an answer past its time is no
	 * answer until it is asked again (`knowReach`, before each admission and each Planner poll).
	 */
	function reaches(key: string) {
		let known = reach.get(key);
		return !!known?.ok && known.asked.left(known.ms) > 0;
	}
	let reaching = new Map<string, Promise<ReachRepository | undefined>>();
	/**
	 * Whether a pool machine can run a document's Planner for `user` now: connected for its
	 * repository, able to run Planners, running launches apart from one another (the guests header),
	 * with every capability the document needs, and taking new work (or draining while it keeps a
	 * busy one there).
	 */
	function readyFor(machineId: string, channel: ChannelRecord, user: string) {
		// A document's runner keeps its Planner, whatever the document needs now: once the runner no
		// longer has it, it closes, and the Planner stops there only when idle (`settleRunners`).
		let runner = runnerOf(machineId);
		if (spent(runner)) return false;
		let ours = runnerOfKey(runner, runnerKey(channel.id, user));
		return connections.machine(machineId).some(value =>
			isPool(value) && serves(value, channel.repositoryId) && runsPlanners(value)
			// A runner's own Planner stays while its runner keeps it: a drain closes the runner, which
			// stops it once saved, however long that takes (`runner-machine.ts`).
			&& (ours || !value.about?.draining || drainingKeeps(machineId, channel.id))
			&& (ours || !lacking(value.about?.capabilities, needsOnPool(channel.needs)).length)
			// A draining machine keeps a busy Planner, so its draining doesn't count here.
			&& !!value.about?.guests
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
		if (held?.disconnected && held.machineId) {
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
		return !!held?.disconnected && held.machineId === machineId;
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
	function mayQueuePlanner(channel: ChannelRecord | undefined): channel is ChannelRecord {
		return !!channel && plannerRequests.has(channel.id) && wantsPoolPlanner(channel)
			&& stalledSince(channel.id) === undefined && !idleStopping.has(channel.id);
	}
	/**
	 * Since when each Planner the line placed has been idle (no turn running, no question it waits
	 * on), by line item, on the monotonic clock, so one idle `POOL_PLANNER_YIELD_MS` may give its room
	 * to what waits.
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
		// Not while its idle stop withdraws its copy (`idleStopping`), even where the line admitted it:
		// an offer then would race that copy's end. Whoever asked meanwhile gets it once the stop ends.
		if (idleStopping.has(channel.id)) return undefined;
		let id = plannerItem(channel.id);
		let machineId = poolQueue.machineOf(id);
		let admitted = machineId && poolQueue.admittedTo(machineId).find(value => value.id === id);
		if (machineId && admitted && readyFor(machineId, channel, admitted.userId)) return machineId;
		// One whose machine is away while it is waited for, as it may only be restarting its connector,
		// stays there for that machine's next connection (`mayWait`).
		if (machineId && admitted && mayWait(machineId)) return machineId;
		if (machineId && admitted) movePoolPlanner(admitted, machineId);
		// Nor while the copy a machine it left holds isn't ended, or while a machine that held it
		// before a start may still come back (`recoverPool`, which nothing is admitted before).
		if (poolCopies.has(id) || poolUnclaimed.has(id)) return undefined;
		// Nor once its runner was released idle, or it missed its start too often, until someone asks
		// for it again.
		if (!mayQueuePlanner(channel)) return undefined;
		if (!poolRecovery) void recoverPool().catch(() => {});
		// It waits while some machine could take it, even while none is connected, so the pool's
		// demand shows it.
		if (!hasPool() && !connections.any()) return undefined;
		let placer = plannerRequests.get(channel.id) ?? channel.createdBy;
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
	async function settleSnapshotLoss(documentId: string, atLoss?: string): Promise<boolean> {
		let store = options.snapshotStore;
		if (!auth.config.snapshotImages || !store) return true;
		let machineStore = auth.storage.machines;
		let current = () =>
			machineStore.editSnapshots(options.lease(), documentId, undefined, ({ chain, state }) => ({
				result: { chain, state },
			}));
		let initial = await current();
		let pending = initial?.state;
		postSnapshotNotices(documentId, pending);
		if (
			!pending?.loss || pending.chain !== initial?.chain || pending.loss.settled
			|| (atLoss && pending.machineId !== atLoss)
		) return true;
		let channel = await auth.storage.channels.get(documentId);
		if (!channel || channel.archivedAt) return true;
		let found = await store.checkpointHead(
			channel.repositoryId,
			documentId,
			pending.chain,
			{
				generation: (pending.head?.generation ?? 0) + 1,
				baseId: pending.baseId,
				...(pending.baseContent ? { baseContent: pending.baseContent } : {}),
			},
		);
		let outcome = await machineStore.editSnapshots(
			options.lease(),
			documentId,
			pending.machineId,
			view => {
				let next = resolveSnapshotLoss(view, documentId, pending, found, auth.clock().getTime());
				return { ...next, result: { kind: next.result, state: next.state } };
			},
		);
		if (outcome?.kind === "pending") {
			if (atLoss) {
				console.warn(
					`chopin: snapshot loss settlement deferred machine=${atLoss} document=${documentId}; the next wake will retry`,
				);
			}
			return false;
		}
		let settled = outcome?.state ?? (await current())?.state;
		if (!settled?.loss?.settled) return !settled?.loss;
		if (
			outcome?.state?.notices?.some(notice => notice.id === `snapshot-loss:${pending.machineId}`)
		) {
			console.error(
				`chopin: snapshot loss machine=${pending.machineId} document=${documentId} decision=${outcome.kind} generation=${
					settled.head?.generation ?? 0
				}`,
			);
		}
		postSnapshotNotices(documentId, settled);
		return true;
	}

	let postingSnapshotNotices = new Set<string>();
	function postSnapshotNotices(documentId: string, state: SnapshotState | undefined) {
		let post = options.snapshotNotice;
		if (!post) return;
		for (let notice of state?.notices ?? []) {
			if (postingSnapshotNotices.has(notice.id)) continue;
			postingSnapshotNotices.add(notice.id);
			void post(documentId, notice).then(async posted => {
				if (!posted) return;
				await auth.storage.machines.editSnapshots(
					options.lease(),
					documentId,
					undefined,
					({ state }) => {
						if (!state?.notices?.some(candidate => candidate.id === notice.id)) {
							return { result: undefined };
						}
						let { notices, ...rest } = state;
						let left = notices.filter(candidate => candidate.id !== notice.id);
						return { result: undefined, state: left.length ? { ...rest, notices: left } : rest };
					},
				);
			}).catch(error => console.error("chopin: could not post a snapshot loss notice", error))
				.finally(() => postingSnapshotNotices.delete(notice.id));
		}
	}

	async function retrySnapshotNotices() {
		if (!auth.config.snapshotImages || !options.snapshotNotice) return;
		for (let documentId of await auth.storage.machines.snapshotNoticeDocuments()) {
			let state = await auth.storage.machines.editSnapshots(
				options.lease(),
				documentId,
				undefined,
				view => ({ result: view.state }),
			);
			postSnapshotNotices(documentId, state);
		}
	}

	const FORK_IMAGES_OFF =
		"This document starts from another document's saved point, which needs snapshot images, and they are off on this server. Its Planner starts once they are back on; to start it from the repository's base instead, reset the Planner.";
	const SNAPSHOT_WAIT_MESSAGE =
		"This Planner is waiting for a pool machine that can restore its saved files. It starts when one is ready.";

	function postSnapshotWait(documentId: string, chain: string) {
		if (!options.snapshotNotice || snapshotWaitNotices.get(documentId) === chain) return;
		snapshotWaitNotices.set(documentId, chain);
		void options.snapshotNotice(documentId, {
			id: `snapshot-wait:${documentId}:${chain}`,
			text: SNAPSHOT_WAIT_MESSAGE,
		})
			.then(posted => {
				if (!posted && snapshotWaitNotices.get(documentId) === chain) {
					snapshotWaitNotices.delete(documentId);
				}
			}).catch(error => {
				if (snapshotWaitNotices.get(documentId) === chain) snapshotWaitNotices.delete(documentId);
				console.error("chopin: could not post a snapshot wait notice", error);
			});
	}

	async function runnerSnapshotStart(
		documentId: string,
		machineId: string,
	): Promise<string | undefined> {
		let enabled = !!auth.config.snapshotImages;
		// Lock-free preflight first: once `snapshotMode` is set for `chain` (never cleared except when
		// `planner_reset_at` advances `chain`), or when snapshot images are off, attach preflight writes
		// nothing and a single-statement MVCC read equals the read-only serial order. Only a brand-new
		// legacy attach with snapshot images on falls through to fenced `editSnapshots` and re-checks.
		let preflight = async () => {
			let read = await auth.storage.machines.snapshotAttachState(documentId, machineId);
			if (!read) return undefined;
			let decision = decideSnapshotStart(read, documentId, enabled);
			if (!decision.writeLegacy) return decision.startup;
			return auth.storage.machines.editSnapshots(
				options.lease(),
				documentId,
				machineId,
				({ chain, state, machine }) => {
					let locked = decideSnapshotStart({ chain, state, machine }, documentId, enabled);
					return locked.writeLegacy
						? { result: undefined, mode: "legacy" }
						: { result: locked.startup };
				},
			);
		};
		let startup = await preflight();
		if (!startup) return undefined;
		// A fork starts only from the saved point it was made from: with images off, it waits, and says so.
		if (!enabled && startup.fork) {
			snapshotStartWaiters.add(machineId);
			await options.snapshotNotice?.(documentId, {
				id: `snapshot-disabled-fork:${documentId}:${startup.chain}`,
				text: FORK_IMAGES_OFF,
			});
			return FORK_IMAGES_OFF;
		}
		if (!enabled) {
			let posted = await options.snapshotNotice?.(documentId, {
				id: `snapshot-disabled:${documentId}:${startup.chain}`,
				text:
					"Snapshot images are off on this server. The Planner starts without restoring files from its earlier runs. "
					+ "Changes it makes now won't be kept in the snapshot store. "
					+ (startup.saved
						? "When snapshot images are back on, the next start restores the files from the last save."
						: "When snapshot images are back on, Chopin checks whether it can recover the last save."),
			});
			if (posted) snapshotStartWaiters.delete(machineId);
			else snapshotStartWaiters.add(machineId);
			return posted
				? undefined
				: "Chopin is waiting to tell this document that it can't restore its saved files.";
		}
		if (startup.blocked || startup.alias) {
			snapshotStartWaiters.add(machineId);
			return startup.blocked
				? "Chopin couldn't verify the restored files. Reset the Planner to start again from the repository's base."
				: "Chopin is waiting to confirm the restored files.";
		}
		if (startup.image && !snapshotStartWaiters.has(machineId)) return undefined;
		let waiting = await connections.locked("pool", async () => {
			let latest = await preflight();
			if (!latest || (latest.image && !snapshotStartWaiters.has(machineId))) return undefined;
			snapshotStartWaiters.add(machineId);
			await readPoolRunners();
			let runner = runnerOf(machineId);
			if (runnerDocument(runner) !== documentId || launched(runner)) return latest.chain;
			sentBack.set(plannerItem(documentId), machineId);
			if (await endRunnerPlanner(machineId, documentId)) {
				await runnerEvent(machineId, { type: "planner-left" });
			}
			await runnerEvent(machineId, { type: "needs-changed", covered: false });
			return latest.chain;
		});
		if (!waiting) return undefined;
		postSnapshotWait(documentId, waiting);
		console.info(
			`chopin: Planner waiting for a signed restore grant machine=${machineId} document=${documentId}`,
		);
		connections.wakePool();
		return SNAPSHOT_WAIT_MESSAGE;
	}

	/** Documents told their Planner's unsaved files went with a lost machine, until it attaches again. */
	let toldLost = new Set<string>();
	/**
	 * A document's Planner's machine is gone: if its client said its last turn's file changes
	 * weren't saved, or its runner's record says so (`unsaved`), its people are told they are gone
	 * with it, once, however many machines it is then lost on before it attaches again.
	 */
	function lostUnsaved(documentId: string, unsaved = false) {
		let attachments = options.attachments?.();
		if (!unsaved && !attachments?.unsaved(documentId)) return;
		attachments?.forgetUnsaved(documentId);
		if (toldLost.has(documentId)) return;
		toldLost.add(documentId);
		options.plannerNotice?.(documentId, NOTICES["machine-lost-unsaved"]());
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
		if (known && known.asked.left(known.ms) > 0) return known.repository;
		let now = moment();
		let pending = reaching.get(key);
		if (pending) return pending;
		let asked = ask().then(repository => {
			reach.set(key, {
				ok: !!repository,
				asked: now,
				ms: repository ? SHARED_REACH_MS : SHARED_RETRY_MS,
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
	 * Whether a document's Planner may be offered to `machineId` now: not while its idle stop withdraws
	 * its copy (`idleStopping`), nor once its yield or its runner's stop began there (`yielding`,
	 * `runnerStops`), whose link is closed and whose copy ends next.
	 */
	function offerable(machineId: string, documentId: string) {
		let item = plannerItem(documentId);
		return !idleStopping.has(documentId) && yielding.get(item)?.machineId !== machineId
			&& runnerStops.get(item) !== machineId;
	}
	/**
	 * The documents whose Planner a pool connection should run, in the repositories it serves: those
	 * the line placed on its machine, each for whom it was placed, and those held for the machine,
	 * each for whom it is held, while its connector runs launches apart (the guests header). Never
	 * one whose Planner another machine holds.
	 */
	async function plannerDocuments(
		connection: Connection,
	): Promise<Array<PlannerAssignment & { epoch: number; verify?: () => boolean }>> {
		if (!isPool(connection) || !runsPlanners(connection) || !connection.about?.guests) return [];
		let documents: Array<
			PlannerAssignment & {
				repositoryId: string;
				requester: string;
				epoch: number;
				verify?: () => boolean;
			}
		> = [];
		// Every channel this poll may offer is read at once, not one read per document, as each machine's
		// poll asks after every document in use. Each document's stop epoch is taken before the read it
		// relies on, so a stop that lands while the channels are read drops the document.
		let reading = [
			...new Set([
				...inUse.keys(),
				...options.attachments?.()?.parkedForMachine(connection.machineId) ?? [],
			]),
		];
		let epochs = new Map(reading.map(id => [id, stopEpochOf(connection.machineId, id)]));
		let read = await auth.storage.channels.getMany(reading);
		/** A document's channel and the stop epoch taken before it was read; read now if it wasn't. */
		let readChannel = async (documentId: string) => {
			let found = read.get(documentId);
			let epoch = epochs.get(documentId);
			if (found && epoch !== undefined) {
				return { epoch, channel: found as ChannelRecord | undefined };
			}
			epoch = stopEpochOf(connection.machineId, documentId);
			return { epoch, channel: await auth.storage.channels.get(documentId) };
		};
		/** A channel as read with the others, or read now (a parent the poll doesn't offer). */
		let channelOf = async (id: string) => read.get(id) ?? await auth.storage.channels.get(id);
		let seen = new Set<string>();
		/** Ask for a document's Planner, placed here for `requester`. */
		let add = async (
			channel: ChannelRecord,
			requester: string,
			epoch = stopEpochOf(connection.machineId, channel.id),
			verify?: () => boolean,
		) => {
			// Never one whose stop or yield began here: its link is closed and its copy ends next.
			if (
				seen.has(channel.id) || !offerable(connection.machineId, channel.id)
				|| stopEpochOf(connection.machineId, channel.id) !== epoch
				|| (verify && !verify())
			) return;
			let url = new URL(await documentUrl(channel, { get: channelOf }), auth.config.origin).href;
			if (
				seen.has(channel.id) || !offerable(connection.machineId, channel.id)
				|| stopEpochOf(connection.machineId, channel.id) !== epoch
				|| (verify && !verify())
			) return;
			seen.add(channel.id);
			documents.push({
				id: channel.id,
				url,
				repositoryId: channel.repositoryId,
				// Whose it is here, as its credentials will say.
				requester: plannerRequester(connection.machineId, channel) ?? requester,
				epoch,
				...(verify ? { verify } : {}),
			});
		};
		let stillHeldOrPlaced = (channel: ChannelRecord): string | undefined => {
			let holder = options.attachments?.()?.holding(channel.id);
			if (holder) return holder.machineId === connection.machineId ? holder.userId : undefined;
			if (defaultMachine(channel) !== connection.machineId) return undefined;
			return plannerRequester(connection.machineId, channel);
		};
		for (let documentId of inUse.keys()) {
			let { epoch, channel } = await readChannel(documentId);
			if (
				!channel || !serves(connection, channel.repositoryId)
				|| defaultMachine(channel) !== connection.machineId
			) continue;
			let requester = plannerRequester(connection.machineId, channel);
			if (requester === undefined) continue;
			// Never one another account holds, which is never taken over; nor one another machine
			// holds: its Planner attached, or dropped with its work kept there.
			let holder = options.attachments?.()?.holding(documentId);
			if (
				holder && (holder.userId !== requester
					|| (holder.attached || holder.disconnected) && holder.machineId !== connection.machineId)
			) continue;
			await add(channel, requester, epoch);
		}
		for (let documentId of options.attachments?.()?.parkedForMachine(connection.machineId) ?? []) {
			if (seen.has(documentId)) continue;
			let { epoch, channel } = await readChannel(documentId);
			if (!channel || channel.archivedAt || !serves(connection, channel.repositoryId)) continue;
			let requester = stillHeldOrPlaced(channel);
			if (requester === undefined || stopEpochOf(connection.machineId, documentId) !== epoch) {
				continue;
			}
			await add(channel, requester, epoch, () => stillHeldOrPlaced(channel) !== undefined);
		}
		// A machine that drains starts no Planner, and keeps one only while it is busy there, or, as a
		// runner, while the runner keeps its own (`readyFor`).
		if (connection.about?.draining) {
			let runner = runnerDocument(runnerOf(connection.machineId));
			documents = documents.filter(document =>
				drainingKeeps(connection.machineId, document.id) || runner === document.id
			);
		}
		// Drop any candidate whose stop or yield started while `plannerDocuments` awaited storage, so
		// it isn't written back into `dispatched`.
		let live = () =>
			documents.filter(document =>
				offerable(connection.machineId, document.id)
				&& stopEpochOf(connection.machineId, document.id) === document.epoch
				&& (!document.verify || document.verify())
			);
		documents = live();
		let snapshot = Array.from(dispatched.get(connection.machineId) ?? []);
		let wanted = new Set(documents.map(document => document.id));
		let removed: string[] = [];
		for (let [documentId, repositoryId] of snapshot) {
			if (!serves(connection, repositoryId) || wanted.has(documentId)) continue;
			// No longer asked, as another account now holds it: a credential it got stops working.
			await withdrawPlanner(connection.machineId, documentId);
			forgetStartFailure(documentId, connection.machineId);
			removed.push(documentId);
		}
		documents = live();
		let told = dispatched.get(connection.machineId) ?? new Map<string, string>();
		for (let documentId of removed) told.delete(documentId);
		for (let document of documents) told.set(document.id, document.repositoryId);
		if (told.size) dispatched.set(connection.machineId, told);
		else dispatched.delete(connection.machineId);
		return documents.map(({ id, url, epoch, verify }) => ({
			id,
			url,
			epoch,
			...(verify ? { verify } : {}),
		}));
	}

	/** The top document of `documentId` (itself, or its parent), unless it is gone or archived. */
	/**
	 * The channel of `documentId`: `known` where it is that channel, as its caller read it; otherwise
	 * read now.
	 */
	async function channelOf(documentId: string, known?: ChannelRecord) {
		if (known?.id === documentId) return known;
		let deletions = documentsDeletedCount;
		let channel = await auth.storage.channels.get(documentId);
		// Kept from this process's own read alone, and not where a deletion may have overtaken it: a
		// deleted document's stays forgotten, whatever copy a caller still holds.
		if (channel && deletions === documentsDeletedCount) remember(channel.id, channel.repositoryId);
		return channel;
	}
	/**
	 * Each document's repository, which never changes, as `plannerChanged` wakes its connectors by it:
	 * the most recent `REPOSITORIES_KEPT`, the oldest forgotten first.
	 */
	let repositories = new Map<string, string>();
	const REPOSITORIES_KEPT = 10_000;
	/** Deletions so far, so a read under way as one completes keeps nothing (`channelOf`). */
	let documentsDeletedCount = 0;
	function remember(documentId: string, repositoryId: string) {
		repositories.delete(documentId);
		repositories.set(documentId, repositoryId);
		if (repositories.size > REPOSITORIES_KEPT) {
			let oldest = repositories.keys().next().value;
			if (oldest !== undefined) repositories.delete(oldest);
		}
	}
	async function documentOf(documentId: string, known?: ChannelRecord) {
		if (!options.planners || !auth.machines.durable) return;
		let channel = await channelOf(documentId, known);
		if (channel?.parentChannelId) {
			channel = await auth.storage.channels.get(channel.parentChannelId);
		}
		return channel && !channel.archivedAt ? channel : undefined;
	}
	async function useDocument(documentId: string, known?: ChannelRecord) {
		let channel = await documentOf(documentId, known);
		if (channel) inUse.set(channel.id, monotonic());
		return channel;
	}

	/** Someone has `documentId` open; `channel` is its channel where the caller has read it. */
	async function plannerSeen(documentId: string, channel?: ChannelRecord): Promise<void> {
		await useDocument(documentId, channel);
	}

	/**
	 * Someone has `documentId` in view with focus (`focused-view`): where its runner is awake and its
	 * last real work was within `FOCUS_KEEPALIVE_MS`, the document is in use now and the runner's
	 * release time starts again, as activity does. Nothing is leased, woken or placed again, and a
	 * request still waiting for a machine isn't kept alive: `mayLease("focused-view")` is false, so
	 * this never reaches `plannerAsked`.
	 */
	async function plannerFocused(documentId: string): Promise<void> {
		let channel = await documentOf(documentId);
		if (!channel) return;
		let id = channel.id;
		let now = monotonic();
		if (!focusKeepsAwake(id, now)) return;
		inUse.set(id, now);
		await connections.locked("pool", async () => {
			for (let [runner, state] of Array.from(runnerStates ?? [])) {
				if (runnerDocument(state) === id) await runnerEvent(runner, { type: "focused" });
			}
		});
	}
	/**
	 * When each document last had real work: a request that may lease other than typing (a message, a
	 * Build, a retry, a Decision answer, an investigation run), or a turn running, on the monotonic
	 * clock. Forgotten with a restart, after which focus keeps nothing awake until the next.
	 */
	let lastWork = new Map<string, number>();
	/**
	 * Wakes typing started that no message followed yet, by document, with when on the monotonic
	 * clock: one at a time, each let go after `TYPING_WAKE_EXPIRY_MS` (`typingWakesExpired`).
	 */
	let typingWakes = new Map<string, number>();
	/**
	 * Documents whose pending typing wake has leased its one machine: it leases no other, whether that
	 * machine's Planner missed its start, the machine was lost, or the Planner moved, until a message
	 * converts the wake (`plannerAsked`) or it lets go.
	 */
	let typingLeased = new Set<string>();
	/** Whether focus may keep `documentId`'s runner awake now: open, within its cap since real work. */
	function focusKeepsAwake(documentId: string, now: number): boolean {
		let last = lastWork.get(documentId);
		return last !== undefined && now - last < FOCUS_KEEPALIVE_MS
			&& Array.from(runnerStates?.values() ?? []).some(state =>
				runnerDocument(state) === documentId && awake(state)
			);
	}
	/**
	 * Whether `documentId`'s request is a wake typing started that no message followed within
	 * `TYPING_WAKE_EXPIRY_MS`: such a one leases no runner, even before the sweep lets it go.
	 */
	function typingWakeExpired(documentId: string, now: number): boolean {
		let at = typingWakes.get(documentId);
		return at !== undefined && now - at >= TYPING_WAKE_EXPIRY_MS;
	}
	/**
	 * Whether `documentId`'s request is a wake typing started that may take no runner now: past its
	 * time (`typingWakeExpired`), or one that already leased its one machine (`typingLeased`). Such a
	 * one is leased nothing, and the pool's demand asks the scaler for no machine for it.
	 */
	function typingWakeSpent(documentId: string, now: number): boolean {
		return typingWakeExpired(documentId, now)
			|| typingWakes.has(documentId) && typingLeased.has(documentId);
	}
	/**
	 * Typing's wakes that no message followed within `TYPING_WAKE_EXPIRY_MS` let go: a request still
	 * waiting for a machine is withdrawn; a runner it took sleeps on its usual idle time.
	 */
	function typingWakesExpired(now: number) {
		for (let documentId of Array.from(typingWakes.keys())) {
			if (!typingWakeExpired(documentId, now)) continue;
			typingWakes.delete(documentId);
			typingLeased.delete(documentId);
			if (!options.attachments?.()?.attached(documentId)) forgetPlannerRequest(documentId);
		}
	}

	async function plannerAsked(documentId: string, cause: LeaseCause, by?: string) {
		if (!mayLease(cause)) return;
		// Typing marks the document in use only once its wake is taken (below): one turned down keeps
		// no earlier request alive.
		let typing = cause === "composer-typing";
		let channel = typing ? await documentOf(documentId) : await useDocument(documentId);
		if (!channel) return;
		let now = monotonic();
		if (typing) {
			// Typing never retries a failed start, adds nothing to a request already made, wakes a
			// document one time until a message follows or the wake lets go, and asks nothing of a
			// Planner attached or kept for its machine meanwhile, which a message reaches as it is.
			let held = options.attachments?.()?.holding(channel.id);
			if (
				stalledSince(channel.id) !== undefined || plannerRequests.has(channel.id)
				|| typingWakes.has(channel.id) || held?.attached || held?.disconnected
			) return;
			typingWakes.set(channel.id, now);
			inUse.set(channel.id, now);
		} else {
			typingWakes.delete(channel.id);
			typingLeased.delete(channel.id);
			lastWork.set(channel.id, now);
		}
		let holder = options.attachments?.()?.holding(channel.id);
		// While an idle stop is withdrawing this copy, its attachment is about to close, so record the
		// new request instead of treating the departing copy as still serving it.
		if (holder?.attached && !idleStopping.has(channel.id)) {
			let moving = await runnerTurnHeld(channel.id, by ?? channel.createdBy);
			holder = options.attachments?.()?.holding(channel.id);
			if (!moving && holder?.attached) return;
		}
		if (holder?.disconnected && !idleStopping.has(channel.id)) return;
		if (
			cause !== "queued-message" && cause !== "composer-typing"
			&& stalledSince(channel.id) !== undefined
		) forgetStart(channel.id);
		let placed = plannerRequests.get(channel.id);
		plannerRequests.set(channel.id, placed ?? by);
		if (by !== undefined && !holder && placed !== undefined) {
			if (placed !== by && !await auth.sessions.forUser(placed)) {
				// Placed for someone with no sign-in here now: whoever asks takes it over.
				plannerRequests.set(channel.id, by);
				let id = plannerItem(channel.id);
				let machineId = poolQueue.machineOf(id);
				let item = machineId && poolQueue.admittedTo(machineId).find(value => value.id === id);
				if (machineId && item) movePoolPlanner(item, machineId);
				else poolQueue.cancel(id);
			}
		}
		await readPoolRunners();
		defaultMachine(channel);
		if (cause === "chat-retry") {
			let starting = await plannerStarting(channel.id);
			if (starting) {
				let asked = retryAsked.get(starting.machineId) ?? new Map<string, number>();
				asked.set(channel.id, monotonic());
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
		known?: ChannelRecord,
	): Promise<
		{
			login: string;
			machineId: string;
			attempt?: number;
			failure?: Session.PlannerStartFailure;
			waiting?: number;
			/** The machine is one of the pool's. */
			pool?: true;
			/** Why it is starting again, where it is (`DocumentStart.again`). */
			again?: AgainReason;
		} | undefined
	> {
		if (!options.planners || !auth.machines.durable) return undefined;
		// Whether this deployment has a pool, and its runners, are known before it is placed.
		await readPoolRunners();
		if (options.attachments?.()?.holding(documentId)) return undefined;
		let channel = await channelOf(documentId, known);
		if (!channel || channel.archivedAt) return undefined;
		let placed = poolQueue.machineOf(plannerItem(documentId));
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
			let said = reported
				? { code: reported.kind, reason: reported.reason }
				: silentReason(trail.launches, live.version);
			let again = starts.get(documentId)?.again;
			return {
				login: live.login,
				machineId,
				...(isPool(live) ? { pool: true as const } : {}),
				...(again ? { again } : {}),
				...(ended ? { attempt: ended + 1 } : {}),
				...(told
					? {
						failure: {
							attempts: ended,
							reason: said.reason,
							at: new Date(reported?.at ?? trail.lastLaunch ?? trail.since).toISOString(),
							code: said.code,
						},
					}
					: {}),
			};
		}
		// Stopped for missing its start too often: why, until someone asks for it again.
		let stalledAt = stalledSince(documentId);
		if (stalledAt !== undefined) {
			return {
				login: POOL_LOGIN,
				machineId: POOL_CHOICE,
				pool: true,
				failure: {
					attempts: POOL_START_MISSES,
					reason: START_REASONS["start-stalled"](starts.get(documentId)?.why),
					at: new Date(stalledAt).toISOString(),
					code: "start-stalled",
				},
			};
		}
		// Waiting in the line for a machine with room: its place there, or, while the pool's start
		// breaker holds it back, why it takes none.
		let position = poolQueue.position(plannerItem(documentId));
		let held = position === undefined ? undefined : breakerHolding(documentId);
		if (held) {
			return {
				login: POOL_LOGIN,
				machineId: POOL_CHOICE,
				pool: true,
				failure: {
					attempts: POOL_START_BREAKER_MISSES,
					reason: START_REASONS["pool-start-paused"](held.os),
					at: new Date(held.openedAt).toISOString(),
					code: "pool-start-paused",
				},
			};
		}
		if (position !== undefined) {
			let again = starts.get(documentId)?.again;
			return {
				login: POOL_LOGIN,
				machineId: POOL_CHOICE,
				waiting: position,
				...(again ? { again } : {}),
			};
		}
		return undefined;
	}
	/**
	 * How long a document's Planner may go unused before it stops: the release time of a runner of the
	 * OS its document needs, so a Planner and its runner sleep after the same idle time.
	 */
	async function plannerIdleMs(documentId: string): Promise<number> {
		let channel = await auth.storage.channels.get(documentId);
		return releaseMsFor(
			osOf(channel?.needs),
			options.poolRunnerReleaseMs,
			!!auth.config.snapshotImages,
		);
	}
	/**
	 * A document stops being used once nobody has had it open, and its Planner has been replying
	 * to nobody and waiting on no question, for `plannerIdleMs`: the machine the line gave its
	 * Planner stops running it. Work under way and a question never time out by this route, however
	 * long they take. Nor does a Planner on its runner with files it hasn't saved: it stays until it
	 * saves, however long, so idle time never drops what it hadn't saved.
	 */
	async function plannersIdle() {
		let now = monotonic();
		typingWakesExpired(now);
		for (let documentId of idleCheckedOrder.keys()) {
			if (!inUse.has(documentId)) idleCheckedOrder.delete(documentId);
		}
		let attached = () => options.attachments?.();
		// When an operator override is set or snapshot images are off, every OS shares one fixed idle
		// time, so no document needs a storage read. Otherwise, only documents already past the shortest
		// OS idle time and not actively used or unsaved need their OS read from storage.
		let fixedIdleMs = options.poolRunnerReleaseMs
			?? (auth.config.snapshotImages ? undefined : POOL_RUNNER_RELEASE_MS.windows);
		let minIdleMs = fixedIdleMs
			?? Math.min(POOL_RUNNER_RELEASE_MS.linux, POOL_RUNNER_RELEASE_MS.windows);
		let dueEntries: Array<[string, number]> = [];
		for (let documentId of Array.from(inUse.keys())) {
			if (idleChecking.has(documentId)) continue;
			let seen = inUse.get(documentId);
			if (seen === undefined) continue;
			if (attached()?.busy(documentId)) lastWork.set(documentId, now);
			if (
				options.documentFocused?.(documentId) && focusKeepsAwake(documentId, now)
				|| attached()?.waiting(documentId) || attached()?.busy(documentId)
				|| attached()?.starting(documentId)
			) {
				inUse.set(documentId, now);
				continue;
			}
			if (now - seen < minIdleMs || unsavedOnRunner(documentId)) continue;
			dueEntries.push([documentId, seen]);
		}
		// How long each due document may go unused is read first: from here to its Planner's stop, each
		// is judged on what holds now, with no wait between its checks and its stop.
		let due: string[];
		let idleTimes = new Map<string, number>();
		if (fixedIdleMs !== undefined) {
			due = dueEntries.map(([documentId]) => documentId);
			for (let documentId of due) idleTimes.set(documentId, fixedIdleMs);
		} else {
			// Reserve half the read budget for previously checked documents so sustained bursts of
			// newly due documents cannot starve threshold rechecks; unused slots flow to the other bucket.
			let unchecked = dueEntries
				.filter(([documentId]) => !idleCheckedOrder.has(documentId))
				.sort(([, aSeen], [, bSeen]) => aSeen - bSeen);
			let recheck = dueEntries
				.filter(([documentId]) => idleCheckedOrder.has(documentId))
				.sort(([aId, aSeen], [bId, bSeen]) =>
					idleCheckedOrder.get(aId)! - idleCheckedOrder.get(bId)! || aSeen - bSeen
				);
			let recheckShare = Math.min(recheck.length, Math.floor(MAX_IDLE_OS_READS_PER_SWEEP / 2));
			let uncheckedTake = Math.min(unchecked.length, MAX_IDLE_OS_READS_PER_SWEEP - recheckShare);
			let recheckTake = Math.min(recheck.length, MAX_IDLE_OS_READS_PER_SWEEP - uncheckedTake);
			due = [
				...unchecked.slice(0, uncheckedTake),
				...recheck.slice(0, recheckTake),
			].map(([documentId]) => documentId);
			for (let documentId of due) {
				if (!inUse.has(documentId)) continue;
				idleCheckedOrder.set(documentId, ++idleCheckSeq);
				// One whose idle time storage can't say now is judged at the next sweep; the others are judged now.
				let idleMs = await plannerIdleMs(documentId).catch((error: unknown) => {
					console.error("chopin: could not read how long a document may go unused -", error);
					return undefined;
				});
				if (!inUse.has(documentId)) {
					idleCheckedOrder.delete(documentId);
					continue;
				}
				if (idleMs !== undefined) idleTimes.set(documentId, idleMs);
			}
		}
		// Someone uses the document again: it is focused within its keepalive cap, its Planner waits on
		// a question, works, or starts a turn, or someone asked for it since it was judged unused. Or a
		// turn it ran meanwhile left files it hasn't saved, which keep it as they would have at the first
		// check.
		let usedAgain = (documentId: string, seen: number) => {
			let at = monotonic();
			return inUse.get(documentId) !== seen
				|| !!(options.documentFocused?.(documentId) && focusKeepsAwake(documentId, at))
				|| !!attached()?.waiting(documentId) || !!attached()?.busy(documentId)
				|| !!attached()?.starting(documentId) || unsavedOnRunner(documentId);
		};
		// Each due document is judged on when it was last used as it is reached: one kept and put back
		// in use meanwhile isn't judged again in this sweep.
		for (let documentId of due) {
			if (idleChecking.has(documentId)) continue;
			let seen = inUse.get(documentId);
			if (seen === undefined) continue;
			let checkNow = monotonic();
			if (attached()?.busy(documentId)) lastWork.set(documentId, checkNow);
			if (
				options.documentFocused?.(documentId) && focusKeepsAwake(documentId, checkNow)
				|| attached()?.waiting(documentId) || attached()?.busy(documentId)
				|| attached()?.starting(documentId)
			) {
				inUse.set(documentId, checkNow);
				continue;
			}
			// One first used while those were read waits for the next sweep.
			let idleMs = idleTimes.get(documentId);
			if (idleMs === undefined || checkNow - seen < idleMs || unsavedOnRunner(documentId)) continue;
			if (plannerRequests.has(documentId)) {
				if ((await auth.storage.chatQueue.list(documentId)).length > 0) continue;
				if (inUse.get(documentId) !== seen) continue;
			}
			if (idleChecking.has(documentId)) continue;
			idleChecking.add(documentId);
			// A document used again before its stop is decided is kept, and judged again only after
			// another idle time: a turn asked of its attached Planner doesn't put it back in use itself.
			let keep = () => {
				if (inUse.get(documentId) === seen || !inUse.has(documentId)) {
					inUse.set(documentId, monotonic());
				}
			};
			try {
				// Its runner is released once nothing of it is left to do there, without waiting out the
				// release time: nobody uses it. A turn begins only under the pool lock, so a document used
				// again while the lock was awaited is seen here, and keeps its Planner and its runner.
				let unused = await connections.locked("pool", async () => {
					if (usedAgain(documentId, seen)) {
						keep();
						return false;
					}
					forgetPlannerRequest(documentId);
					// Its start ends unused, but a stall stands: only someone asking, the operator's reset or
					// the document's deletion lifts it, so the reset still finds it and asks again for what
					// waits in its line, and opening it while the fault lasts takes no new runner.
					if (stalledSince(documentId) === undefined) forgetStart(documentId);
					yielding.delete(plannerItem(documentId));
					for (let [runner, state] of Array.from(runnerStates ?? [])) {
						if (runnerDocument(state) !== documentId) continue;
						await runnerEvent(runner, { type: "unused" });
						await runnerEvent(runner, { type: "tick" });
					}
					return true;
				});
				if (!unused) continue;
				let machineId = defaults.get(documentId);
				if (!machineId) {
					if (inUse.get(documentId) === seen) {
						inUse.delete(documentId);
						idleCheckedOrder.delete(documentId);
					}
					defaults.delete(documentId);
					continue;
				}
				// The stop is decided only once nothing waits before its first change, so a turn that began
				// meanwhile keeps its Planner; from then on no turn starts there until the stop is done.
				try {
					await stopPlanners(
						machineId,
						label =>
							`Nobody has used this document for ${
								idleMs / 60_000
							} minutes, so ${label} stopped running its Planner.`,
						id => id !== documentId,
						documentId,
						() => {
							// A document used again after its runner heard it unused keeps its Planner; a quiet
							// runner may have been released already, and its next turn then waits for another.
							if (usedAgain(documentId, seen)) {
								keep();
								return false;
							}
							inUse.delete(documentId);
							idleCheckedOrder.delete(documentId);
							defaults.delete(documentId);
							idleStopping.add(documentId);
							return true;
						},
					);
				} finally {
					idleStopping.delete(documentId);
				}
				// Someone who asked for it while it stopped gets it placed again now, and any live runner
				// still open for the document clears its stale `unused` mark so it stays open for them.
				if (inUse.has(documentId)) {
					await connections.locked("pool", async () => {
						for (let [runner, state] of Array.from(runnerStates ?? [])) {
							if (runnerDocument(state) !== documentId) continue;
							await runnerEvent(runner, { type: "focused" });
						}
					});
					let channel = await auth.storage.channels.get(documentId);
					if (channel) connections.wake(channel.repositoryId);
					options.plannerStatus?.(documentId);
				}
			} finally {
				idleChecking.delete(documentId);
			}
		}
	}
	/**
	 * Whether a document's Planner on a live runner may have files of its last turn only there: its
	 * runner hasn't heard them saved, a turn that just ended included, whatever its client says or
	 * can't say. Unconfirmed counts as unsaved.
	 */
	function unsavedOnRunner(documentId: string) {
		return Array.from(runnerStates?.values() ?? []).some(state =>
			runnerDocument(state) === documentId && plannerUnsaved(state)
		);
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
		decide: () => boolean = () => true,
	) {
		let told = dispatched.get(machineId);
		let label = told
			? (await auth.storage.machines.get(machineId))?.label ?? "The machine"
			: undefined;
		// Whether to stop at all is decided here, after the last wait before anything changes, so a
		// caller that gives up keeps all it had.
		if (!decide()) return;
		if (documentId) bumpStopEpoch(machineId, documentId);
		// Why each stopped is recorded before storage is waited on: a connector that asks while its
		// credentials are being forgotten must already be told.
		let stopping: Array<[string, string]> = [];
		if (told && label !== undefined) {
			for (let [id, repositoryId] of told) {
				if (keep(id, repositoryId)) continue;
				told.delete(id);
				bumpStopEpoch(machineId, id);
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
			let reason = NOTICES["moved-off"]();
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
		let machineId = connection.machineId;
		let others = connections.machine(machineId).filter(runsPlanners);
		let last = !connections.machine(machineId).length;
		// With no accepted connection left, it is no longer back: a later one is a return of its own
		// (`poolReturned`), whatever of it is still opening.
		poolAccepted.delete(connection.id);
		if (!acceptedOn(machineId)) poolReturned.delete(machineId);
		let pooled = isPool(connection);
		let farewell = farewells.delete(connection.id);
		// Whether a pool machine with no connection left is waited for is decided first, however its
		// connection ended, before anything of it stops or moves (`waitedFor`, `mayWait`), however
		// long the line keeps it waiting.
		if (last && pooled) deciding.set(machineId, performance.now());
		let ended = (async () => {
			// One that can't be told now is lost, as before any of this.
			let waited = last && pooled && await waitedFor(machineId, farewell).catch(error => {
				console.error(
					"chopin: could not tell whether a pool machine that left is waited for -",
					error,
				);
				return false;
			}).finally(() => deciding.delete(machineId));
			await stopPlanners(
				machineId,
				label =>
					`${label} disconnected from Chopin, so it stopped running this document's Planner.`,
				// A machine that went quiet may only be asleep: a Planner with work kept for it stays,
				// as do those of a pool machine waited for, for its next connection.
				(documentId, repositoryId) =>
					waited || !serves(connection, repositoryId)
					|| others.some(value => serves(value, repositoryId))
					|| !!options.attachments?.()?.keeping(documentId),
			).then(() => plannersMoved(machineId)).catch(error =>
				console.error("chopin: could not stop a disconnected machine's Planner -", error)
			);
			if (!last || waited) return;
			// A pool machine with no connection left is lost: what the line admitted there goes back in
			// it, or ends saying so. Someone's own machine may come back and carry on what it started,
			// within its window (`CHOPIN_BUILD_RESUME_MS`), so only what it hadn't started goes back.
			await (pooled ? poolMachineLost : poolDrained)(machineId).catch(error =>
				console.error("chopin: could not hand back a lost machine's work -", error)
			);
		})();
		if (last && pooled) leaving.set(machineId, ended);
		return ended.finally(() => {
			if (leaving.get(machineId) === ended) leaving.delete(machineId);
		});
	};
	/** What follows a pool machine's last connection ending, until it is done (`onEnded`). */
	let leaving = new Map<string, Promise<void>>();
	/** Pool connections whose connector said goodbye as it ended them (`disconnect_workspace`). */
	let farewells = new Set<string>();
	/**
	 * Pool machines whose last connection ended with their connector's goodbye, as it does as it
	 * stops, a restart included (`awaitsConnection`): not one whose connection went silent.
	 */
	let saidGoodbye = new Set<string>();
	/**
	 * Pool machines whose last connection ended, and when on this process's monotonic clock, until it
	 * is decided whether they are waited for (`waitedFor`): meanwhile, as the line may be busy,
	 * nothing of them moves (`mayWait`), for at most `POOL_RUNNER_RECOVERY_MS` of that clock, past
	 * which one still undecided counts as lost. A step of the wall clock neither lengthens nor
	 * shortens it.
	 */
	let deciding = new Map<string, number>();
	/**
	 * The settle of the pool queued on the line's lock that hasn't begun (`settleAfterAsked`): whoever
	 * asks meanwhile waits for it instead of queuing another.
	 */
	let queuedSettle: Promise<void> | undefined;
	/**
	 * A settle of the pool that begins after this was asked: the one queued on the line's lock that
	 * hasn't begun, or a new one. A settle reads storage for every item in the line, so machines that
	 * poll at once, as all of them do after a deploy, share one instead of queuing one each, and a
	 * Planner's turn that starts meanwhile waits behind one settle, not one for every poll.
	 */
	function settleAfterAsked(): Promise<void> {
		if (!queuedSettle) {
			queuedSettle = connections.locked("pool", () => {
				// Begun: whoever asks from now on needs one that begins after it.
				queuedSettle = undefined;
				return settlePool();
			});
			// Whoever waits for it hears its failure; a reader that stopped waiting doesn't need to.
			queuedSettle.catch(error => console.error("chopin: could not settle the pool -", error));
		}
		return queuedSettle;
	}
	/**
	 * Admit to a machine what it can take now from the line, one item at a time under the line's
	 * lock, each bound to it in storage before the next is admitted: a build or an investigation
	 * moves from the line to this connection. What no longer waits was let go first, by a settle that
	 * began after this was asked, which machines polling at once share (`settleAfterAsked`). One
	 * whose runner storage didn't lease in time waits again at its place, and admission stops there,
	 * letting the line's lock go: the machine's next poll tries again. One whose lease storage refused
	 * waits again at its place too. A machine whose lease write may have landed, or whose lease storage
	 * refused, takes nothing until it is read back (`readBack`).
	 */
	async function admitPool(connection: Connection): Promise<boolean> {
		// One whose lease write may have landed is read back, even while it drains.
		readBackDone(connection.machineId);
		// A machine that drains takes nothing new, but what it let go of still ends there now.
		if (connection.about?.draining) {
			await settleAfterAsked();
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
		await settleAfterAsked();
		await connections.locked("pool", async () => {
			await givenBack(connection);
			if (!readBackDone(connection.machineId)) return;
			let busy = false;
			let admitAll = async () => {
				for (
					let item = poolQueue.admit(connection.machineId);
					item;
					item = poolQueue.admit(connection.machineId)
				) {
					let bound = await bindPool(item, connection);
					if (bound === "busy" || bound === "refused") {
						poolQueue.requeue(item.id);
						busy = true;
						return;
					}
					if (bound) {
						admitted = true;
						// Busy now: however soon it ends, its idle time counts from then.
						poolIdleSince.delete(connection.machineId);
					} else poolQueue.unadmit(item.id);
				}
			};
			await admitAll();
			// What still waits may take the room of a Planner idle here long enough (G1).
			if (!busy && await yieldIdlePlanner(connection)) await admitAll();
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
			// An investigation its machine was given on a connection that has ended, which never claimed
			// it, goes back in the line at its place, as a build does, for its machine's next
			// connection to take (`mayWait`).
			if (item.kind === "run" && item.alone) {
				let back = false;
				await service.mutate(item.id, value => {
					if (
						value.state !== "queued" || value.connectionId === undefined
						|| value.connectionId === POOL_CHOICE || value.connectionId === connection.id
						|| connections.get(value.connectionId)
					) return;
					value.connectionId = POOL_CHOICE;
					back = true;
				}).catch(() => {});
				if (back) poolQueue.requeue(item.id);
				continue;
			}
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
	 * without it, idle Planners would fill the pool and work waiting behind them never run. One
	 * whose last turn is saved gives its room at once to a build or investigation of its own
	 * document, which only it keeps out. Its placement goes, so it no longer counts against its
	 * person's cap; it is placed again, on any pool machine with room, when it is next used, and
	 * resumes from its session store.
	 */
	async function yieldIdlePlanner(connection: Connection) {
		let machineId = connection.machineId;
		// A yield that began here (its link closed) is finished first, whatever waits now.
		for (let [id, begun] of yielding) {
			if (begun.machineId !== machineId) continue;
			let item = poolQueue.admittedTo(machineId).find(value => value.id === id);
			if (!item) yielding.delete(id);
			else return await finishYield(machineId, item);
		}
		let now = monotonic();
		let attachments = options.attachments?.();
		let planners = poolQueue.admittedTo(machineId).filter(item => item.kind === "planner");
		let idleFor = (item: PoolItem) => now - (poolIdle.get(item.id) ?? now);
		// One whose client said its last turn is saved where another machine resumes it
		// (`portable-idle`). Only for what admission would take next here: never for someone their
		// cap holds back. A build or investigation of its own document has it at once: nothing else
		// could use that room here.
		let next = poolQueue.nextFor(machineId);
		let idle = planners.filter(item =>
			!!attachments?.portable(item.documentId)
			&& (idleFor(item) >= POOL_PLANNER_YIELD_MS
				|| next?.kind === "run" && next.documentId === item.documentId)
		);
		// Only one whose client said its last turn is saved where another machine resumes it: one
		// whose client can't say keeps its room however long it is idle, as giving it could drop what
		// it hadn't saved; work waiting behind it gets a machine the scaler adds.
		let yielded = idle.length ? poolQueue.yieldFor(machineId, idle) : undefined;
		if (!yielded) return false;
		// Idle still: a turn or a question that started since it was last seen idle keeps it, and so
		// does one starting, not yet sent: it began its runner's turn under this same lock, or will
		// only once this yield is over, and its link is closed by then.
		if (
			attachments?.busy(yielded.documentId) || attachments?.waiting(yielded.documentId)
			|| attachments?.starting(yielded.documentId)
		) {
			poolIdle.delete(yielded.id);
			return false;
		}
		// Its link closes first, then its copy ends, which a later poll tries again should storage fail.
		yielding.set(yielded.id, { machineId });
		let leaving = yielded.documentId;
		let work = next?.kind !== "run" || next.documentId !== leaving
			? undefined
			: next.alone
			? "investigation"
			: "build";
		await stopPlanners(
			machineId,
			label =>
				!work
					? `Nobody used this document's Planner for a while, so ${label} let someone else's `
						+ "work run in its place. It starts again on the pool the next time it's used."
					: `${label} runs this document's ${work} in the room its Planner had, so the Planner `
						+ "stopped once it had saved its work. It starts again the next time it's used.",
			documentId => documentId !== leaving,
			leaving,
		);
		return await finishYield(machineId, yielded);
	}
	/**
	 * A yield's last step: the Planner's copy on the machine ends, and only then its room frees and
	 * its connector hears it yielded. False, the yield kept for the machine's next poll, while
	 * storage can't end the copy: until then it holds the machine, and nothing new is admitted in its
	 * place.
	 */
	async function finishYield(machineId: string, item: PoolItem) {
		try {
			await endLaunchCopy(machineId, item);
		} catch (error) {
			console.error("chopin: could not end an idle Planner's copy on its machine -", error);
			return false;
		}
		poolQueue.release(item.id);
		poolIdle.delete(item.id);
		yielding.delete(item.id);
		if (defaults.get(item.documentId) === machineId) defaults.delete(item.documentId);
		bumpStopEpoch(machineId, item.documentId);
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
	 * ended yet, by line item. One that leaves the machine another way (it is lost, moved, released or
	 * placed again) is forgotten.
	 */
	let yielding = new Map<string, { machineId: string }>();
	/**
	 * Bind an item the line admitted to a machine's connection; false when it no longer waits. A pool
	 * machine is leased as the item's runner first, in storage, unless it is that runner already:
	 * false, and nothing offered, where it can't be; `busy` where storage didn't lease it in time,
	 * and `refused` where storage refused it (`leaseRunner`).
	 */
	async function bindPool(
		item: PoolItem,
		connection: Connection,
	): Promise<boolean | "busy" | "refused"> {
		let lease = async () => !isPool(connection) || await leaseRunner(connection.machineId, item);
		if (item.kind === "planner") {
			let channel = await auth.storage.channels.get(item.documentId);
			if (!mayQueuePlanner(channel)) return false;
			let leased = await lease();
			if (leased !== true) return leased;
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
			let leased = await lease();
			if (leased !== true) return leased;
			let placed = false;
			await service.mutate(item.id, value => {
				if (value.state !== "queued" || value.connectionId !== POOL_CHOICE) return;
				value.connectionId = connection.id;
				placed = true;
			});
			if (placed) connections.wakeMachine(connection.machineId);
			return placed;
		}
		let leased = await lease();
		if (leased !== true) return leased;
		return !!await options.implementations?.()?.placePool(item.documentId, item.id, connection);
	}
	/**
	 * What one settle reads in several places, read once for that settle: a document's channel (its
	 * line's Planners, then each runner's facts) and the active investigations (each runner's room).
	 * Nothing outlives the settle. A runner that read would close is checked against storage again
	 * first (`runnerCovers`), as a document's needs are saved before the line's lock is taken.
	 */
	function settleReads(): SettleReads {
		let channels = new Map<string, Promise<ChannelRecord | undefined>>();
		let active: Promise<StoredInvestigation[]> | undefined;
		return {
			channel(documentId) {
				let read = channels.get(documentId);
				if (!read) {
					read = auth.storage.channels.get(documentId);
					channels.set(documentId, read);
				}
				return read;
			},
			active: () => active ??= service.store.active(),
		};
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
		let reads = settleReads();
		// The start breaker hears the time: once its wait is up, one Planner may try a runner.
		breakerStep({ type: "probe-due" });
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
				let channel = await reads.channel(item.documentId);
				let machineId = poolQueue.machineOf(item.id);
				if (
					(!channel || !wantsPoolPlanner(channel)) && machineId !== undefined
					&& !idleStopping.has(item.documentId)
				) {
					// Its copy where it was admitted ends before it may be admitted anywhere again, as
					// one adopted after a restart may still hold live credentials there (G5).
					poolIdleSince.delete(machineId);
					movePoolPlanner(item, machineId);
					if (await endPoolCopy(machineId, item, "move")) options.plannerStatus?.(item.documentId);
				} else if (machineId === undefined && !mayQueuePlanner(channel)) {
					release(item);
					poolIdle.delete(item.id);
				} else if (
					channel && machineId !== undefined && !readyFor(machineId, channel, item.userId)
					// One whose machine went quiet with its work kept waits for that machine, however long;
					// one whose runner is waited for, as it may only be changing connections, until then.
					&& !keptOn(machineId, channel) && !mayWait(machineId)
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
					} else if (!poolIdle.has(item.id)) poolIdle.set(item.id, monotonic());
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
		await settleRunners(reads);
		if (auth.config.snapshotImages) {
			let { helpers, documents } = await auth.storage.machines.snapshotPlacement();
			snapshotHelpers = new Set(helpers);
			snapshotNeeds = new Map(documents.map(({ document, chain }) => [document, chain]));
			for (let [document, chain] of snapshotWaitNotices) {
				if (snapshotNeeds.get(document) !== chain) snapshotWaitNotices.delete(document);
			}
			let candidates = connections.all();
			for (let item of poolQueue.waiting()) {
				let chain = snapshotNeeds.get(item.documentId);
				if (
					item.kind === "planner" && chain !== undefined
					&& !candidates.some(connection => lineTakes(connection.machineId, item))
				) {
					postSnapshotWait(item.documentId, chain);
				}
			}
		}
	}
	/**
	 * Each live runner, under the line's lock, observes what is so of its document's work there now
	 * and hears the time (`runnerEvent`): `runner-machine.ts` decides whether it closes (its life is
	 * up, its document needs what it hasn't, its connector drains), is released, stops its Planner,
	 * or is spent, and in what order; what it owes is carried out again. A spare that went owes its
	 * spend.
	 */
	async function settleRunners(reads: SettleReads) {
		for (let [machineId, state] of Array.from(runners())) {
			let building = builderOf(state);
			// A builder spent, gone or never leased has no lease left to read.
			if (building === undefined) builderChecks.delete(machineId);
			if (
				building !== undefined && (
					builderDue(state, auth.clock().getTime())
					|| performance.now() >= (builderChecks.get(machineId) ?? 0)
				)
			) {
				await builderLeaseNow(machineId, building);
			}
			if (runnerDocument(state) !== undefined || building !== undefined) {
				await runnerEvent(machineId, { type: "tick" }, reads);
			} else await carryOut(machineId);
		}
	}
	/**
	 * Tells a builder whose time is up by this process's clock, or whose check is due on its monotonic
	 * one (`builderChecks`), what storage's clock says of its lease (`builder-lease`): the time it
	 * still has, counted from before storage was asked, or how it ended. Nothing where storage can't
	 * be read: the next settle asks again.
	 */
	async function builderLeaseNow(machineId: string, lease: string) {
		let asked = auth.clock().getTime();
		let checked = performance.now();
		let found = await auth.storage.machines.builderLeaseState(lease, auth.clock()).catch(error => {
			console.error("chopin: could not read a builder's lease -", error);
			return null;
		});
		if (found === null) return;
		if (found && "leftMs" in found) {
			builderChecks.set(machineId, checked + Math.min(found.leftMs, BUILDER_RECHECK_MS));
		} else builderChecks.delete(machineId);
		await runnerEvent(
			machineId,
			found && "leftMs" in found
				? { type: "builder-lease", endsAt: asked + found.leftMs }
				: { type: "builder-lease", ended: found ? "built" : "over" },
		);
	}
	/**
	 * Whether a build or investigation of a runner's document has started there: running, its claim
	 * and the start of its sandbox behind it. With `claimed`, whether one was claimed there at all,
	 * whatever it has come to since. Read from what each one is, on whatever connection of its
	 * machine, so a connection ending changes nothing of it.
	 */
	async function runStarted(machineId: string, claimed = false) {
		for (let item of poolQueue.admittedTo(machineId)) {
			if (item.kind !== "run") continue;
			let investigation = await service.store.get(item.id);
			let state = investigation?.state
				?? (await options.implementations?.()?.poolBuild(item.documentId, item.id))?.state;
			if (state === "running" || claimed && state !== undefined && state !== "queued") return true;
		}
		return false;
	}
	/**
	 * A pool machine's last connection ended. Its runner where nothing has started yet (no run
	 * started there, no Planner attached), or where its Planner alone started and its connector said
	 * goodbye, is away for `POOL_RUNNER_RECOVERY_MS`, for the same machine's next connection to take
	 * it up: a boot's one-shot connection ends as its service's connects, and a connector that
	 * restarts comes back on the same VM, its Planner's files still there. What it was given is
	 * offered again there. Past that, or where a build or investigation began there, or its
	 * connection went silent, the machine is lost (`poolMachineLost`).
	 */
	/**
	 * Whether a pool machine whose last connection ended is waited for (`POOL_RUNNER_RECOVERY_MS`),
	 * as it may only be changing connections, as a boot's one-shot `--install-service` connection
	 * hands over to its service's, or restarting its connector: its runner hears what of its document
	 * is there first, and whether its connector said goodbye (`farewell`) as it ended the connection
	 * (`awaitsConnection`). It is away meanwhile, and what it was given stays its own; its next
	 * connection takes it up.
	 */
	async function waitedFor(machineId: string, farewell: boolean) {
		return await connections.locked("pool", async () => {
			await readPoolRunners();
			if (runnerDocument(runnerOf(machineId)) !== undefined) {
				await runnerEvent(machineId, { type: "tick" });
			}
			if (farewell) saidGoodbye.add(machineId);
			else saidGoodbye.delete(machineId);
			// Its connector stopped while the VM stays: what ran under it ended with its process, so its
			// builds and investigations go as a lost machine's do, and its Planner waits for its next
			// connection. One where nothing began yet keeps what it was given, offered again there.
			let runner = runnerOf(machineId);
			if (farewell && runnerDocument(runner) !== undefined && !nothingStarted(runner)) {
				await runnerEvent(machineId, { type: "runs-lost" });
			}
			// Decided now: from here on, its runner says.
			deciding.delete(machineId);
			return mayWait(machineId);
		});
	}
	/**
	 * Whether a pool machine is waited for now, as its runner last heard (`waitedFor`), or still may
	 * be, its last connection having ended before that was decided (`deciding`).
	 */
	function mayWait(machineId: string) {
		let since = deciding.get(machineId);
		if (since !== undefined && performance.now() - since < POOL_RUNNER_RECOVERY_MS) {
			return true;
		}
		if (!runnerStates) return false;
		let runner = runnerOf(machineId);
		if (!live(runner)) saidGoodbye.delete(machineId);
		return awaitsConnection(runner, saidGoodbye.has(machineId));
	}
	/**
	 * A pool machine is gone: what the pool admitted there goes back in its line ahead of what was
	 * asked for after it, unless it had started, when it ends saying so: a build as `MACHINE_LOST`,
	 * an investigation as interrupted (as any machine's disconnection ends one).
	 */
	async function poolMachineLost(machineId: string, why: "lost" | "revoked" = "lost") {
		await connections.locked("pool", async () => {
			await readPoolRunners();
			runnerChanged(machineId);
			let state = runnerOf(machineId);
			if (runnerDocument(state) !== undefined || builderOf(state) !== undefined) {
				// A runner gone, once it has observed what of its document is there: what ran there goes
				// back in line or is reported once its copy there ends, and it is spent only then
				// (`runner-machine.ts`). A builder's build goes with it.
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
	/**
	 * Since when each machine has been connected without a break, on this process's clock, the one
	 * `poolUnclaimed`'s `until` is on: set as a connection of it is accepted while none of its others
	 * is open, and gone once its last one ends. A Planner it held before this process started is
	 * adopted there only if it has been connected since before its wait ran out, however late the
	 * pool next looks (`claimPool`). Kept only until every such Planner is settled.
	 */
	let poolReturned = new Map<string, number>();
	/**
	 * The connections accepted once their machine's token was checked again, while they last: only
	 * they make their machine back (`poolReturned`), never one still opening.
	 */
	let poolAccepted = new Set<string>();
	/** Every Planner found at start is settled: nothing needs `poolReturned` any more. */
	let poolClaimed = false;
	let poolRecovery: Promise<void> | undefined;
	/** When this process started: what an earlier one left is what was issued before it. */
	let started = auth.clock().getTime();
	/** The same moment by a monotonic clock, to find it on storage's clock later (`recoverPool`). */
	let startedMonotonic = performance.now();
	function resumingInvestigation(value: StoredInvestigation) {
		return !!value.claim && !!value.connectionId && !connections.known(value.connectionId)
			&& (value.state === "running" || value.state === "publishing")
			&& auth.clock().getTime() < Math.min(value.expiresAt, started) + POOL_RUNNER_RECOVERY_MS;
	}
	function mayReconnectInvestigation(value: StoredInvestigation) {
		return resumingInvestigation(value) || !!value.connectionId
				&& connections.known(value.connectionId)
				&& (value.state === "running" || value.state === "publishing")
				&& value.expiresAt > auth.clock().getTime();
	}
	/**
	 * Move attempt `generation` of investigation `id` to `connection`, its machine's newest, after a
	 * restart: only where the claim names that machine under the token it holds now, the machine may
	 * still run the document's work, and the run is still running within its recovery window. Its
	 * run credential is then accepted again, on that connection.
	 */
	function moveInvestigation(id: string, generation: number, connection: Connection) {
		return connections.admitting(connection.machineId, async () => {
			let value = await service.store.get(id);
			if (value?.connectionId === connection.id) return value;
			if (
				value?.claim?.machineId !== connection.machineId || !connection.tokenHash
				|| connections.newest(connection.machineId)?.id !== connection.id
				|| !await machineMay(
					connection.machineId,
					"mcp-token",
					value.documentId,
					requesterOf(value),
				)
			) fail("connection-forbidden");
			let resumed = await service.reconnect(id, connection.id, generation, {
				machineId: connection.machineId,
				tokenHash: Buffer.from(connection.tokenHash).toString("hex"),
			}, mayReconnectInvestigation);
			connections.runToken(connection.id, resumed.documentId, id, generation);
			return resumed;
		});
	}
	/**
	 * An investigation's run credential from before a restart, once its machine is back: its run
	 * moves to that machine's newest connection, as the machine's own report would move it, and the
	 * credential is accepted there. Otherwise, it stays unknown here.
	 */
	async function resumeInvestigationCredential(token: string, asking?: string) {
		let run = !connections.holds(token) ? connections.durableInvestigation(token) : undefined;
		if (!run) return;
		let value = await service.store.get(run.id);
		if (
			!value?.claim || value.documentId !== run.documentId || value.generation !== run.generation
			// A machine asking with the credential must be the one the claim names.
			|| asking !== undefined && asking !== value.claim.machineId
		) {
			return;
		}
		let connection = connections.newest(value.claim.machineId);
		if (!connection) return;
		await moveInvestigation(run.id, run.generation, connection).catch((error: unknown) => {
			if (!(error instanceof ExperimentError)) throw error;
		});
	}
	/**
	 * The machine a stored claim gives run authority to: its machine, only while that machine still
	 * holds the token the claim was made under and the run is live there, or still within its
	 * recovery window after a restart.
	 */
	async function claimedMachine(value: StoredInvestigation): Promise<string | undefined> {
		let claim = value.claim;
		if (!claim) return undefined;
		let held = value.connectionId === undefined ? undefined : connections.get(value.connectionId);
		if (held && held.machineId !== claim.machineId) return undefined;
		if (!held && !resumingInvestigation(value)) return undefined;
		// The token the claim was made under must still be the machine's, as storage has it now: a
		// replacement another process made isn't known to this one's connections yet.
		let machine = await auth.storage.machines.get(claim.machineId);
		if (machine && sameToken(machine, Buffer.from(claim.tokenHash, "hex"))) return claim.machineId;
		// Its own connection under that token: the token went, and the work given under it with it.
		if (held) fail("machine-revoked");
		return undefined;
	}
	async function restoreInvestigations() {
		await readPoolRunners();
		let held = new Set<string>();
		for (let value of await service.store.active()) {
			if (!resumingInvestigation(value) || !value.claim) continue;
			let machine = await auth.storage.machines.get(value.claim.machineId);
			if (
				!machine || !sameToken(machine, Buffer.from(value.claim.tokenHash, "hex"))
				|| !await machineMay(machine, "mcp-token", value.documentId, requesterOf(value))
			) continue;
			let channel = await auth.storage.channels.get(value.documentId);
			if (!channel || channel.archivedAt) continue;
			poolQueue.adopt({
				id: value.id,
				kind: "run",
				alone: true,
				documentId: value.documentId,
				userId: requesterOf(value),
				repositoryId: channel.repositoryId,
				at: value.createdAt,
				needs: channel.needs ?? [],
			}, machine.id);
			held.add(value.id);
		}
		await service.recover(true, value => held.has(value.id) && resumingInvestigation(value));
	}
	function recoverPool() {
		poolRecovery ??= (async () => {
			// This process's start on storage's clock, which Planner credentials are stamped by: one an
			// earlier process just handed out is never taken for this one's when the two clocks differ.
			// The time since it is taken before storage is asked, and storage's clock reads whole
			// milliseconds, up to one behind the true time, so one is added: the start found is never
			// earlier than the true one, and one handed out around then counts as the earlier's, as below.
			let elapsed = performance.now() - startedMonotonic;
			let now = await storedNow();
			let startedAt = now.getTime() + 1 - elapsed;
			// What the pool itself times, the wait for a machine to come back and each item's place in
			// line, is on this process's clock, the one `claimPool` and the line read them by.
			let here = auth.clock().getTime();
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
			// Whom each one ran for: its requester. One without ran on someone's own machine, which keeps
			// no Planner now.
			let found: Array<{ machineId: string; documentId: string; requester: string }> = [];
			for (let value of credentials) {
				// Only one an earlier process issued: what this one gave out it knows the place of. One
				// issued in the very millisecond this one started counts as the earlier's: it may be.
				if (value.expiresAt.getTime() - PLANNER_CREDENTIAL_MS > startedAt) continue;
				let requester = value.requester;
				if (requester === undefined || !await pairedMachine(value.machineId)) continue;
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
						at: here,
						needs: channel.needs ?? [],
					},
					until: here + POOL_RECOVERY_MS,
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
		inUse.set(lease.document, monotonic());
	}
	/**
	 * The Planners found at start (`poolUnclaimed`): adopted where their machine came back within
	 * their time and is connected, whoever's it is, or, past their time, sent to have their copy there
	 * ended before they wait in line again.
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
			} else if (back(machineId) !== undefined) {
				poolUnclaimed.delete(id);
				// Back before its time ran out, it runs there and is adopted. Back only at or after it, it
				// may have run on unheard past it, so its copy there ends first, as for one that never came
				// back, however soon the pool hears of it: a return at `until` itself is late, as the wait
				// ends there (`now >= until`).
				if (back(machineId)! < until) {
					poolQueue.adopt(item, machineId);
					defaults.set(item.documentId, machineId);
					// It ran there before this process started, so it is in use from now, as one its
					// connector reports is (`adoptPlanner`): it goes once idle as any does (`plannersIdle`),
					// never at the pool's next look, which would end the copy whose link is just coming back.
					inUse.set(item.documentId, monotonic());
				} else poolCopies.set(id, { machineId, item, after: "lost" });
			} else if (now >= until) {
				// Not back, nor accepted yet on a connection still opening: its time is up.
				poolUnclaimed.delete(id);
				poolCopies.set(id, { machineId, item, after: "lost" });
			}
		}
		if (!poolUnclaimed.size) {
			poolClaimed = true;
			poolReturned.clear();
			poolAccepted.clear();
		}
	}
	/** Whether a machine has a live connection that was accepted (`poolAccepted`). */
	function acceptedOn(machineId: string, except?: string): boolean {
		return connections.machine(machineId).some(value =>
			value.id !== except && poolAccepted.has(value.id)
		);
	}
	/**
	 * Since when a machine has been back on accepted connections without a break, one of them still
	 * live, on this process's clock (`poolReturned`); none while it has none.
	 */
	function back(machineId: string): number | undefined {
		return acceptedOn(machineId) ? poolReturned.get(machineId) : undefined;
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
			await options.attachments?.()?.stopMachine(
				item.documentId,
				machineId,
				NOTICES["machine-lost"](),
			);
			poolIdle.delete(item.id);
			let channel = await auth.storage.channels.get(item.documentId);
			// It needs what its document needs now, which may have changed since it was asked for. One
			// that stalled, or whose runner was released idle, waits for someone to ask: never a runner
			// nobody asked for.
			if (mayQueuePlanner(channel)) {
				// It starts again for that: only one put back in line does.
				starts.set(item.documentId, {
					missed: 0,
					...starts.get(item.documentId),
					again: "machine-lost",
				});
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
				await service.stop(item.id, "interrupted", RUN_REASONS["machine-lost-investigation"]());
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
				// One whose machine's token was replaced as it was answered gets nothing.
				if (answer.ok) {
					await stillAsked(request);
					onAnswered.get(request)?.();
				}
				return answer;
			} catch (error) {
				if (error instanceof PoolImageTimingRefused) {
					console.warn(
						`chopin: Azure IMDS document time refused (difference ${error.differenceMs} ms); check clock synchronization`,
					);
					let retry = json({
						error: "attestation-clock",
						message:
							"The Azure document's time differs from the server clock. Check clock synchronization and retry the same proof while its challenge is live.",
					}, 503);
					retry.headers.set("retry-after", "5");
					return retry;
				}
				if (error instanceof ConnectLater) {
					let later = json({ error: error.code, message: error.message }, error.status);
					later.headers.set("retry-after", String(error.retryAfter));
					return later;
				}
				if (error instanceof PoolImageBusy || error instanceof PoolVmMappingMissing) {
					let response = error instanceof PoolImageBusy
						? json({
							error: "attestation-busy",
							message: "Pool pairing is busy. Wait for the time in Retry-After, then try again.",
						}, error.status)
						: json({
							error: "attestation-not-registered",
							message:
								"The scaler hasn't registered this VM's identity. Retry the same proof while its challenge is still live.",
						}, 503);
					response.headers.set(
						"retry-after",
						String(error instanceof PoolImageBusy ? error.retryAfter : 60),
					);
					return response;
				}
				if (error instanceof AttestationRefused && error.code === "attestation-issuer-unpinned") {
					return json({
						error: error.code,
						message:
							"Azure used a certificate issuer this server doesn't trust. Ask the server operator to compare the issuer in its log with Microsoft's Azure CA list.",
					}, 403);
				}
				if (error instanceof ChannelArchived) {
					console.warn(
						`chopin: refused ${method} ${path} for archived document ${error.channelId}`,
					);
					return json({ error: "document-archived", message: error.message }, 409);
				}
				if (error instanceof ChannelMissing) {
					console.warn(
						`chopin: refused ${method} ${path} for missing document ${error.channelId}`,
					);
					return json({ error: "not-found", message: error.message }, 404);
				}
				let code = error instanceof ExperimentError || error instanceof AttestationRefused
					? error.code
					: error instanceof z.ZodError || error instanceof SyntaxError
					? "invalid-request"
					: "unavailable";
				let message = error instanceof ExperimentError && error.message !== code
					? error.message
					: unreadBody(error);
				let refusal = json(
					{
						error: code,
						...(message ? { message } : {}),
						...(code === CONNECTOR_UPDATE_REQUIRED ? versions : {}),
					},
					code === "invalid-request"
						? 400
						: code === "authentication-required"
								|| code.startsWith("machine-") && code !== "machine-leased"
									&& code !== "machine-not-retired"
						? 401
						: code.includes("forbidden") || code === "pool-key-invalid"
								|| code === "operator-required" || code === "scaler-required"
								|| code === "attestation-invalid" || code === "attestation-not-a-vm"
								|| code === "attestation-required"
						? 403
						: code === "not-found" || code === "pool-disabled" || code === "attestation-disabled"
								|| code === "snapshot-images-off" || code === "pool-machine-not-found"
						? 404
						: code === "pool-labels-invalid"
						? 422
						: code === "unavailable"
						? 503
						: 409,
				);
				// What couldn't be answered now, as while the database is away, says when to ask again.
				if (refusal.status === 503) refusal.headers.set("retry-after", "5");
				return refusal;
			}
		});
	}
	/** What a connector should run: the protocols spoken here and the recommended release. */
	let versions = { protocol: CONNECTOR_PROTOCOLS, version: recommended ?? null };
	/** Whether connectors' relays push for their launches here (`relayServed`, GIT_RELAY). */
	let relayed = relayServed(auth.config, auth.machines.durable);
	// `ai` says the Planners this Chopin asks machines to run take their sessions' models from
	// people's AI accounts in it, so a connector starts its spare Planners that way from the start.
	route("GET", "/api/connector/version", async () =>
		json({
			...versions,
			...(options.ai?.() && options.planners && auth.machines.durable ? { ai: "chopin" } : {}),
			...(auth.config.snapshotImages ? { snapshotImages: true, snapshotImagesOs: ["linux"] } : {}),
			// Pool machines build repositories' bases (`/api/connector/base-build`).
			...(baseBuilds ? { baseBuilds: true } : {}),
			// A launch whose connector's relay pushes for it asks for a token that writes no code
			// (`/api/connector/github-token`'s `uses`), which a connector asks only where this says so.
			// GIT_RELAY=off takes it back, and everything that rides on the relay with it.
			...(relayed ? { gitRelay: true } : {}),
			// Pushes route through Chopin's separate git proxy (`/git/<owner>/<repo>`) with an
			// exchanged `ORIGIN/git` token only when explicitly opted in (`GIT_PROXY_PUSH=on`) after
			// the push-capable proxy is deployed and serving, and the launch git relay is on (`GIT_RELAY`).
			...(relayed && auth.config.gitProxy && auth.config.gitProxyPush && options.app && signer
				? { gitPush: true }
				: {}),
			// Launches that declare `github-tools` use `/mcp`'s pull request tools instead of a GitHub
			// App token (`GITHUB_TOOLS=on`), advertised only where the git relay is served (`GIT_RELAY`
			// not `off`) and pushes route through Chopin's git proxy (`gitPush`, i.e. `GIT_PROXY_PUSH=on`)
			// so branch ownership is recorded for `open_pull_request`.
			...(relayed && auth.config.githubTools && auth.config.gitProxy && auth.config.gitProxyPush
					&& options.app && signer
				? { githubTools: true }
				: {}),
			// The pool scaler says when a retired pool machine's VM is gone
			// (`POST /api/pool/machines/:id/deleted`).
			poolMachineDeleted: true,
			// The scaler's VM mappings take the scale set each VM belongs to (`scaleSet`), which a
			// Chopin without this refuses.
			poolVmScaleSet: true,
		}));
	let imageAdmission = new PoolImageAdmission();
	if (auth.config.snapshotImages) {
		let { signing, openssl } = auth.config.snapshotImages;
		let store = auth.storage.machines;
		let mappingSchema = z.strictObject({ resourceId: z.string().min(1).max(1024), vmId: z.guid() });
		let mappingPut = mappingSchema.extend({
			createdAt: z.iso.datetime({ offset: true }).refine(value =>
				value.endsWith("Z") || value.endsWith("+00:00")
			).optional(),
			// The Flexible scale set Azure Resource Manager says the VM belongs to
			// (`virtualMachineScaleSet.id`), which makes it a fork's copier where it is the copier set.
			scaleSet: z.string().max(1024).refine(value => !!scaleSetId(value), {
				params: {
					needs:
						"needs a scale set's resource ID: /subscriptions/SUBSCRIPTION/resourceGroups/GROUP/providers/Microsoft.Compute/virtualMachineScaleSets/NAME",
				},
			}).optional(),
		});
		for (let method of ["PUT", "DELETE"] as const) {
			route(method, "/api/pool/attestations/mappings", async request => {
				let token = bearer(request);
				let scaler = sha256(token);
				if (
					!token.startsWith(POOL_SCALER_PREFIX) || !auth.config.operators?.size
					|| !await auth.storage.pool.scalerToken(scaler)
				) fail("authentication-required");
				let asked = await body(request, 2048);
				let mapping = method === "PUT" ? mappingPut : mappingSchema;
				let input = mapping.safeParse(asked);
				if (!input.success) {
					return json({ error: "invalid-request", message: unreadBody(input.error, mapping) }, 400);
				}
				let vm = virtualMachine(input.data.resourceId);
				if (!vm) {
					return json({
						error: "invalid-request",
						message: NOT_A_VM,
					}, 400);
				}
				let vmId = input.data.vmId.toLowerCase();
				let createdAt = "createdAt" in input.data && typeof input.data.createdAt === "string"
					? new Date(input.data.createdAt)
					: undefined;
				if (
					createdAt
					&& (!Number.isFinite(createdAt.getTime())
						|| createdAt.getTime() > auth.clock().getTime() + 30_000)
				) {
					return json({
						error: "invalid-request",
						message:
							"Use the VM's UTC creation time from Azure inventory. Check the server clock if that time is in the future.",
					}, 400);
				}
				let config = auth.config.poolAttestation;
				if (config && windowsPoolVm(config, vm)) {
					fail(
						"snapshot-os-unsupported",
						"Windows pool VMs use the Windows name fence, not image mappings.",
					);
				}
				if (method === "PUT" && (!config || !allowedPoolVm(config, vm))) {
					fail("attestation-invalid");
				}
				// The token is checked again in the write itself, so a revocation that lands meanwhile
				// leaves no mapping or fence behind.
				let scaleSet = "scaleSet" in input.data && typeof input.data.scaleSet === "string"
					? scaleSetId(input.data.scaleSet)
					: undefined;
				let changed = method === "PUT"
					? await store.registerPoolVm(scaler, vm.resourceId, vmId, createdAt, scaleSet)
					: await store.removePoolVm(scaler, vm.resourceId, vmId);
				if (changed === "unauthorized") fail("authentication-required");
				if (changed !== true && method === "PUT") {
					let why = changed === "vm-used"
						? "its VM UUID paired or was removed already, so its mapping never changes"
						: changed === "scale-set-fixed"
						? "its scale set was fixed when it was first mapped, and this asks for another"
						: "its resource has a live machine, a fence or another VM's mapping, or the VM is mapped at another resource";
					console.error(
						`chopin: refused the scaler's mapping of VM ${vm.resourceId} (vmId ${vmId}): ${why}`,
					);
					fail(
						"attestation-in-use",
						changed === "scale-set-fixed"
							? "This VM was first mapped with another scale set, or none, and a mapping's scale set never changes. Send exactly what the first mapping sent."
							: changed === "vm-used"
							? "This VM paired or was removed already, so its mapping can't change. Map a new VM instead."
							: "This VM can't be mapped: its resource has a live machine, a fence or another VM's mapping, or the VM is mapped at another resource.",
					);
				}
				if (!changed) fail("attestation-in-use");
				return new Response(null, { status: 204 });
			});
		}
		async function refuseLeasedRegistration(request: Request, machine: StoredMachine | undefined) {
			if (!machine?.lease) return;
			await readPoolRunners();
			let revoked = await revokePoolMachine(machine.id, bearer(request)).catch(
				(error: unknown) => {
					if (error instanceof MachineCutoffError) return error;
					throw error;
				},
			);
			if (revoked) await disconnectMachine(machine.id, "machine-revoked", "revoked");
			if (revoked instanceof MachineCutoffError) throw revoked;
			fail("machine-revoked");
		}
		async function snapshotMachineOf(request: Request) {
			compatible(request, auth.config.origin, recommended);
			let machine = await machineOf(request);
			let config = auth.config.poolAttestation;
			let vm = machine.resourceId ? virtualMachine(machine.resourceId) : undefined;
			if (config && vm && windowsPoolVm(config, vm)) {
				fail(
					"snapshot-os-unsupported",
					"Image snapshots are available on Linux pool machines only for now.",
				);
			}
			if (machine.owner.kind !== "pool" || !machine.vmId || !machine.resourceId) {
				fail(
					"attestation-required",
					"This machine didn't pair with signed Azure proof. Pair a Linux pool VM through its image helper before registering a key.",
				);
			}
			await refuseLeasedRegistration(request, machine);
			if (!config || !vm || !allowedPoolVm(config, vm)) fail("attestation-invalid");
			return { machine, vmId: machine.vmId, subscriptionId: vm.resourceId.split("/")[2]! };
		}
		route("POST", "/api/connector/pair-challenges", async request => {
			compatible(request, auth.config.origin, recommended);
			if (poolLabelsSaid(aboutMachine(request).capabilities).os !== "linux") {
				fail(
					"snapshot-os-unsupported",
					"Image snapshots are available on Linux pool machines only for now.",
				);
			}
			let asked = z.strictObject({ resourceId: z.string().min(1).max(1024) }).safeParse(
				await body(request, 2048),
			);
			let vm = asked.success && virtualMachine(asked.data.resourceId);
			let config = auth.config.poolAttestation;
			if (
				!vm || !config || !allowedPoolVm(config, vm) || windowsPoolVm(config, vm)
				|| !await imageAdmission.lookup(() => store.poolVmCanPair(vm.resourceId))
			) {
				throw new PoolVmMappingMissing();
			}
			let now = auth.clock();
			imageAdmission.pair(now);
			return json({ challenge: issuePairChallenge(signing, vm.resourceId, now) });
		});
		route("POST", "/api/connector/register-key-challenges", async request => {
			let { machine } = await snapshotMachineOf(request);
			let { publicKey } = fit(
				z.strictObject({ publicKey: z.unknown() }),
				await body(request, 1024),
			);
			let key = poolImagePublicKey.safeParse(publicKey);
			if (!key.success) {
				fail(
					"key-invalid",
					"Use the helper's 32-byte Ed25519 public key in base64url without padding.",
				);
			}
			imageAdmission.issue(auth.clock());
			let challenge = await issuePoolKeyChallenge(store, signing, auth.clock, {
				machineId: machine.id,
				publicKey: key.data,
			});
			return json({ challenge });
		});
		route("POST", "/api/connector/register-key", async request => {
			let { machine, vmId, subscriptionId } = await snapshotMachineOf(request);
			let { challenge, document, proof } = fit(
				registerPoolImageKey,
				await body(request, 64 * 1024),
			);
			let now = auth.clock();
			let { issued, fields } = await readPoolImageChallenge(
				store,
				signing.publicKey,
				{ purpose: "register-key" },
				challenge,
				now,
			);
			let publicKey = poolImagePublicKey.safeParse(fields.publicKey);
			if (fields.machineId !== machine.id || !publicKey.success) fail("attestation-invalid");
			if (!verifyPoolKeyProof(challenge.payload, proof, publicKeyFromRaw(publicKey.data))) {
				fail("attestation-invalid");
			}
			let verified = await attestPoolImageChallenge(
				issued,
				document,
				subscriptionId,
				auth.clock,
				imageAdmission,
				options.verifyPoolImds ?? (response => verifyImdsDocument(response, openssl)),
			);
			if (verified.vmId !== vmId) fail("attestation-invalid");
			let bound = await store.bindPoolImageKey(
				machine,
				vmId,
				publicKey.data,
				verified.challenge,
				auth.clock(),
			)
				.catch((error: unknown) => {
					if (error instanceof StorageError && error.failure === "conflict") return false;
					throw error;
				});
			if (!bound) {
				await refuseLeasedRegistration(request, await store.get(machine.id));
				fail(
					"key-registration-refused",
					"Chopin didn't bind this image key. Use the same key with a fresh challenge before the machine takes its first lease.",
				);
			}
			return new Response(null, { status: 204 });
		});
	}
	route("POST", "/api/connector/pairings", async request => {
		compatible(request, auth.config.origin, recommended);
		let asked = await body(request);
		// A pool machine is known by what it says it is from its pairing (its OS and size), so the pool
		// counts it before it first connects.
		let capabilities = aboutMachine(request).capabilities;
		if (asked && typeof asked === "object" && "attestation" in asked) {
			if (auth.config.snapshotImages) {
				let parsed = fit(attestedPairingSchema.extend(poolImageAnswer.partial().shape), asked);
				let proof = parsed.challenge || parsed.document ? fit(poolImageAnswer, parsed) : undefined;
				return json(await attested(parsed.attestation, capabilities, proof));
			}
			return json(await attested(fit(attestedPairingSchema, asked).attestation, capabilities));
		}
		let { key, pool, label } = fit(pairingSchema, asked);
		// A person's own machine pairs no more: Chopin runs work only on its pool.
		if (!pool) {
			fail(
				"not-found",
				"Chopin pairs only its pool's machines, with an operator's key or a VM's attestation.",
			);
		}
		return json(await pooled(key, label, capabilities));
	});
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
			let revoked = await revokePoolMachine(older.id).catch((error: unknown) => {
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
		let { machine, token } = await auth.machines.pairPool(
			label,
			undefined,
			undefined,
			false,
			capabilities,
		);
		poolPaired = true;
		await auth.storage.pool.pairedWith(keyId, machine.id);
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
	async function attested(
		token: string,
		capabilities?: string[],
		proof?: z.infer<typeof poolImageAnswer>,
	) {
		let config = auth.config.poolAttestation;
		if (!config) fail("attestation-disabled");
		let { os } = poolLabelsSaid(capabilities);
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
		let verified;
		let trustedOs = windowsPoolVm(config, vm) ? "windows" : "linux";
		if (auth.config.snapshotImages && os !== trustedOs) {
			console.warn(
				`chopin: refused pool VM ${
					JSON.stringify(vm.resourceId)
				} with a mismatching OS label; check CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES`,
			);
			fail(
				"pool-labels-invalid",
				"This VM's OS label doesn't match its configured pool. Check CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES.",
			);
		}
		if (auth.config.snapshotImages && trustedOs === "windows" && proof) {
			fail(
				"snapshot-os-unsupported",
				"Image snapshots are available on Linux pool machines only for now.",
			);
		}
		if (auth.config.snapshotImages && trustedOs === "linux") {
			if (!proof) fail("attestation-invalid");
			let { issued } = await readPoolImageChallenge(
				auth.storage.machines,
				auth.config.snapshotImages.signing.publicKey,
				{ purpose: "pair", resourceId: vm.resourceId },
				proof.challenge,
				auth.clock(),
			);
			verified = await attestPoolImageChallenge(
				issued,
				proof.document,
				vm.resourceId.split("/")[2]!,
				auth.clock,
				imageAdmission,
				options.verifyPoolImds
					?? (response => verifyImdsDocument(response, auth.config.snapshotImages!.openssl)),
			);
		}
		let paired = await auth.machines.pairPool(
			vm.name,
			vm.resourceId,
			verified,
			!!auth.config.snapshotImages,
			capabilities,
		).catch(
			(error: unknown) => {
				if (error instanceof PoolVmMappingMissing) throw error;
				if (error instanceof PoolImageProofRequired) {
					fail(
						"attestation-required",
						"This registered Linux resource requires signed Azure proof from its image helper.",
					);
				}
				if (error instanceof StorageError && error.failure === "conflict") {
					fail("attestation-in-use");
				}
				throw error;
			},
		);
		console.info(`chopin: pool machine ${paired.machine.id} paired as ${vm.resourceId}`);
		await runnersMoved();
		return { token: paired.token };
	}
	/**
	 * A paired machine connects; the connection's token lives only in memory. No machine reads GitHub
	 * as itself, so none serves a checkout of its own: protocol 5 leaves out each checkout it names
	 * and says so in `refused`, while an older connector, whose one checkout is the only repository
	 * it serves, is refused.
	 */
	route("POST", "/api/connector/connections", async request => {
		compatible(request, auth.config.origin, recommended);
		let about = aboutMachine(request);
		let machine = await machineOf(request);
		// A pool machine is placed by what its labels say it is: one that doesn't say is refused,
		// before anything of it is written.
		if (machine.owner.kind === "pool") {
			poolLabelsSaid(about.capabilities);
			saysImage(machine, about.capabilities);
			// A copier, by its VM's scale set as the scaler said it, takes no other work, whatever its
			// labels say.
			if (await isCopier(machine)) about = { ...about, copier: true };
		}
		// Work goes only to a connector that runs each agent in a sandbox of its own. An older one is
		// told what its image needs, whatever it says of its agents, and one that says it can't is
		// refused with its own words; either is kept on the machine, as `/api/connector/capability`
		// keeps it, to say why while it is away.
		let older = protocolOf(request) < NVX_PROTOCOL;
		if (older || !runsAgentsApart(about.sandbox)) {
			let release = releaseVersion(request);
			let problem = older
				? {
					reason: `Its chopin${
						release ? ` ${release}` : ""
					} runs agents outside a sandbox of their own.`,
					fix: `make its image again with ${imageChopin(recommended)}`,
				}
				: about.sandbox?.engine === "none"
				? { reason: about.sandbox.reason, ...about.sandbox.fix ? { fix: about.sandbox.fix } : {} }
				: about.sandbox?.engine === "vm"
				? { reason: VM_NOT_YET }
				: undefined;
			if (problem) await auth.storage.machines.vmProblem(machine.id, problem, machine.tokenHash);
			microvmsOnly(request, auth.config.origin, recommended);
		}
		let input = fit(connectionSchema, await body(request));
		if (machine.vmProblem) {
			await auth.storage.machines.vmProblem(machine.id, undefined, machine.tokenHash);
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
		if (protocol < ANY_REPOSITORY_PROTOCOL) {
			fail(input.checkouts.length === 1 ? "repository-forbidden" : "invalid-request");
		}
		let refused = input.checkouts.map(checkout => checkout.repository);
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
				[],
				about,
			);
			// A connection says what its machine has and applies; one from before machine resources
			// says nothing. Kept once it opened, in the same turn of the machine's admission, so no
			// report of its last connection comes between: from now on this one's reports are the
			// machine's. One storage can't keep is written by a later request.
			let saved = resourcesSaved.has(machine.id)
				? resourcesSaved.get(machine.id)
				: machine.resourceReport;
			if (sameResources(about.resources, saved)) resourcesSaved.set(machine.id, saved);
			else {
				try {
					await auth.storage.machines.reportResources(
						machine.id,
						about.resources,
						machine.tokenHash,
					);
					resourcesSaved.set(machine.id, about.resources);
				} catch (error) {
					resourcesSaved.set(machine.id, saved);
					console.error(
						`chopin: could not record the resources of machine ${machine.id} -`,
						error instanceof Error ? error.message : "unknown error",
					);
				}
			}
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
		// Builds waiting on its machine's earlier connections wait on this one now; the connection
		// opens whatever happens to them, and the sweep tries again.
		try {
			await implementation?.connected(going);
		} catch (error) {
			console.error(`chopin: could not move the queued builds of machine ${machine.id} -`, error);
		}
		// Back since its answer is final, for a Planner it held before this process started
		// (`claimPool`), unless another of its accepted connections was open all along. Only a
		// connection accepted is: past every check that can still refuse it, the last as its answer
		// goes out (`onAnswered`), so one refused or failed counts for nothing.
		onAnswered.set(request, () => {
			if (
				poolClaimed || !connections.machine(machine.id).some(value => value.id === connection.id)
			) {
				return;
			}
			if (!acceptedOn(machine.id, connection.id) || !poolReturned.has(machine.id)) {
				poolReturned.set(machine.id, auth.clock().getTime());
			}
			poolAccepted.add(connection.id);
		});
		connections.wakeConnection(connection);
		// What waits in the line may go to it now.
		void plannersMoved(machine.id).catch(error =>
			console.error("chopin: could not ask a connected machine for Planners -", error)
		);
		return json({
			token,
			connection: { id: connection.id, checkouts: [] },
			...(refused.length ? { refused } : {}),
			machine: machine.id,
			// Its Planner poll may name `held`, which a Chopin from before refuses.
			takesHeld: true,
			...told(connection, machine),
		});
	});
	/** The coding agent a connection runs, as it answered ACP initialize at its first job. */
	route("POST", "/api/connector/agent", async request => {
		compatible(request, auth.config.origin, recommended);
		let { connection } = connections.lookup(bearer(request));
		connection.about = { ...connection.about, agent: fit(agentSchema, await body(request)) };
		return json({ ok: true });
	});
	/**
	 * A short-lived credential with which a pool machine's Planner backend attaches one document over
	 * `/api/v1/agent`: only a document the pool placed on the machine, named by its id, or by the
	 * address its Planner poll told the machine (`toldAddress`), for the person whose request placed
	 * it there, who must be able to write it, asked with their own live sign-in. No machine reads
	 * GitHub as itself, and a person's own machine runs no Planner. Under AUTH_MODE=local there is no
	 * such credential to issue.
	 */
	route("POST", "/api/connector/planner", async request => {
		let planners = options.planners;
		if (!planners || !auth.machines.durable) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		let { document } = fit(
			z.object({ document: z.string().min(1).max(2048) }).strict(),
			await body(request),
		);
		let id = isChannelId(document) ? document : await toldAddress(machine.id, document);
		if (!id) fail("not-found");
		let channel = await placedDocument(id);
		let requester = plannerRequester(machine.id, channel);
		if (
			requester === undefined
			|| !await machineMay(machine, "planner-credential", channel.id, requester)
		) fail("run-unknown", "Chopin no longer runs this document's Planner on this machine.");
		// The credential counts as handed out when their sign-in was found, and is stored only while
		// that sign-in still has its cookie: a browser's sign-out of it, or signing them out
		// everywhere, while the rest of this is checked leaves nothing stored. Found as of the
		// database's clock, which signing them out everywhere is stamped on.
		let authorizedAt = await storedNow();
		let generation = await signOutGeneration(auth.storage, requester);
		let session = await auth.sessions.forUser(requester);
		if (!session) {
			let user = await auth.storage.users.get(requester);
			fail(
				"requester-sign-in-required",
				signedOut(user?.login ?? requester, auth.config.origin),
			);
		}
		await documentAccess(browser(session), channel.id, true);
		await auth.machines.seen(machine);
		let url = new URL(await documentUrl(channel, auth.storage.channels), auth.config.origin).href;
		let issued = await machineRefusal(() =>
			planners.issue(machine, channel.id, requester, {
				at: authorizedAt,
				login: session.session.id,
				generation,
			})
		).catch((error: unknown) => {
			if (error instanceof GitHubTokenError && error.terminal) {
				fail("requester-sign-in-required", error.message);
			}
			throw error;
		});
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
		// `guest` says it is someone's on a machine they don't own: the connector runs it apart.
		// `takesLines`: its start-failure report may carry what the backend last printed.
		return json({
			...issued,
			guest: true,
			takesLines: true,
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
		let { documents } = fit(
			z.object({
				documents: z.array(
					z.object({
						id: z.string().min(1).max(256),
						reset: z.number().int().nonnegative().optional(),
					}).strict(),
				).max(500),
			}).strict(),
			await body(request),
		);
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
	 * A pool runner whose Planner guest woke from saved memory asks whether the guest may have the
	 * network: its memory may still hold credentials of earlier runners of its key, so the answer is
	 * yes only once each of those is spent and every GitHub App token it was handed is known ended
	 * (`runnerFence`). Asked by the runner leased for `document`, and no other machine. No clock
	 * decides: an earlier runner whose tokens no writer can vouch for keeps it closed.
	 */
	route("POST", "/api/connector/planner/fence", async request => {
		if (!auth.machines.durable) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		let { document } = fit(
			z.object({ document: z.string().min(1).max(256) }).strict(),
			await body(request),
		);
		// The gate every Planner credential passes: a live, unspent pool runner leased for this document.
		let lease = machine.lease;
		if (!lease || !await machineMay(machine, "planner-credential", document)) fail("not-found");
		let earlier = await auth.storage.machines.earlierRunners(lease.key, machine.id);
		// That lookup leaves the asking runner out, so its own standing is read again after it: a runner revoked, spent,
		// given a new token or let go of meanwhile gets no answer.
		let now = await auth.storage.machines.get(machine.id);
		if (!now || !sameToken(now, machine.tokenHash)) fail("machine-revoked");
		if (now.lease?.key !== lease.key || !await machineMay(now, "planner-credential", document)) {
			fail("not-found");
		}
		return json(runnerFence(earlier, {
			fencing: options.lease().fencing,
			// With no GitHub App, this process hands out no App token to settle.
			settled: id => appTokens?.settled(id) ?? true,
		}));
	});
	/**
	 * A machine's connector says why its Planner backend for a document keeps exiting before it
	 * attaches, or, without `failure`, that it no longer does. Only a Planner Chopin asked the
	 * machine to run counts, since what is said here is shown to the document's people.
	 */
	route("POST", "/api/connector/planner/failure", async request => {
		if (!options.planners || !auth.machines.durable) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		let { document, failure } = fit(
			z.object({
				document: z.string().min(1).max(2048),
				failure: z.object({
					attempts: z.number().int().min(1).max(1_000_000),
					how: z.string().max(2000),
					reason: z.string().max(2000).optional(),
					/** What the backend and its launcher last printed: for the server's log alone. */
					lines: launchLines.optional(),
					at: z.number().int().positive(),
				}).strict().optional(),
			}).strict(),
			await body(request),
		);
		let stillHolds = async () =>
			sameToken(await machineRefusal(() => auth.machines.current(machine.id)), machine.tokenHash);
		if (!await stillHolds()) fail("machine-revoked");
		// The connector names the document by the id Chopin told it.
		let documentId = document;
		if (snapshotStartWaiters.has(machine.id) || !dispatched.get(machine.id)?.has(documentId)) {
			return json({ recorded: false });
		}
		// Recorded only while the token it was said with is still the machine's, read right before.
		if (!await stillHolds()) fail("machine-revoked");
		if (!failure) forgetStartFailure(documentId, machine.id);
		else {
			let now = auth.clock().getTime();
			// Its people are told only a kind from a fixed set and how it ended, in a checked shape:
			// what the backend printed can echo a provider's refusal with its key, so its lines go to
			// the server's log alone, masked. A connector before 0.0.63 sends its last line as the
			// reason, which is told only by its kind.
			// A line its sandbox's launcher printed says the sandbox failed before the program could:
			// the machine's, whatever the program's kind would say.
			let kind: StartFailureKind = failure.lines?.some(line => line.source === "launcher")
				? "sandbox"
				: isStartFailureKind(failure.reason)
				? failure.reason
				: startFailureKind(failure.how, failure.reason);
			if (!isStartFailureKind(failure.reason) && failure.reason) {
				console.warn(
					"[planner] a start failure in words Chopin doesn't write, told only by its kind:",
					textOutput(failure.reason),
				);
			}
			let reason = startFailureSaid(kind, checkedHow(failure.how));
			logLaunchLines(
				`the Planner of document ${documentId} on machine ${machine.id}`,
				failure.lines,
			);
			let known = startFailures.get(documentId) ?? new Map<string, StartFailure>();
			// The time is the server's own: a connector's clock is its own.
			known.set(machine.id, { attempts: failure.attempts, reason, at: now, kind });
			startFailures.set(documentId, known);
			// On its pool runner, a start that failed again, as its connector's next try did too, for
			// the machine's sake is one that missed: the runner closes now, as its start deadline
			// would, rather than holding a VM until then. One exit alone may be a blip that the next
			// try gets past. One for the person's sake (their AI account) keeps its runner: no fresh
			// machine fixes it, and its status says why from now, so they can.
			// Once is enough for its start deadline to count whoever is signed in: the fault is the
			// machine's.
			if (machine.owner.kind === "pool" && START_FAILURE_SIDE[kind] === "machine") {
				await connections.locked("pool", async () => {
					await readPoolRunners();
					if (runnerDocument(runnerOf(machine.id)) !== documentId) return;
					await runnerEvent(machine.id, {
						type: failure.attempts >= PLANNER_FAILURE_SHOWN_AT ? "start-failed" : "start-fault",
					});
				});
			}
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
	/**
	 * A run on a machine Chopin still has, as its credentials need it: a build, investigation or
	 * prototype still under way. None once its starter was signed out everywhere at or after it
	 * began (`signedOutSince`): every credential of a run asks here, so each is refused from then on.
	 */
	async function launchRun(
		id: string,
		document: string | undefined,
	): Promise<LaunchRun | undefined> {
		// Read with its latest Run's stamp, so what is decided here is decided of that Run.
		let attempt = await auth.storage.experiments.attempt(id);
		let investigation = attempt?.value;
		if (attempt && investigation) {
			if (!["queued", "running", "publishing"].includes(investigation.state)) return undefined;
			let repository = investigation.input?.source.repository;
			if (!repository) return undefined;
			let starter = investigation.input?.authorizer ?? investigation.requester;
			// Its credentials are of its claim now (`attempt` below).
			if (await attemptSignedOut(attempt, investigation.generation)) return undefined;
			let held = investigation.connectionId
				? connections.get(investigation.connectionId)
				: undefined;
			return {
				kind: investigation.spike ? "spike" : "investigation",
				repository,
				starter,
				...(investigation.claim
					? await claimedMachine(investigation).then(machineId => machineId ? { machineId } : {})
					: held
					? { machineId: held.machineId }
					: {}),
				documentId: investigation.documentId,
				attempt: investigation.generation,
				...(investigation.input?.source.branch
					? { baseBranch: investigation.input.source.branch }
					: {}),
			};
		}
		if (!document) return undefined;
		// Builds are known once the process serves them: a run asking before then, as during a
		// restart, is told to ask again, never that its build is gone.
		if (!options.implementations) return undefined;
		let implementations = options.implementations();
		if (!implementations) fail("unavailable", "Chopin is starting. Try again in a moment.");
		let found = await implementations.build(document, id);
		if (!found) return undefined;
		let { startedAt, signOutGeneration, ...build } = found;
		if (await signedOutSince(auth.storage, build.starter, startedAt, signOutGeneration)) {
			return undefined;
		}
		return { kind: "build", ...build, documentId: document };
	}
	/**
	 * Whether claim `claim` of an investigation, read with its latest Run's stamp (`attempt`), stands
	 * no more: a claim from before that Run is an earlier Run's, which has no stamp of its own, and
	 * is refused; one of that Run is refused once the person it runs for was signed out everywhere
	 * since it was asked for (`signedOutSince`). A Run after they signed in again is a new one, and
	 * runs. One whose time isn't kept, queued before Runs were timed, counts as begun before any
	 * sign-out of theirs: its card's time is some process's clock, which can't be compared with the
	 * sign-out's.
	 */
	async function attemptSignedOut(attempt: InvestigationAttempt, claim: number): Promise<boolean> {
		if (attempt.run !== undefined && claim <= attempt.run) return true;
		let { value } = attempt;
		return signedOutSince(
			auth.storage,
			value.input?.authorizer ?? value.requester,
			attempt.at,
			attempt.generation,
		);
	}
	/** Whether a build still under way began before its person was signed out everywhere. */
	async function buildSignedOut(documentId: string, id: string): Promise<boolean> {
		let build = await options.implementations?.()?.build(documentId, id);
		return !!build
			&& await signedOutSince(
				auth.storage,
				build.starter,
				build.startedAt,
				build.signOutGeneration,
			);
	}
	/** Why a run its person was signed out everywhere since it began goes no further. */
	async function signedOutRun(userId: string) {
		let login = (await auth.storage.users.get(userId))?.login ?? userId;
		return chopinWords(
			`@${login} was signed out of Chopin everywhere, so this run goes no further. `
				+ "Run it again once signed in to start a new attempt.",
		);
	}
	/** Signs launches' MCP tokens; see `mcp-token.ts`. Every deployment has the key it needs. */
	let mcpTokens: McpTokens | undefined;
	let mcpSources = {
		get tokens() {
			return mcpTokens ??= new McpTokens(auth.config.encryptionKey, auth.config.origin);
		},
		now: () => auth.clock().getTime(),
		// Judged on the database's clock, as it was stamped: a process whose clock is behind takes no
		// credential past its expiry.
		plannerCredential: async (digest: Uint8Array) => {
			let found = await auth.storage.plannerCredentials.find(digest, storedAt());
			// What else it is judged by, as a token's own end, it is judged by no earlier than the read.
			return found && { ...found, at: (await storedNow()).getTime() };
		},
		runCredential(token: string): ReturnType<McpTokenSources["runCredential"]> {
			try {
				let { grant, connection } = connections.lookup(token);
				return grant.run
					? {
						runId: grant.run.id,
						documentId: grant.run.documentId,
						machineId: connection.machineId,
						// A build never starts again under its ID; an investigation's claim counts its attempts.
						...(grant.run.kind ? {} : { attempt: grant.run.generation }),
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
			refuseUnadmitted(await admittedToMint(user), user.login, "a token for Chopin's tools");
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
		let from = fit(
			z.union([
				z.object({ planner: credential }).strict(),
				z.object({ run: credential }).strict(),
			]),
			await body(request),
		);
		if ("run" in from) await resumeInvestigationCredential(from.run, machine.id);
		let minted = await mintMcpToken(mcpSources, machine, from);
		await auth.machines.seen(machine);
		return json((await stillLive(request, minted, undefined, "planner" in from)).minted);
	});
	// The git proxy's process asks these, with the secret the two share; see `git-routes.ts`.
	if (auth.config.gitProxy) {
		/**
		 * Each person's push access to a repository as GitHub last said it, by user and node ID, and
		 * when it was asked.
		 */
		let roles = new Map<
			string,
			{ asked: TwoClockMoment; role: Promise<"push" | "no-push" | "missing"> }
		>();
		let gitRole: GitAccessSources["role"] = (user, repository) => {
			let app = options.app;
			if (!app) return Promise.resolve("missing");
			let key = `${user.id}\n${repository.id}`;
			let kept = roles.get(key);
			if (kept && kept.asked.left(ROLE_MS) > 0) return kept.role;
			let asked = moment();
			let role = (async () => {
				let found = await withRepositoryReader(
					app,
					repository.owner,
					repository.name,
					token =>
						app.repositoryFor(token, repository.owner, repository.name, {
							login: user.login,
							nodeId: user.id,
						}),
				);
				if (!found || found.id !== repository.id) return "missing" as const;
				return found.permissions.push ? "push" as const : "no-push" as const;
			})();
			roles.set(key, { asked, role });
			if (roles.size > 4096) roles.delete(roles.keys().next().value!);
			// GitHub not answering is asked again next time, never kept as an answer.
			role.catch(() => {
				if (roles.get(key)?.role === role) roles.delete(key);
			});
			return role;
		};
		let workflowEdits = (repository: string) =>
			!!auth.config.workflowRepositories?.has(repository.toLowerCase());
		let gitSources: GitAccessSources = {
			get tokens() {
				return mcpSources.tokens;
			},
			now: mcpSources.now,
			machines: auth.machines,
			machineMay,
			plannerCredential: mcpSources.plannerCredential,
			run: mcpSources.run,
			...(options.documentBaseBranch ? { baseBranch: options.documentBaseBranch } : {}),
			workflowEdits,
			channel: id => auth.storage.channels.get(id),
			user: id => auth.storage.users.get(id),
			admitted: vouched,
			role: gitRole,
		};
		let access = (token: string): Promise<AccessDecision> =>
			auth.machines.durable
				? gitAccess(gitSources, token)
				: Promise.resolve({
					ok: false,
					refusal: {
						status: 403,
						error: "launch-ended",
						message: "This Chopin keeps no machines, so no launch reaches git through it.",
					},
				});
		let gitOperationKey = createHmac("sha256", auth.config.encryptionKey)
			.update("chopin-git-push-operation-v1")
			.digest();
		registerGitProxyRoutes(router, {
			secret: auth.config.gitProxy.secret,
			keys: () => mcpSources.tokens.publicKeys("git"),
			access,
			installations: new AppInstallationTokens({
				access,
				machineMay,
				workflowEdits,
				...(options.app ? { app: options.app } : {}),
				...(signer ? { signer } : {}),
				...(appTokens ? { ends: appTokens } : {}),
				now: mcpSources.now,
			}),
			refs: {
				store: auth.storage.documentRefs,
				lease: options.lease,
				now: storedNow,
				operationKey: gitOperationKey,
				sweep: sweepOptions =>
					sweepStaleStagingRefs(
						{
							refs: auth.storage.documentRefs,
							lease: options.lease,
							now: storedNow,
							deleteRemote: (staged, claim) => {
								if (!options.app || !signer) return Promise.resolve("retry");
								let app = options.app;
								return deleteGitHubStagingRef(
									{ signer, revoke: token => app.revoke(token) },
									staged,
									claim.confirmBeforeDelete,
								);
							},
						},
						sweepOptions,
					),
			},
		});
	}
	/**
	 * A model relay token for the AI launch whose own credential is `credential`, while that launch
	 * is live on `machine` under the token the machine asked with: it stands in for the credential in
	 * `x-chopin-launch`, and lasts no longer than the launch, nor an hour.
	 */
	async function aiLaunchToken(machine: StoredMachine, credential: string) {
		let credentials = options.ai?.();
		if (!credentials) fail("not-found");
		let held = await credentials.heldLaunch(credential, machine);
		if (!held || !await machineMay(machine.id, "ai-launch", held.documentId, held.userId)) {
			fail(
				"credential-invalid",
				"That AI launch credential isn't one Chopin gave this machine, or its launch ended.",
			);
		}
		// No new relay token on the word of a person GitHub refused, or whose refusal waits for
		// GitHub's answer, as for their other launch tokens; one minted before goes on to its deadline.
		// Asked again as the token goes out (`stillLive`).
		await vouchedByGitHub(held.userId, "a model relay token");
		let expiresAt = Math.min(held.expiresAt, mcpSources.now() + LAUNCH_TOKEN_MS);
		let token = mcpSources.tokens.mintAiLaunch({
			...held,
			expiresAt,
			machineToken: Buffer.from(machine.tokenHash).toString("base64url"),
		});
		return { minted: { token, expiresAt }, userId: held.userId };
	}
	/**
	 * The last check before what was minted on `userId`'s word for the machine `request` came from
	 * goes out: the machine and GitHub's refusal of `userId` in one read
	 * (`Machines.currentWithRefusal`), as both were at one moment, and nothing awaited after. The
	 * request's token must still be the machine's, and the person neither refused nor pending.
	 * `route` reads nothing more after this.
	 */
	async function handedOut(request: Request, userId: string, what: string) {
		let asked = askedAs.get(request);
		if (!asked) fail("machine-revoked");
		let now = await machineRefusal(() => auth.machines.currentWithRefusal(asked.id, userId));
		if (!sameToken(now.machine, asked.tokenHash)) fail("machine-revoked");
		if (now.refusedAt || now.pending) {
			await refusedFor(userId, now.refusedAt ? "refused" : "pending", what);
		}
		askedAs.delete(request);
	}
	/**
	 * Refuses what would be `what` for `userId` while GitHub's refusal of them is recorded or waits
	 * for GitHub's answer (`GitHubRefusalStore.pend`), as launch tokens are refused.
	 */
	async function vouchedByGitHub(userId: string, what: string) {
		let refusal = await auth.storage.githubRefusals.status(userId);
		if (!refusal.refusedAt && !refusal.pending) return;
		await refusedFor(userId, refusal.refusedAt ? "refused" : "pending", what);
	}
	/** Refuses `what` for `userId`, whose GitHub refusal is recorded or pending, naming them. */
	async function refusedFor(userId: string, admitted: "refused" | "pending", what: string) {
		let person = await auth.storage.users.get(userId);
		refuseUnadmitted(admitted, person?.login ?? "this launch's person", what);
	}
	/**
	 * Token exchange at `/oauth/token` (RFC 8693): a launch's token for one resource, for the
	 * credential the launch holds (the subject), asked by the machine it runs on with its own token
	 * (the actor). Its checks and its token are `/api/connector/mcp-token`'s for `/mcp`, and a model
	 * relay token's for `/api/v1/ai`. It goes out only while the machine still has that token.
	 */
	async function exchangeLaunchToken(asked: ExchangeAsked): Promise<ExchangeAnswer> {
		try {
			compatible(asked.request, auth.config.origin, recommended);
			microvmsOnly(asked.request, auth.config.origin, recommended);
			let machine = await machineOf(asked.request, asked.actorToken);
			if ("run" in asked.subject) {
				await resumeInvestigationCredential(asked.subject.run, machine.id);
			}
			if ("aiLaunch" in asked.subject) {
				let { minted, userId } = await aiLaunchToken(machine, asked.subject.aiLaunch);
				await auth.machines.seen(machine);
				return exchanged(await stillLive(asked.request, minted, userId));
			}
			let minted = await mintMcpToken(
				mcpSources,
				machine,
				asked.subject,
				asked.audience === "git" ? "git" : "mcp",
			);
			let gitIdentities: { identity?: GitHubIdentity; starter?: GitHubIdentity } = {};
			if (
				asked.audience === "git" && options.app && relayed && auth.config.githubTools
				&& auth.config.gitProxy && auth.config.gitProxyPush
				&& protocolOf(asked.request) >= GITHUB_TOOLS_PROTOCOL
			) {
				let app = options.app;
				let cachedBot = botIdentities.get(app);
				let cachedStarter = identities.get(minted.userId);
				if (cachedBot && cachedStarter) {
					gitIdentities = { identity: cachedBot, starter: cachedStarter };
				} else {
					let channel = await auth.storage.channels.get(minted.documentId);
					let starterUser = cachedStarter
						? undefined
						: await auth.storage.users.get(minted.userId);
					if (channel) {
						let lookup = withRepositoryReader(
							app,
							channel.repositoryOwner,
							channel.repositoryName,
							async readerToken => {
								let botId = cachedBot ?? await (async () => {
									let actor = await botAccount(app, readerToken, auth.config.appSlug);
									if (!actor) return undefined;
									let resolvedBot = toGitHubIdentity(actor);
									botIdentities.set(app, resolvedBot);
									return resolvedBot;
								})();
								let starterId = cachedStarter ?? await (async () => {
									if (!starterUser) return undefined;
									let account = await app.account(readerToken, starterUser.login);
									if (!account || account.nodeId !== starterUser.id) return undefined;
									let credited = toGitHubIdentity(account);
									identities.set(starterUser.id, credited);
									return credited;
								})();
								return {
									...(botId ? { identity: botId } : {}),
									...(starterId ? { starter: starterId } : {}),
								};
							},
						).catch(() => undefined);
						let timer: ReturnType<typeof setTimeout> | undefined;
						let resolved = await Promise.race([
							lookup,
							new Promise<undefined>(resolve => {
								timer = setTimeout(() => resolve(undefined), 3_000);
							}),
						]).finally(() => {
							if (timer) clearTimeout(timer);
						});
						if (resolved) gitIdentities = resolved;
					}
				}
			}
			await auth.machines.seen(machine);
			return exchanged(
				await stillLive(asked.request, minted, undefined, "planner" in asked.subject),
				gitIdentities,
			);
		} catch (error) {
			return { refused: exchangeRefusal(error) };
		}
	}
	/**
	 * An exchange's answer: its end on this process's clock, which `/oauth/token` answers `expires_in`
	 * by, as much later than now as the token has left on the clock it is timed by.
	 */
	function exchanged(
		live: { minted: { token: string }; left: number },
		extra: { identity?: GitHubIdentity; starter?: GitHubIdentity } = {},
	): ExchangeAnswer {
		return {
			token: live.minted.token,
			expiresAt: auth.clock().getTime() + live.left,
			...(extra.identity ? { identity: extra.identity } : {}),
			...(extra.starter ? { starter: extra.starter } : {}),
		};
	}
	/**
	 * A launch token as answered: only while the machine still has the token it asked with (and,
	 * for a model relay token, while `person`, whose word it rests on, still has Chopin's: see
	 * `handedOut`), and the token still has time left by the clock read after that, the last wait
	 * before it goes out; with that time left. The route's own check after this finds nothing more to
	 * ask.
	 */
	async function stillLive<T extends { expiresAt: number }>(
		request: Request,
		minted: T,
		person?: string,
		storageTimed = false,
	) {
		// A Planner's token is timed on storage's clock, as its credential is: read before the last
		// check, so that check stays the last wait, and carried past it by a monotonic clock started
		// before storage is asked, so the time it is judged at is never earlier than storage's.
		let read = performance.now();
		let stored = storageTimed ? { at: (await storedNow()).getTime(), read } : undefined;
		if (person) await handedOut(request, person, "a model relay token");
		else {
			await stillAsked(request);
			askedAs.delete(request);
		}
		let now = stored ? stored.at + (performance.now() - stored.read) : auth.clock().getTime();
		if (minted.expiresAt <= now) {
			fail(
				"credential-invalid",
				"The credential expired while its token was made; ask with a renewed one.",
			);
		}
		return { minted, left: minted.expiresAt - now };
	}
	if (auth.machines.durable) {
		// A git token where the git proxy is served, which checks it there (`gitAccess`).
		auth.oauth?.serveExchange(exchangeLaunchToken, [
			"mcp",
			...options.ai ? ["ai" as const] : [],
			...auth.config.gitProxy ? ["git" as const] : [],
		]);
	}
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
		let { run } = fit(z.object({ run: z.string().min(1).max(1024) }).strict(), await body(request));
		let live = await liveRun(mcpSources, machine, run, "ai-launch");
		await auth.machines.seen(machine);
		let expiresAt = auth.clock().getTime() + RUN_AI_LAUNCH_MS;
		let handed;
		try {
			handed = await handOut(credentials, {
				userId: live.userId,
				machineId: machine.id,
				machineTokenHash: machine.tokenHash,
				channelId: live.documentId,
				expiresAt: new Date(expiresAt),
				owner: runOwner(live.runId, live.attempt),
			});
		} catch (error) {
			// GitHub refused the run's person: nothing more of theirs is launched until they sign in.
			if (error instanceof AiCredentialError && error.status === 403) {
				fail("starter-cannot-push", error.message);
			}
			if (error instanceof AiCredentialError) fail("unavailable", error.message);
			if (error instanceof AiLaunchRefused && error.code === "no-ai-account") {
				fail("no-ai-account", error.unchecked ? AI_ACCOUNT_UNCHECKED_RUN : NO_AI_ACCOUNT_RUN);
			}
			if (error instanceof AiLaunchRefused) {
				fail("launch-ended", "This run's document or machine ended before it could start.");
			}
			throw error;
		}
		// Checked against its person's refusal as it was stored (`AiCredentials.launch`), and here
		// against the machine's token and that refusal again, last; a launch that can't go out ends.
		try {
			await handedOut(request, live.userId, "an AI launch");
		} catch (error) {
			endLaunch(credentials, handed.launchId);
			throw error;
		}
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
		let { launch } = fit(
			z.object({ launch: z.string().min(1).max(256) }).strict(),
			await body(request),
		);
		return json({ ended: await credentials.endHeld(launch, machine.id) });
	});
	let pullRequestApi = options.pullRequestApi ?? new GitHubPullRequestApi();
	/**
	 * The pull request tools of a launch's `/mcp` calls, acting through `githubAsApp` in its
	 * document's repository and crediting `person`: none unless GITHUB_TOOLS is on and the server
	 * has the App's key. A prototype run's only read. Before each GitHub write the launch is checked
	 * again, as at the call, so a launch that ended meanwhile writes nothing.
	 */
	async function launchGitHubTools(
		launch: McpLaunch,
		channel: ChannelRecord,
		person: { id: string; login: string } | undefined,
		live: () => Promise<boolean>,
	): Promise<GitHubTools | undefined> {
		let app = options.app;
		if (!auth.config.githubTools || !app || !signer) return undefined;
		// A run Chopin can't read now only reads: its writes wait until it can say which run it is.
		let run = launch.kind === "run"
			? await launchRun(launch.runId, launch.documentId).catch(() => undefined)
			: undefined;
		return githubAsApp(
			{
				app,
				api: pullRequestApi,
				refs: storedPullRequestRefs(auth.storage.documentRefs, options.lease, auth.clock),
				bot: `${auth.config.appSlug}[bot]`,
				signer,
				clock: () => auth.clock().getTime(),
				live,
			},
			{
				repository: {
					id: channel.repositoryId,
					owner: channel.repositoryOwner,
					name: channel.repositoryName,
				},
				documentId: channel.id,
				documentUrl: new URL(await documentUrl(channel, auth.storage.channels), auth.config.origin)
					.href,
				...(person ? { person: { id: person.id, login: person.login } } : {}),
				launch: launch.kind === "run"
					? {
						kind: "run",
						runId: launch.runId,
						readOnly: run?.kind !== "build" && run?.kind !== "investigation",
					}
					: { kind: "planner" },
				machineId: launch.machineId,
			},
		);
	}
	/**
	 * The `/mcp` caller an MCP token names, while its launch and its machine are live. `tools`
	 * false leaves out its pull request tools, as when the caller is only being checked again.
	 */
	async function mcpCaller(
		token: string,
		sessionLaunch?: string,
		tools = true,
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
		let turn = launch.kind === "planner" && !ownersOnly
			? await turnOf(launch, sessionLaunch)
			: undefined;
		let paying = launch.kind === "planner" && !ownersOnly ? turn?.userId : launch.userId;
		let user = await auth.storage.users.get(paying ?? launch.userId);
		// A launch reads its repository as its requester may, with the App's reader for them, and
		// rests on Chopin still vouching for them: no machine holds a GitHub authorization of its own.
		let requester = await auth.storage.users.get(launch.userId);
		if (!channel || !user || !requester) return undefined;
		if (await vouched(requester) !== "admitted") return undefined;
		// A Planner's call made as someone other than its owner, the person whose turn made it or
		// nobody, is logged: a tool call as it is dispatched, and every call once it ends, saying what
		// it called and how that ended, never its arguments.
		let madeAs = launch.kind !== "planner" || paying === launch.userId
			? undefined
			: paying
			? `@${user.login}(${user.id}) reason=their-turn`
			: "nobody reason=no-live-turn";
		let documentId = launch.documentId;
		let credited = paying ? user.id : undefined;
		let github = tools
			? await launchGitHubTools(launch, channel, paying ? user : undefined, async () => {
				// Checked again as at the call: the document still in use in the same repository, then
				// the launch, the turn whose person is credited and Chopin vouching for its requester,
				// read between two reads of the machine's token, which must be the launch's both times.
				// Then, with nothing awaited until the write goes out, neither the launch's token nor
				// the credited turn's launch may have run out, and no end this process heard meanwhile,
				// of the run, of the credited turn's launch, or of the requester or the credited person,
				// may have come.
				let ai = options.ai?.();
				let marks = {
					runs: endedRuns.mark(),
					launches: ai?.endedLaunches.mark(),
					requester: endings.get(launch.userId) ?? 0,
					credited: credited === undefined ? 0 : endings.get(credited) ?? 0,
				};
				let tokenHeld = async () => {
					try {
						return sameToken(await auth.machines.current(launch.machineId), minted);
					} catch (error) {
						if (error instanceof MachineError) return false;
						throw error;
					}
				};
				if (!await tokenHeld()) return false;
				let still = await auth.storage.channels.get(channel.id);
				if (!still || still.archivedAt || still.repositoryId !== channel.repositoryId) {
					return false;
				}
				let again = await mcpCaller(token, sessionLaunch, false);
				if (!again || (again.launch?.unpaid ? undefined : again.user.id) !== credited) {
					return false;
				}
				if (!await tokenHeld()) return false;
				// Nor once the launch's token, or the credited turn's launch, ran out meanwhile, by the
				// clock read now.
				let now = auth.clock().getTime();
				return launch.expiresAt > now && (!turn || turn.expiresAt > now)
					&& !(launch.kind === "run" && endedRuns.endedSince(launch.runId, marks.runs))
					&& !(turn && marks.launches !== undefined
						&& ai!.endedLaunches.endedSince(turn.launchId, marks.launches))
					&& (endings.get(launch.userId) ?? 0) === marks.requester
					&& (credited === undefined || (endings.get(credited) ?? 0) === marks.credited);
			})
			: undefined;
		return {
			oauthToken: "",
			user: { id: user.id, login: user.login, avatarUrl: user.avatarUrl },
			launch: {
				...(paying ? {} : { unpaid: true as const }),
				...(madeAs
					? {
						called: (call: CallReport) =>
							console.info(
								`chopin: Planner MCP call document=${launch.documentId} machine=${launch.machineId} `
									+ `as=${madeAs} method=${call.method}${call.tool ? ` tool=${call.tool}` : ""} `
									+ `outcome=${call.outcome}${call.code ? ` code=${call.code}` : ""}`,
							),
					}
					: {}),
				...(github ? { github } : {}),
				repository: async (owner, name) =>
					options.app && await launchRepository(options.app, owner, name, {
						login: requester.login,
						nodeId: requester.id,
					}),
				hasCommit: async (owner, name, sha) => {
					let github = auth.github;
					let app = options.app;
					if (!github.hasCommit || !app) return false;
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
	): Promise<{ userId: string; launchId: string; expiresAt: number } | undefined> {
		let held = sessionLaunch ? await options.ai?.()?.sessionLaunch(sessionLaunch) : undefined;
		return held && held.machineId === launch.machineId && held.channelId === launch.documentId
			? { userId: held.userId, launchId: held.launchId, expiresAt: held.expiresAt }
			: undefined;
	}

	/**
	 * Who a document's Planner on a machine runs for now: as the Planner credentials Chopin gave the
	 * machine for it say (a connector renews them while the Planner runs), else as its placement
	 * says. Nobody when neither names anyone, as once Chopin withdrew it: a renewal racing that gets
	 * no token. Credentials naming two people are a move between them, asked about again in a moment.
	 * Credentials handed out before their requester was signed out everywhere count for nothing
	 * (`PlannerCredentialStore`), and nor does a placement for a person who ever was: their Planner
	 * runs again only on credentials handed out since.
	 */
	async function plannerHolder(
		machineId: string,
		documentId: string,
		repository: string,
	): Promise<PlannerHolder> {
		let channel = await auth.storage.channels.get(documentId);
		if (!channel) return { kind: "none" };
		if (
			`${channel.repositoryOwner}/${channel.repositoryName}`.toLowerCase()
				!== repository.toLowerCase()
		) {
			fail("run-unknown", `This document's Planner doesn't work in ${repository}.`);
		}
		let live = await auth.storage.plannerCredentials.forDocument(
			machineId,
			documentId,
			storedAt(),
		);
		if (new Set(live.map(value => value.requester)).size > 1) {
			fail("unavailable", "This document's Planner is moving between people on this machine.");
		}
		let requester = live.length ? live[0]!.requester : plannerRequester(machineId, channel);
		if (requester === undefined) return { kind: "none" };
		if (!live.length && await auth.storage.sessions.signedOutEverywhereAt(requester)) {
			return { kind: "none" };
		}
		return { kind: "guest", requester };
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
	 * `stillAdmitted`, for minting a token on a person's word: not while GitHub's answer about their
	 * authorization is pending (`GitHubRefusalStore.pend`). What was minted before goes on working
	 * until it is renewed.
	 */
	async function admittedToMint(user: { id: string; login: string }): Promise<Admitted> {
		let admitted = await stillAdmitted(user);
		if (admitted !== "admitted") return admitted;
		// One read for both: a pending refusal becomes a recorded one in one write.
		let status = await auth.storage.githubRefusals.status(user.id);
		if (status.refusedAt) {
			userEnded(user.id);
			return "refused";
		}
		return status.pending ? "pending" : "admitted";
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
	/** Who only the App said is admitted, by user ID, and when it was asked: each MCP call asks. */
	let admittedByApp = new Map<string, TwoClockMoment>();
	/** How often each person was ended, so an answer asked for before an end isn't kept after it. */
	let endings = new Map<string, number>();
	/**
	 * `stillAdmitted`, relying for `VOUCHED_MS` on a yes only the App gave; a sign-in's yes is
	 * relied on for the sign-in's own 30 seconds, never for both, and any other answer is asked again.
	 */
	async function vouched(user: { id: string; login: string }): Promise<Admitted> {
		if ((admittedByApp.get(user.id)?.left(VOUCHED_MS) ?? 0) > 0) return "admitted";
		admittedByApp.delete(user.id);
		let asked = moment();
		let ended = endings.get(user.id) ?? 0;
		let { admitted, byApp } = await standing(user);
		if (byApp && (endings.get(user.id) ?? 0) === ended) {
			admittedByApp.set(user.id, asked);
		}
		return admitted;
	}
	/**
	 * A person Chopin no longer vouches for, as GitHub refused their authorization or they are no
	 * longer admitted: the App tokens minted on their word are revoked at once, those minted by
	 * `before` where it is given, and their launches' next MCP call or token asks again.
	 */
	function userEnded(userId: string, before?: Date) {
		endings.set(userId, (endings.get(userId) ?? 0) + 1);
		admittedByApp.delete(userId);
		appTokens?.userEnded(userId, before);
	}
	/**
	 * A GitHub token for a paired machine's Planner or run: one of the App's installation tokens for
	 * the one repository, acting as the App's bot and naming who it is for (see
	 * `launchGitHubToken`); `check` only says whether it would. An ask that doesn't say what it is
	 * for, as an older connector's, is `invalid-request`: no machine gets anyone's own token. Under
	 * AUTH_MODE=local machines hold no GitHub token, so there is none to give.
	 */
	route("POST", "/api/connector/github-token", async request => {
		if (!auth.machines.durable) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		let id = z.string().min(1).max(2048);
		let asked = fit(
			z.object({
				repository: z.string().min(3).max(256),
				purpose: z.enum(["run", "planner", "check"]),
				run: id.optional(),
				document: id.optional(),
				// Services the launch declared: `relay-git` (its relay pushes for it, so its own token
				// writes no code) and `github-tools` (uses `/mcp` pull request tools instead of a GitHub
				// App token, refused at protocol 9 and later).
				uses: z.array(z.enum(["relay-git", "github-tools"])).max(2).refine(
					list => new Set(list).size === list.length,
				).optional(),
			}).strict(),
			await body(request),
		);
		if (asked.uses?.includes("github-tools") && protocolOf(request) >= GITHUB_TOOLS_PROTOCOL) {
			fail(
				"github-token-forbidden",
				"This launch declared github-tools, so Chopin gives it no GitHub App token. Use Chopin's "
					+ "/mcp pull request tools instead.",
			);
		}
		let purpose = asked.purpose;
		// Contact is recorded first, so the token's checks are the last thing done before it goes out.
		await auth.machines.seen(machine);
		let issued = await machineRefusal(() =>
			launchGitHubToken(
				{
					machines: auth.machines,
					...(options.app ? { app: options.app } : {}),
					...(signer ? { signer } : {}),
					repository: async documentId => {
						let channel = await auth.storage.channels.get(documentId);
						return channel && {
							id: channel.repositoryId,
							owner: channel.repositoryOwner,
							name: channel.repositoryName,
						};
					},
					slug: auth.config.appSlug,
					run: launchRun,
					user: id => auth.storage.users.get(id),
					remember: (userId, identity) => identities.set(userId, identity),
					...(appTokens ? { issued: appTokens } : {}),
					planner: plannerHolder,
					admitted: admittedToMint,
					endedRuns,
					people: {
						mark: userId => endings.get(userId) ?? 0,
						endedSince: (userId, mark) => (endings.get(userId) ?? 0) !== mark,
					},
					now: () => auth.clock().getTime(),
					stamp: async () => (await auth.sessions.stamp()).getTime(),
					lastRead: async (machineId, userId, since) => {
						// One read: the machine's token, and a refusal with the sign-in that lifts it, can't
						// change between two.
						let { machine, refusedAt, lastRefusedAt, pending } = await auth.machines
							.currentWithRefusal(machineId, userId);
						return {
							machine,
							refused: !!refusedAt || (!!lastRefusedAt && lastRefusedAt.getTime() >= since),
							pending: !!pending,
						};
					},
					machineMay,
					workflowEdits: repository =>
						!!auth.config.workflowRepositories?.has(repository.toLowerCase()),
				},
				machine,
				{
					repository: asked.repository,
					purpose,
					...(asked.run ? { run: asked.run } : {}),
					...(asked.document ? { document: asked.document } : {}),
					...(asked.uses?.length ? { uses: asked.uses } : {}),
				},
			)
		);
		// A token goes out on the run's or Planner's placement, read between two reads of this
		// machine's token (`launchGitHubToken`), which revokes the token on any refusal: `route` reads
		// nothing more before it goes out.
		if ("token" in issued) askedAs.delete(request);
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
			? await revokePoolMachine(machine.id, token).catch((error: unknown) => {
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
	 * before it exits: Chopin keeps it while the machine is away, and its next connection that runs
	 * them clears it.
	 */
	route("POST", "/api/connector/capability", async request => {
		compatible(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		let text = z.string().min(1).max(SANDBOX_TEXT_LIMIT);
		let said = fit(z.object({ reason: text, fix: text.optional() }).strict(), await body(request));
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
	/**
	 * The database server a pool machine's launches log in to, with no login of its own: each launch
	 * asks for its own (`/api/connector/repository-store`). A person's own machine keeps no database
	 * here any more.
	 */
	route("POST", "/api/connector/machine-store", async request => {
		let stores = options.machineStores;
		if (!stores) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		fit(z.object({}).strict(), await body(request));
		if (machine.owner.kind !== "pool") {
			fail("not-found", "Chopin keeps no database of this machine.");
		}
		microvmsOnly(request, auth.config.origin, recommended);
		if (!privateOrigin) {
			return json({
				error: "machine-store-unavailable",
				message: "Chopin is served over plain HTTP, so it sends no database password",
			}, 503);
		}
		return json(stores.serverOnly());
	});
	/**
	 * A machine's Planner of a document Chopin no longer asks it to run: its credentials stop
	 * working, the GitHub App tokens it was given there are revoked, and its login to the
	 * repository's database ends.
	 */
	async function withdrawPlanner(machineId: string, documentId: string): Promise<void> {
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
		machine: StoredMachine,
		asked: { planner: string } | { run: string },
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
			let userId = issued.requester;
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
		let live = await liveRun(mcpSources, machine, asked.run, "repository-login");
		let channel = await auth.storage.channels.get(live.documentId);
		if (!channel) fail("run-unknown", "Chopin has no such run on this machine now.");
		return {
			machineId: machine.id,
			repositoryId: channel.repositoryId,
			slot: {
				kind: "run",
				documentId: live.documentId,
				runId: live.runId,
				...(live.attempt === undefined ? {} : { attempt: live.attempt }),
			},
			// The same check again, as the login of another machine would end and as this one's is handed
			// out: the run may have moved, or started again, since this ask was let in. The request's token
			// must be the machine's both before and after the run is read, so it was all through that read,
			// where the run is found on the machine; a token, once replaced, never comes back. A run that
			// ended here meanwhile, as the last token read was under way, is refused too, nothing awaited
			// after.
			current: async () => {
				let mark = endedRuns.mark();
				let tokenHeld = async () => {
					if (
						!sameToken(
							await machineRefusal(() => auth.machines.current(machine.id)),
							machine.tokenHash,
						)
					) fail("machine-revoked");
				};
				await tokenHeld();
				let here: boolean;
				try {
					let now = await liveRun(mcpSources, machine, asked.run, "repository-login", live.userId);
					here = now.runId === live.runId && now.documentId === live.documentId
						&& now.attempt === live.attempt;
				} catch (error) {
					if (error instanceof ExperimentError) return false;
					throw error;
				}
				if (here) await tokenHeld();
				return here && !endedRuns.endedSince(live.runId, mark);
			},
		};
	}
	/**
	 * A launch's login to its repository's database, where its Atomic keeps its sessions, so a launch
	 * of the same repository on any machine can resume them (see `machine-store/repositories.ts`).
	 * It is asked for with the launch's own credential: a Planner credential or a run credential.
	 * Asking again with any credential of the same launch gets the same login, valid for longer.
	 */
	route("POST", "/api/connector/repository-store", async request => {
		let stores = options.repositoryStores;
		if (!stores || !auth.machines.durable) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		let credential = z.string().min(1).max(1024);
		let asked = fit(
			z.union([
				z.object({ planner: credential }).strict(),
				z.object({ run: credential }).strict(),
			]),
			await body(request),
		);
		if (!privateOrigin) {
			return json({
				error: "machine-store-unavailable",
				message: "Chopin is served over plain HTTP, so it sends no database password",
			}, 503);
		}
		let launch = await repositoryLaunch(machine, asked);
		await auth.machines.seen(machine);
		return machineStoreAnswer(async () => {
			let opened = await stores.open(launch);
			if (launch.slot.kind === "run") {
				// Its last check read the run between two reads of the machine's token (`current`): nothing
				// more is read before it is handed out, here or as `route` answers.
				askedAs.delete(request);
				return json(opened);
			}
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
		let { login } = fit(
			z.object({ login: z.string().regex(REPOSITORY_LOGIN) }).strict(),
			await body(request),
		);
		return machineStoreAnswer(async () => json({ ended: await stores.end(machine.id, login) }));
	});
	/**
	 * With snapshot encryption on, the refusal of a request whose connector doesn't say it keeps keys
	 * in memory alone at that moment (`CONNECTOR_SNAPSHOT_KEYS_HEADER`): no key is opened for it. None
	 * where it says so, or encryption is off.
	 */
	function keysUnfit(request: Request) {
		if (!options.snapshotKeys || request.headers.get(CONNECTOR_SNAPSHOT_KEYS_HEADER) === "memory") {
			return undefined;
		}
		return json({
			error: "snapshot-keys-unfit",
			message:
				"This pool machine doesn't keep Chopin's encryption keys in memory alone: its swap is on, it has no private folder in memory to hand them over in, or its snapshot engine can't read them from files. Chopin hands it no key.",
		}, 409);
	}
	/**
	 * A pool Planner's credential to its document's saved files (`SNAPSHOT_STORE_URL`): a SAS that
	 * reads, creates and writes only under `<repository>/<document>/`, never lists or deletes, and
	 * lasts no longer than the Planner credential it is asked with. Its Atomic keeps its
	 * snapshots there, under the chain its reset names, so a wake on another VM restores them. A
	 * reset starts a new chain. Only a Planner credential gets one, as builds and investigations
	 * keep no files between turns, and only on a pool machine, as `machineMay` holds. Azure refusing Chopin its
	 * key is `snapshot-store-unavailable`, and the Planner runs without saving there.
	 */
	route("POST", "/api/connector/snapshot-store", async request => {
		let snapshots = options.snapshotStore;
		let images = auth.config.snapshotImages;
		if (!snapshots) fail("not-found", SNAPSHOTS_OFF);
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		if (
			!sameToken(await machineRefusal(() => auth.machines.current(machine.id)), machine.tokenHash)
		) fail("machine-revoked");
		if (!images) fail("not-found", SNAPSHOT_IMAGES_OFF);
		// `runner`: how the waking runner's virtual machine is built, from a connector that can resume
		// memory. Without it the wake boots the saved disk, and the answer says nothing of memory.
		// `memoryRefused`: the memory image an earlier wake of this lease consumed couldn't be restored (the helper
		// refused it, or its restore failed or didn't answer in time). This wake then resumes no memory: its
		// record is the generation's disk-only one, which the connector cold-boots, and it must be of that
		// generation.
		let { planner, runner, memoryRefused } = fit(
			z.object({
				planner: z.string().min(1).max(1024),
				runner: restoreCompatibility.optional(),
				memoryRefused: z.strictObject({
					generation: z.number().int().positive(),
					code: z.enum(MEMORY_REFUSALS),
				}).optional(),
			}).strict(),
			await body(request),
		);
		let held = () => snapshotPlanner(machine, planner);
		let { issued, channel } = await held();
		// Its Planner checked first: the Planner waits for a machine that can take its keys, as for one
		// whose engine can't fork. No key has opened.
		let unfit = keysUnfit(request);
		if (unfit) {
			snapshotStartWaiters.add(machine.id);
			return unfit;
		}
		let os = poolLabels(machine.capabilities);
		if (os.ok && os.labels.os !== "linux") {
			return json({
				error: "snapshot-unsupported-os",
				message: "Snapshot images are available on Linux pool machines only.",
			}, 404);
		}
		if (!await settleSnapshotLoss(channel.id)) return snapshotPending();
		let alias = await checkSnapshotAlias(snapshots, channel, machine, planner);
		if (alias === "changed" || alias === "unreachable") return snapshotPending();
		if (alias === "skipped") return snapshotAliasUnavailable();
		await auth.machines.seen(machine);
		let selected = await auth.storage.machines.editSnapshots(
			options.lease(),
			channel.id,
			machine.id,
			({ chain, state, machine, signerRevoked }) => ({
				result: {
					chain,
					baseId: state?.chain === chain ? state.baseId : undefined,
					mode: machine?.snapshotMode?.chain === chain ? machine.snapshotMode.kind : undefined,
					// The document whose saved point a fork starts from, until this chain saves its own.
					fork: state?.chain === chain && !state.head ? state.fork?.document : undefined,
					// Whether this chain's files are sealed, and whether a fork's first generation was copied.
					sealed: state?.chain === chain && !!state.sealed,
					copied: state?.chain === chain && !!state.forkedFrom,
					// Whether an operator revoked the signer of a saved point it hasn't saved its own over yet.
					revoked: signerRevoked,
				},
			}),
		);
		if (!selected) fail("run-unknown", "The Planner's document went away.");
		if (selected.mode === "legacy") return snapshotLaunchLegacy();
		let sealedNow = !!options.snapshotKeys;
		if (selected.fork !== undefined && selected.sealed !== sealedNow) {
			snapshotStartWaiters.add(machine.id);
			return snapshotStartBlocked(
				channel.id,
				selected.chain,
				"snapshot-encryption-changed",
				sealedNow
					? "This document started from a saved point before snapshot encryption was turned on, so its Planner can't start from it. Reset the Planner to start again from the repository's base."
					: "This document started from a saved point while snapshot encryption was on, which is off now, so its Planner can't start from it. Turn snapshot encryption back on, or reset the Planner to start again from the repository's base.",
			);
		}
		// A sealed fork whose saved point's signer an operator revoked is copied by no copier: said, never
		// waited on.
		if (sealedNow && selected.fork !== undefined && selected.revoked) {
			snapshotStartWaiters.add(machine.id);
			return snapshotStartBlocked(
				channel.id,
				selected.chain,
				"snapshot-signer-revoked",
				"An operator revoked the machine that signed the saved point this document started from, so Chopin won't copy it. Reset the Planner to start again from the repository's base.",
			);
		}
		// A sealed fork's first generation is a copier's: nothing is handed out until the copy is
		// recorded and every copier that held the source's key is gone.
		if (
			sealedNow && (selected.fork !== undefined
				|| (selected.copied
					&& (await auth.storage.machines.forkCopies(channel.id)).some(copy => !copy.erased)))
		) {
			let copying = json({
				error: "snapshot-settlement-pending",
				message: "Chopin is copying the saved point this document started from. Ask again shortly.",
			}, 503);
			copying.headers.set("retry-after", "30");
			return copying;
		}
		if (selected.fork !== undefined) {
			let refused = await forkWakeRefusal(machine, channel, selected.fork);
			if (refused) {
				snapshotStartWaiters.add(machine.id);
				return refused === "unsupported"
					? json({
						error: "snapshot-fork-unsupported",
						message:
							"This pool machine's snapshot engine can't start a Planner from another document's saved point. The Planner waits for one that can.",
					}, 409)
					: snapshotStartBlocked(channel.id, selected.chain, "snapshot-fork-unavailable", refused);
			}
		}
		let pinned = selected.baseId;
		let image = poolImage(machine.capabilities);
		// A machine that names no one pool image builds and gets no base: its Planner starts without
		// snapshot images, from a plain clone, instead of waiting for a base that never comes. Its
		// operator is told how to fix its labels, once, in the server log.
		if (!pinned && image === undefined) {
			saysImage(machine, machine.capabilities);
			return snapshotLaunchLegacy(
				"This pool machine reports no single `image:` label, so Chopin has no base for it. The "
					+ "Planner starts without snapshot images, from a plain clone. Label its pool image with "
					+ "`chopin init --capability image:VERSION`.",
			);
		}
		// A chain not pinned yet starts from the repository's current base, and asking for it also
		// asks for a build where none is current or it is a day old (`requestBase`).
		let asked = !pinned && os.ok && image ? await requestBase(machine.id, channel.id) : undefined;
		let base = pinned ? await auth.storage.machines.base(pinned) : asked?.base;
		if (!base || base.repositoryId !== channel.repositoryId || !os.ok || base.os !== os.labels.os) {
			if (pinned) {
				snapshotStartWaiters.add(machine.id);
				return snapshotStartBlocked(
					channel.id,
					selected.chain,
					"snapshot-base-missing",
					"Chopin can't find this Planner's saved starting image. Reset the Planner to start again from the repository's base.",
				);
			}
			// Said to be on its way only where a build of it waits or runs now: none is asked for
			// within an hour of one that left no base.
			let building = asked?.building === true;
			let unavailable = json({
				error: "snapshot-base-unavailable",
				message: building
					? "Chopin has no base of this repository for this machine's pool image yet. A build "
						+ "of one is queued or running; ask again shortly."
					: "Chopin has no base of this repository for this machine's pool image, and no build "
						+ "of one is queued or running now.",
			}, 503);
			unavailable.headers.set("retry-after", building ? "30" : "300");
			return unavailable;
		}
		// A Windows base recorded without the guest base its disk came from starts no guest: nothing is
		// granted or signed for it, and it is built again, never patched (`wakeGuestBase`).
		try {
			wakeGuestBase(base);
		} catch (error) {
			if (!(error instanceof GuestBaseMissing)) throw error;
			return json({ error: "guest-base-missing", message: error.message }, 409);
		}
		// The commit the base was built from, which the connector compares with the branch's head.
		let built = (await auth.storage.machines.builderLease(base.builderLease))?.commit;
		let correlation = snapshotCorrelation(machine.id, channel.id);
		let grants = await Promise.all([
			snapshots.grant([channel.repositoryId, channel.id], issued.expiresAt.getTime(), correlation),
			snapshots.grant(
				[channel.repositoryId, "_bases", base.id],
				issued.expiresAt.getTime(),
				correlation,
				"r",
			),
			// A fork reads the saved point it starts from in its source document's files, and can't write
			// there.
			...(selected.fork === undefined ? [] : [
				snapshots.grant(
					[channel.repositoryId, selected.fork],
					issued.expiresAt.getTime(),
					correlation,
					"r",
				),
			]),
		]).catch((error: unknown) => {
			if (!(error instanceof SnapshotStoreError)) throw error;
			console.error(`chopin: could not hand out a snapshot store credential: ${error.message}`);
			return undefined;
		});
		if (!grants) return snapshotStoreUnavailable();
		// The document's disk key, and its repository's base key, which the base it starts from is sealed
		// under, open here for this wake's answer alone, and are never kept: before the checks below, so
		// that what storage withdrew while Key Vault answered is refused like what it withdrew while Azure
		// did.
		let disk: SnapshotDataKey | undefined;
		let baseKey: SnapshotBaseKey | undefined;
		if (options.snapshotKeys) {
			try {
				disk = await options.snapshotKeys.key(options.lease(), channel.id, "disk");
				baseKey = await options.snapshotKeys.baseKey(options.lease(), channel.repositoryId);
			} catch (error) {
				console.error(
					`chopin: could not open the snapshot key of document ${channel.id}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
				let unavailable = json({
					error: "snapshot-keys-unavailable",
					message:
						"Chopin can't open this document's snapshot key just now. Its server's log says why.",
				}, 503);
				unavailable.headers.set("retry-after", "30");
				return unavailable;
			}
		}
		// Withdrawn, archived, moved or no longer this runner's while Azure or Key Vault answered:
		// nothing is handed out. In one read: the machine's token, the Planner's credential, and its
		// document's archive and reset.
		let now = await held();
		if (now.channel.id !== channel.id) {
			fail("credential-invalid", "That Planner credential isn't one Chopin gave this machine.");
		}
		// In one read: the machine's token, the Planner's credential, and its document's archive and reset, with
		// which of `signers` no longer stand. Read before the wake's write, and again after its last key operation.
		let standingHolds = async (signers?: readonly string[]) => {
			let standing = await auth.storage.plannerCredentials.standing(
				credentialDigest(planner),
				machine.tokenHash,
				storedAt(),
				signers,
			);
			if (standing && !standing.machineHolds) fail("machine-revoked");
			if (
				!standing || standing.credential.machineId !== machine.id
				|| standing.credential.channelId !== channel.id
				|| !sameToken(machine, standing.credential.machineTokenHash)
			) {
				fail("credential-invalid", "That Planner credential isn't one Chopin gave this machine.");
			}
			if (!standing.document || standing.document.archivedAt) {
				fail("credential-invalid", "That Planner's document is archived or gone.");
			}
			// Reset meanwhile: the chain read before belongs to the files the reset let go.
			if (`planner-${standing.document.plannerResetAt?.getTime() ?? 0}` !== selected.chain) {
				fail("credential-invalid", "This document's Planner was reset; ask again.");
			}
			return standing.revokedSigners ?? [];
		};
		await standingHolds();
		// When the Planner's credential ends, as storage's clock read it with the wake's locks held, on
		// this process's monotonic clock (`SnapshotView.credentialEnds`): what the last check before the
		// answer reads.
		let credentialEnds: number | undefined;
		// Whether this deployment seals Planners' saved files under their documents' data keys now.
		let sealing = !!options.snapshotKeys;
		let wake = await auth.storage.machines.editSnapshots(
			options.lease(),
			channel.id,
			machine.id,
			(view): SnapshotChange<SnapshotWake | { kind: "sealing-changed" }> => {
				credentialEnds = view.credentialEnds;
				if (view.chain !== selected.chain) return { result: { kind: "reset" as const } };
				if (!view.machine || !sameToken(view.machine, machine.tokenHash)) {
					return { result: { kind: "changed" as const } };
				}
				// Saved files sealed while encryption was off, or plain while it is on, are ones the engine
				// can't restore now: never handed to it, which would refuse them at every wake.
				let kept = view.state?.chain === view.chain ? view.state : undefined;
				let saved = !!(kept?.head || kept?.loss);
				if (saved && !!kept?.sealed !== sealing) {
					return { result: { kind: "sealing-changed" as const } };
				}
				// A runner that said how it is built asks to resume memory: an image resumes only where this
				// write consumes it.
				let change = prepareSnapshotWake(
					view,
					channel.id,
					base,
					runner && {
						runner,
						authority: now.issued.requester === undefined ? undefined : {
							requester: now.issued.requester,
							repositoryId: channel.repositoryId,
							credentialSet: PLANNER_CREDENTIAL_SET,
						},
					},
				);
				// A refused restore reported for another generation than this wake restores: nothing is written or
				// consumed, so the image stays for a wake that asks for it.
				if (
					memoryRefused && change.result.kind === "ready"
					&& change.result.generation !== memoryRefused.generation
				) return { result: { kind: "stale" as const } };
				// A chain with no saved files yet takes encryption as it is now.
				let state = change.state
					?? (kept && !saved && !!kept.sealed !== sealing ? kept : undefined);
				if (!state || state.head) return change;
				let { sealed: _, ...plain } = state;
				return { ...change, state: sealing ? { ...plain, sealed: true as const } : plain };
			},
			// Withdrawn between that check and this write: no wake is recorded or handed out. The write
			// checks the credential under the machine's token as storage holds it, so `route`'s own check
			// of the token finds nothing more to ask. A new chain is pinned to the base only while it is
			// its repository's current base and its bases aren't being collected.
			{
				baseSignerId: base.machineId,
				credential: now.issued,
				pinBase: { id: base.id, os: base.os, image: base.image },
			},
		);
		askedAs.delete(request);
		if (wake?.kind === "sealing-changed") {
			snapshotStartWaiters.add(machine.id);
			return snapshotStartBlocked(
				channel.id,
				selected.chain,
				"snapshot-encryption-changed",
				sealing
					? "This Planner's files were saved before snapshot encryption was turned on, so Chopin can't restore them. Reset the Planner to start again from the repository's base."
					: "This Planner's files were saved with snapshot encryption on, which is off now, so Chopin can't restore them. Turn snapshot encryption back on, or reset the Planner to start again from the repository's base.",
			);
		}
		if (wake?.kind === "pending") return snapshotPending();
		if (wake?.kind === "legacy") return snapshotLaunchLegacy();
		if (wake?.kind === "reset") {
			fail("credential-invalid", "This document's Planner was reset; ask again.");
		}
		if (wake?.kind === "stale") {
			fail(
				"snapshot-generation-stale",
				"The generation whose memory wasn't restored isn't the one this wake restores; wake again without memoryRefused.",
			);
		}
		let signerRevoked = () => {
			snapshotStartWaiters.add(machine.id);
			return snapshotStartBlocked(
				channel.id,
				selected.chain,
				"snapshot-signer-revoked",
				"An operator revoked the machine that signed this Planner's saved files, so Chopin won't restore them. Reset the Planner to start again from the repository's base.",
			);
		};
		if (wake?.kind === "revoked") return signerRevoked();
		// The waking runner's own signature, revoked as its machine is: its files are good, so nothing is said of them.
		if (wake?.kind === "runner-revoked") fail("machine-revoked");
		if (wake?.kind !== "ready" || wake.fork?.document !== selected.fork) {
			fail("run-unknown", "The files or machine changed while Chopin prepared the wake.");
		}
		// A runner that can save memory gets its lease's own memory key version, for its one sleep checkpoint.
		let writeKey: MemoryWriteKey | undefined;
		if (runner && options.snapshotKeys) {
			writeKey = await options.snapshotKeys.memoryWriteKey(options.lease(), channel.id, machine.id)
				.catch((error: unknown) => {
					console.error(
						`chopin: could not issue a memory key of document ${channel.id}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
					return undefined;
				});
		}
		// After a refused restore the wake is of the same generation (checked in its write), and resumes nothing: an
		// image this wake's own write consumed stays consumed, and its key goes nowhere.
		if (memoryRefused) {
			console.info(
				`chopin: the memory image of document ${channel.id} generation ${wake.generation} wasn't restored on machine ${machine.id} (${memoryRefused.code}); its disk boots`,
			);
			if (wake.memory?.resume === "memory") {
				wake = { ...wake, memory: { resume: "disk", reason: { code: "consumed" } } };
			}
		}
		// The memory image this wake consumed, with its key, opened here and handed out with the answer alone. An
		// image consumed whose key can't be handed out, or that a later check refuses, stays consumed: the next wake
		// boots the disk, never the image again.
		let memory = await memoryKey(channel.id, wake.memory);
		// After the last key operation, the recipient's standing, the signers of what the wake restores and its own,
		// read again in one step: nothing is awaited between it and the answer. A signer of the files an operator
		// revoked since the wake's write refuses the whole wake, as one revoked before it does; the runner's own
		// signature, revoked as its machine is, refuses it as that machine's. An image it consumed stays consumed.
		let revoked = await standingHolds([...wake.signers, machine.id]);
		if (revoked.some(signer => wake.signers.includes(signer))) return signerRevoked();
		if (revoked.includes(machine.id)) fail("machine-revoked");
		// A runner this server found gone or let go of meanwhile gives nothing more: its state here is
		// read again, with no wait, as `machineMay` reads it.
		if (
			machine.owner.kind === "pool"
			&& !holds(runnerOf(machine.id), runnerKey(channel.id, now.issued.requester!))
		) fail("run-unknown", "Chopin no longer runs this document's Planner on this machine.");
		let time = auth.clock().getTime();
		let [grant, baseGrant, sourceGrant] = grants;
		// Nothing is awaited from here to the answer, so the Planner's credential, as storage's clock
		// judged it, and the store's credentials this process minted for it, are live as the records
		// are signed and sent.
		let ends = Math.min(...grants.map(minted => Date.parse(minted.credential.expiresAt)));
		if (
			credentialEnds === undefined || !(credentialEnds > performance.now())
			|| !(ends > Math.max(time, Date.now()))
		) {
			fail("credential-invalid", "That Planner credential has expired; ask with a new one.");
		}
		snapshotStartWaiters.delete(machine.id);
		let baseWake = `${machine.id}:${wake.chain}:${wake.generation}`;
		if (wake.generation === 0 && built !== undefined && !baseWakesTold.has(baseWake)) {
			baseWakes.set(machine.id, { document: channel.id, baseCommit: built, wake: baseWake });
		} else baseWakes.delete(machine.id);
		return json({
			...grant,
			chain: wake.chain,
			...(wake.turn === undefined ? {} : { turn: wake.turn }),
			// The saved point the record names is restored and published as the generation after `head`.
			...(wake.rollback ? { rollback: wake.rollback } : {}),
			// The saved point the record names, at this chain's generation 0, is read from another
			// document's files: its disk only, which this chain's first save keeps as its generation 1.
			...(wake.fork && sourceGrant
				? {
					fork: {
						...sourceGrant,
						chain: wake.fork.chain,
						generation: wake.fork.generation,
					},
				}
				: {}),
			// The key the engine encrypts the document's saved files under, its repository's base key, which
			// the base is sealed under, and their versions.
			...(disk && baseKey
				? {
					encryption: {
						disk: { version: disk.version, key: Buffer.from(disk.key).toString("base64url") },
						base: {
							version: baseKey.version,
							key: Buffer.from(baseKey.key).toString("base64url"),
						},
					},
				}
				: {}),
			// Memory, only to a runner that said how it is built: the image's key only where this wake
			// consumed it, and otherwise why the saved disk boots instead.
			...(memory === undefined
				? {}
				: {
					memory: {
						...(memory.resume === "memory"
							? {
								resume: "memory",
								key: {
									version: memory.key.version,
									key: Buffer.from(memory.key.key).toString("base64url"),
								},
								// Where the image is: `memory/<snapshotId>/` in the document's snapshot storage.
								snapshotId: memory.snapshotId,
							}
							: { resume: "disk", reason: memory.reason }),
						// Without it the runner saves its disk only.
						...(writeKey
							? {
								writeKey: {
									version: writeKey.version,
									key: Buffer.from(writeKey.key).toString("base64url"),
									// Where its one sleep image goes: `memory/<snapshotId>/` in the document's snapshot storage.
									snapshotId: writeKey.snapshotId,
								},
							}
							: {}),
					},
				}),
			record: signWakeRecord(
				images.signing,
				{ document: channel.id, ...wake },
				wake.helperKeyId,
				time,
				base,
				memory?.resume === "memory" ? memory.attested : undefined,
			),
			base: {
				...baseGrant,
				id: base.id,
				contentId: base.contentId,
				rawSha256: base.rawSha256,
				compactSha256: base.compactSha256,
				...(built === undefined ? {} : { commit: built }),
				record: signBaseRecord(
					images.signing,
					{ baseId: base.id, digest: base.digest },
					wake.helperKeyId,
					time,
				),
			},
		});
	});
	async function snapshotUnavailableNotice(document: string, machine: string) {
		console.warn(`chopin: snapshot store unavailable machine=${machine} document=${document}`);
		let date = auth.clock().toISOString().slice(0, 10);
		await options.snapshotNotice?.(document, {
			id: `snapshot-store-unavailable:${document}:${date}`,
			text:
				"Chopin can't reach this session's saved files right now. It keeps unsaved files on the current machine while it retries.",
		}).catch(() => console.error("chopin: could not post the snapshot store notice"));
	}

	route("POST", "/api/connector/snapshot-store/status", async request => {
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		if (
			!sameToken(await machineRefusal(() => auth.machines.current(machine.id)), machine.tokenHash)
		) {
			fail("machine-revoked");
		}
		if (!auth.config.snapshotImages || !options.snapshotStore) fail("not-found");
		let commit = z.string().regex(/^[0-9a-f]{40}$/);
		let { planner, state, baseCommit, head } = fit(
			z.object({
				planner: z.string().min(1).max(1024),
				state: z.enum(["restoring", "store-unavailable", "base-unavailable", "ready"]),
				// A Planner woken from its repository's base, whose branch moved on since the base was built.
				baseCommit: commit.optional(),
				head: commit.optional(),
			}).strict().refine(
				({ state, baseCommit, head }) =>
					(baseCommit === undefined) === (head === undefined)
					&& (baseCommit === undefined || state === "ready" && baseCommit !== head),
			),
			await body(request),
		);
		if (machine.owner.kind !== "pool" || !machine.helperPublicKey) fail("run-unknown");
		let { channel, issued } = await snapshotPlanner(machine, planner);
		let document = channel.id;
		let note: { baseCommit: string; head: string; wake: string } | undefined;
		let answer = await connections.locked("pool", async () => {
			await readPoolRunners();
			let runner = runnerOf(machine.id);
			if (
				runnerDocument(runner) !== document || !admits(runner)
				|| !sameToken(
					await machineRefusal(() => auth.machines.current(machine.id)),
					machine.tokenHash,
				)
			) {
				fail("run-unknown");
			}
			if (state === "ready") {
				if (snapshotRestoreStages.delete(machine.id)) options.runnerChanged?.(document);
				// Only for the base this machine was granted for this wake, and once.
				let granted = baseWakes.get(machine.id);
				if (
					baseCommit && head && granted?.document === document && granted.baseCommit === baseCommit
				) {
					baseWakes.delete(machine.id);
					baseWakesTold.add(granted.wake);
					note = { baseCommit, head, wake: granted.wake };
				}
			} else if (startingDispatched(runner)) {
				if (!snapshotRestoreStages.has(machine.id)) {
					snapshotRestoreStages.set(machine.id, document);
					options.runnerChanged?.(document);
				}
			}
			if (state === "store-unavailable") {
				void snapshotUnavailableNotice(document, machine.id);
			}
			return new Response(null, { status: 204 });
		});
		// Its note is kept and handed on outside the pool's lock, which its delivery may wait for.
		if (note) void baseMoved(document, issued.requester!, note);
		return answer;
	});

	/**
	 * A Planner woke from its repository's base, built at `baseCommit`, and its branch is at `head`
	 * now: its next turn hears, once, that the repository's setup didn't run for the commits between.
	 */
	async function baseMoved(
		document: string,
		requester: string,
		{ baseCommit, head, wake }: { baseCommit: string; head: string; wake: string },
	) {
		let user = await auth.storage.users.get(requester).catch(() => undefined);
		if (!user) return;
		await options.plannerInstruction?.(document, {
			id: `base-moved:${document}:${wake}`,
			userId: user.id,
			handle: user.login,
			text: `This Planner started from the repository's base, built at ${baseCommit}. The branch `
				+ `now points at ${head}. The repository's setup steps didn't run again for the commits `
				+ `after ${baseCommit}; run the ones you need. If \`git status\` shows local changes, the `
				+ "branch wasn't moved to the new commits; bring them in when your changes allow.",
		}).catch(error =>
			console.error("chopin: could not queue a Planner's note about its base -", error)
		);
	}

	/**
	 * The key of the memory image a wake consumed, with what the helper attested of it, or why the wake
	 * boots the saved disk: none for a runner that didn't ask to resume memory.
	 */
	async function memoryKey(
		documentId: string,
		decided:
			| { resume: "memory"; image: SnapshotMemory; issued: IssuedMemoryKey }
			| { resume: "disk"; reason: DiskBootReason }
			| undefined,
	): Promise<
		| { resume: "memory"; key: SnapshotDataKey; snapshotId: string; attested: AttestedMemory }
		| { resume: "disk"; reason: DiskBootReason }
		| undefined
	> {
		if (decided?.resume !== "memory") return decided;
		let { image } = decided;
		// The image's own key version, which the consuming write deleted and handed over: opened here once.
		let key: SnapshotDataKey | undefined;
		try {
			key = await options.snapshotKeys?.open(decided.issued.key);
		} catch (error) {
			console.error(
				`chopin: could not open the memory key of document ${documentId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
		if (!key) return { resume: "disk", reason: { code: "keys-unavailable" } };
		return {
			resume: "memory",
			key,
			snapshotId: decided.issued.snapshotId,
			attested: {
				document: image.document,
				terminal: image.terminal,
				parent: image.parent ?? null,
				memory: image.memory,
				state: image.state,
				config: image.config,
				compat: image.compatibility,
			},
		};
	}
	async function snapshotPlanner(machine: StoredMachine, planner: string) {
		let issued = await mcpSources.plannerCredential(credentialDigest(planner));
		if (
			!issued || issued.machineId !== machine.id
			|| issued.expiresAt.getTime() <= (issued.at ?? Date.now())
			|| !sameToken(machine, issued.machineTokenHash)
		) {
			fail("credential-invalid", "That Planner credential isn't one Chopin gave this machine.");
		}
		let channel = await auth.storage.channels.get(issued.channelId);
		if (!channel || channel.archivedAt) {
			fail("credential-invalid", "That Planner's document is archived or gone.");
		}
		if (
			issued.requester === undefined
			|| !await machineMay(machine.id, "snapshot-store", channel.id, issued.requester)
		) {
			fail("run-unknown", "Chopin no longer runs this document's Planner on this machine.");
		}
		return { issued, channel };
	}

	async function readSnapshotAliasState(documentId: string, machineId: string) {
		return auth.storage.machines.editSnapshots(options.lease(), documentId, machineId, view => ({
			result: view.state?.chain === view.chain ? view : undefined,
		}));
	}

	async function checkSnapshotAlias(
		store: SnapshotStore,
		channel: ChannelRecord,
		machine: StoredMachine,
		planner: string,
		generation?: number,
	) {
		let view = await readSnapshotAliasState(channel.id, machine.id);
		let state = view?.state;
		if (!view || !state?.head) return generation !== undefined ? "changed" : "none";
		if (view.signerRevoked) return "none";
		if (state.aliasBlocked) return "skipped";
		if (
			!view.machine || !sameToken(view.machine, machine.tokenHash)
			|| (generation !== undefined && !canPublishAlias(view, channel.id))
		) return "changed";
		if (!state.alias) {
			return generation === undefined
				? "none"
				: state.head.aliasedFrom !== undefined && generation === state.head.generation
				? "recorded"
				: "changed";
		}
		if (
			generation !== undefined
			&& (generation !== state.alias.generation || state.alias.machineId !== machine.id)
		) return "changed";
		let read = await store.documentReader(channel.repositoryId, channel.id);
		if (!read) return "unreachable";
		let candidate = await readAliasCandidate(state.chain, {
			...state.head,
			contentHash: state.alias.contentHash,
			...(state.baseContent ? { baseContent: state.baseContent } : {}),
		}, read);
		let { issued } = await snapshotPlanner(machine, planner);
		let outcome = await auth.storage.machines.editSnapshots(
			options.lease(),
			channel.id,
			machine.id,
			locked => {
				if (
					!locked.machine || !machineMayOf(locked.machine, channel.id)
					|| !sameToken(locked.machine, machine.tokenHash)
				) return { result: { result: "changed" as const, state: undefined } };
				let decision = finishSnapshotAlias(
					locked,
					channel.id,
					state,
					candidate,
					auth.clock().getTime(),
					generation === undefined ? undefined : machine.id,
				);
				return { ...decision, result: { result: decision.result, state: decision.state } };
			},
			{ credential: issued },
		);
		if (outcome?.result === "skipped") {
			console.error(
				`chopin: snapshot alias not verified machine=${machine.id} document=${channel.id} generation=${state.alias.generation}`,
			);
			postSnapshotNotices(channel.id, outcome.state);
		}
		return outcome?.result ?? "changed";
	}

	/**
	 * A waking machine says it restored saved point `from`, the one its wake named, and published it
	 * as `generation`, the next generation of the Planner's chain. Chopin reads the store's head and
	 * records it only while `from` is still the saved point asked for, and only where the head holds
	 * exactly its content and signed record, and answers `{ generation }`; the same report again, once
	 * recorded, gets the same answer. A report of a restore a person has since replaced changes
	 * nothing (`snapshot-rollback-changed`).
	 */
	route("POST", "/api/connector/snapshot-store/rollback", async request => {
		let store = options.snapshotStore;
		if (!store) fail("not-found", SNAPSHOTS_OFF);
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		if (
			!sameToken(await machineRefusal(() => auth.machines.current(machine.id)), machine.tokenHash)
		) fail("machine-revoked");
		if (!auth.config.snapshotImages) fail("not-found", SNAPSHOT_IMAGES_OFF);
		let input = z.strictObject({
			planner: z.string().min(1).max(1024),
			from: z.number().int().positive(),
			generation: z.number().int().positive(),
		}).parse(await body(request));
		let { channel } = await snapshotPlanner(machine, input.planner);
		let view = await readSnapshotAliasState(channel.id, machine.id);
		let state = view?.state;
		if (!view || !state?.head || !view.machine || !sameToken(view.machine, machine.tokenHash)) {
			return snapshotRollbackChanged();
		}
		if (!state.rollback) {
			return state.head.generation === input.generation && state.head.aliasedFrom === input.from
				? json({ generation: input.generation })
				: snapshotRollbackChanged();
		}
		// The restore this machine was given, not one a person asked for since.
		if (state.rollback.record.generation !== input.from) return snapshotRollbackChanged();
		let read = await store.documentReader(channel.repositoryId, channel.id);
		if (!read) return snapshotPending();
		let candidate = await readRollbackCandidate(state.chain, {
			source: {
				...state.rollback.record,
				...(state.baseContent ? { baseContent: state.baseContent } : {}),
			},
			head: state.head.generation,
			generation: input.generation,
		}, read);
		let { issued } = await snapshotPlanner(machine, input.planner);
		let outcome = await auth.storage.machines.editSnapshots(
			options.lease(),
			channel.id,
			machine.id,
			locked => {
				if (
					!locked.machine || !machineMayOf(locked.machine, channel.id)
					|| !sameToken(locked.machine, machine.tokenHash)
				) return { result: { result: "changed" as const, state: undefined } };
				let decision = finishRollback(locked, channel.id, state, candidate, auth.clock().getTime());
				return { ...decision, result: { result: decision.result, state: decision.state } };
			},
			{ credential: issued },
		);
		if (outcome?.result === "recorded" || outcome?.result === "skipped") {
			postSnapshotNotices(channel.id, outcome.state);
		}
		if (outcome?.result === "recorded") return json({ generation: input.generation });
		if (outcome?.result === "unreachable") return snapshotPending();
		if (outcome?.result === "skipped") {
			console.error(
				`chopin: snapshot rollback not verified machine=${machine.id} document=${channel.id} generation=${input.generation}`,
			);
			return json({
				error: "snapshot-rollback-unavailable",
				message:
					"Chopin couldn't verify the restored saved point in the snapshot store, so the Planner continues from its latest saved point.",
			}, 409);
		}
		return snapshotRollbackChanged();
	});
	function snapshotRollbackChanged() {
		return json({
			error: "snapshot-rollback-changed",
			message:
				"The saved point to restore changed, or this machine no longer runs the Planner. Ask for the Planner's files again.",
		}, 409);
	}

	route("POST", "/api/connector/snapshot-store/alias", async request => {
		let store = options.snapshotStore;
		if (!store) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		if (
			!sameToken(await machineRefusal(() => auth.machines.current(machine.id)), machine.tokenHash)
		) fail("machine-revoked");
		if (!auth.config.snapshotImages) fail("not-found", SNAPSHOT_IMAGES_OFF);
		let planner = z.string().min(1).max(1024);
		let input = z.discriminatedUnion("action", [
			z.strictObject({ planner, action: z.literal("begin") }),
			z.strictObject({
				planner,
				action: z.literal("finish"),
				generation: z.number().int().positive(),
			}),
		]).parse(await body(request));
		let { channel } = await snapshotPlanner(machine, input.planner);
		if (input.action === "finish") {
			let outcome = await checkSnapshotAlias(
				store,
				channel,
				machine,
				input.planner,
				input.generation,
			);
			if (outcome === "recorded") return json({ generation: input.generation });
			return outcome === "unreachable" ? snapshotPending() : snapshotAliasUnavailable();
		}
		let view = await readSnapshotAliasState(channel.id, machine.id);
		let state = view?.state;
		if (!view || !state || !canPublishAlias(view, channel.id)) return snapshotAliasUnavailable();
		if (!state.head) return new Response(null, { status: 204 });
		let get = await store.documentReader(channel.repositoryId, channel.id);
		if (!get) return snapshotPending();
		let prepared = await readAliasPreparation(state.chain, {
			...state.head,
			...(state.baseContent ? { baseContent: state.baseContent } : {}),
		}, get);
		if (prepared.kind === "unreachable") return snapshotPending();
		if (prepared.kind === "current") return new Response(null, { status: 204 });
		if (prepared.kind !== "ready") return snapshotAliasUnavailable();
		let { issued } = await snapshotPlanner(machine, input.planner);
		let begun = await auth.storage.machines.editSnapshots(
			options.lease(),
			channel.id,
			machine.id,
			locked =>
				locked.machine && sameToken(locked.machine, machine.tokenHash)
					? beginSnapshotAlias(locked, channel.id, state, prepared.contentHash)
					: { result: false },
			{ credential: issued },
		);
		return begun
			? json({ fromGeneration: state.head.generation, generation: state.head.generation + 2 })
			: snapshotAliasUnavailable();
	});

	async function snapshotStartBlocked(
		documentId: string,
		chain: string,
		error: string,
		text: string,
	) {
		let state = await auth.storage.machines.editSnapshots(
			options.lease(),
			documentId,
			undefined,
			view => {
				if (view.chain !== chain || view.state?.chain !== chain) return { result: undefined };
				let id = `${error}:${documentId}:${chain}`;
				if (view.state.notices?.some(notice => notice.id === id)) return { result: view.state };
				let state = { ...view.state, notices: [...view.state.notices ?? [], { id, text }] };
				return { result: state, state };
			},
		);
		postSnapshotNotices(documentId, state);
		return json({ error, message: text }, 409);
	}

	function snapshotAliasUnavailable() {
		return json({
			error: "snapshot-alias-unavailable",
			message:
				"Chopin can restore over only one newer save, and the files must match the last accepted save. Reset the Planner to start again from the repository's base.",
		}, 409);
	}

	function snapshotLaunchLegacy(
		message =
			"This Planner started without snapshot images. It can't switch until its next launch.",
	) {
		return json({ error: "snapshot-launch-legacy", message }, 409);
	}
	function snapshotPending() {
		return json({
			error: "snapshot-settlement-pending",
			message:
				"Chopin is waiting for its snapshot store before it can restore the Planner's files.",
		}, 503);
	}
	/**
	 * A pool machine's credential for its own scratch prefix in the snapshot store,
	 * `_probe/<machine id>/`, read, create and write for 15 minutes: an operator's health check
	 * (`atomic snapshots status --check`) proves from the machine that it reaches the store with a
	 * prefix credential, and no document's saved files is within its reach. Chopin answers only once
	 * it wrote and read a blob there with that credential itself (`SnapshotStore.probe`), which it
	 * does for one machine at most once every 10 seconds (`snapshot-probe-busy` otherwise). Asked with
	 * the machine's own token, so its credential never leaves the machine, and with no fields.
	 */
	route("POST", "/api/connector/snapshot-probe", async request => {
		let snapshots = options.snapshotStore;
		if (!snapshots) fail("not-found", SNAPSHOTS_OFF);
		compatible(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		await noFields(request);
		if (machine.owner.kind !== "pool") {
			fail("not-found", "Only a pool machine has a probe prefix in the snapshot store.");
		}
		let grant = await snapshots.probe(machine.id, snapshotCorrelation(machine.id, "_probe"))
			.catch((error: unknown) => {
				if (error instanceof SnapshotProbeBusy) return error;
				if (!(error instanceof SnapshotStoreError)) throw error;
				console.error(`chopin: could not hand out a snapshot probe credential: ${error.message}`);
				return undefined;
			});
		if (!grant) return snapshotStoreUnavailable();
		if (grant instanceof SnapshotProbeBusy) {
			let seconds = Math.max(1, Math.ceil(grant.retryAfterMs / 1000));
			let busy = json({
				error: "snapshot-probe-busy",
				message: `Chopin is already checking the snapshot store for this machine, checked it `
					+ `moments ago, or is checking it for others. Try again in ${seconds} s.`,
			}, 429);
			busy.headers.set("retry-after", String(seconds));
			return busy;
		}
		return json(grant);
	});
	/**
	 * A Planner on pool machine `machineId` asks for its document's repository's base, for the OS and
	 * pool image that machine runs (`BaseBuilds.request`): the current one, if one was recorded, and
	 * whether one is being built. Nothing where snapshot images are off, the document is gone, or the
	 * machine names no pool image.
	 */
	async function requestBase(machineId: string, documentId: string) {
		if (!baseBuilds) return undefined;
		let [machine, channel] = await Promise.all([
			auth.storage.machines.get(machineId),
			auth.storage.channels.get(documentId),
		]);
		let labels = poolLabels(machine?.capabilities);
		let image = poolImage(machine?.capabilities);
		if (machine && image === undefined) saysImage(machine, machine.capabilities);
		if (!channel || !labels.ok || image === undefined) return undefined;
		let key = { repositoryId: channel.repositoryId, os: labels.labels.os, image };
		let repository = { owner: channel.repositoryOwner, name: channel.repositoryName };
		let asked = await baseBuilds.request(key, repository, documentId);
		noteBaseAsk(key, repository);
		connections.wakePool();
		return asked;
	}
	/**
	 * Records that a Planner asked for `key`'s base now, so a push to its repository or the daily
	 * pass builds it again: once an hour at most per key from this process, without waiting.
	 */
	function noteBaseAsk(key: BaseKey, repository: RepositoryName) {
		let at = monotonic();
		let text = `${key.repositoryId}\n${key.os}\n${key.image}`;
		let written = baseAsksWritten.get(text);
		if (written !== undefined && at - written < BASE_ASK_WRITE_MS) return;
		baseAsksWritten.set(text, at);
		void (async () => {
			await auth.storage.machines.baseAsked(options.lease(), {
				...key,
				repositoryOwner: repository.owner,
				repositoryName: repository.name,
				askedAt: auth.clock(),
			});
		})().catch(error => {
			baseAsksWritten.delete(text);
			console.error("chopin: could not record a Planner's ask for a base -", error);
		});
	}
	/**
	 * A push to `repository`'s default branch changed what its bases are made from (`push`, its
	 * `before..after` commits): kept in storage once, by whichever process GitHub delivered it to,
	 * where a Planner asked for one of the repository's bases in the last 7 days, and built from by the
	 * writer (`takeBasePushes`), at once where this process is the writer. Resolves with 1 for the
	 * delivery that kept it, 0 for any other; `undefined` where base builds are off.
	 */
	async function recordBasePush(
		repository: { id: string; owner: string; name: string },
		push: string,
	) {
		if (!baseBuilds) return undefined;
		let now = auth.clock();
		let kept = await auth.storage.machines.basePushed({
			repositoryId: repository.id,
			push,
			repositoryOwner: repository.owner,
			repositoryName: repository.name,
			receivedAt: now,
		}, BASE_ACTIVE_MS);
		if (kept !== "recorded") return 0;
		await takeBasePushes().catch(error =>
			console.error("chopin: could not take the pushes kept for bases -", error)
		);
		return 1;
	}
	/**
	 * On the writer: each push kept and not taken yet is taken, in the write that has storage want
	 * each base of its repository a Planner asked for in the last 7 days built again; then each
	 * wanted base this process hasn't asked for since storage last wanted it is (`BaseBuilds.rebuild`),
	 * no sooner than 15 minutes after its last build started by storage's clock, unless a wait or a
	 * build carries its revision, or a build at it ended and storage isn't told so yet. A wanted base
	 * stays wanted until a build at its revision ends (`fulfilWanted`), so a writer that stops first
	 * leaves it to the next.
	 */
	async function takeBasePushes() {
		if (!baseBuilds) return;
		let now = auth.clock();
		await auth.storage.machines.takeBasePushes(
			options.lease(),
			now,
			BASE_ACTIVE_MS,
			BASE_ACTIVE_MS,
		);
		let asked = false;
		for (let wanted of await auth.storage.machines.wantedBases(now)) {
			let key = { repositoryId: wanted.repositoryId, os: wanted.os, image: wanted.image };
			let text = `${key.repositoryId}\n${key.os}\n${key.image}`;
			// A revision a wait or a build carries is under way; one asked for before that none carries
			// now, as its repository couldn't be read, is asked for again after the hour's wait.
			if (baseBuilds.carries(key, wanted.revision)) continue;
			// A build at this very revision may already have left no base, on a writer that stopped
			// before storage stopped wanting it: it waits out the rest of the hour, as one asked for again
			// here does.
			let ended = await auth.storage.machines.baseRetryLeft(key, BASE_RETRY_MS, now);
			// Decided after the read: a push and a sweep may both be here for the same revision.
			if (baseBuilds.carries(key, wanted.revision)) continue;
			let again = wantedSeen.get(text) === wanted.revision;
			if (ended?.wantedRevision === wanted.revision) {
				baseBuilds.leftNoBase(key, ended.leftMs);
				again = true;
			}
			wantedSeen.set(text, wanted.revision);
			baseBuilds.rebuild(
				key,
				{ owner: wanted.repositoryOwner, name: wanted.repositoryName },
				wanted.sinceStartMs,
				wanted.revision,
				again,
			);
			asked = true;
		}
		if (asked) connections.wakePool();
	}
	/**
	 * A build of `key`'s base ended, recorded or not, at revision `wanted`: storage no longer wants
	 * the base at that revision, but still does at a later one. Not for a lost machine's build, which
	 * waits again; a writer that stops first leaves the base wanted for the next.
	 */
	function fulfilWanted(key: BaseKey, wanted: number) {
		void (async () => {
			let told = false;
			try {
				await auth.storage.machines.fulfilBase(options.lease(), key, wanted);
				told = true;
			} finally {
				// Told, a read from before isn't asked for again; not told, a row left wanted is, at least once.
				baseBuilds?.fulfilled(key, wanted, told);
			}
		})().catch(error => console.error("chopin: could not record a wanted base as built -", error));
	}
	/**
	 * Once an hour at most: each base a Planner asked for in the last 7 days is built again once it is
	 * a day old, as a Planner's ask would build it, so the first Planner of a day doesn't start from
	 * yesterday's. A base nobody asks for stops being built after 7 days.
	 */
	async function refreshActiveBases() {
		if (!baseBuilds) return;
		let at = monotonic();
		if (basesRefreshedAt !== undefined && at - basesRefreshedAt < BASE_REFRESH_CHECK_MS) return;
		basesRefreshedAt = at;
		let asks = await auth.storage.machines.baseAsks(auth.clock(), BASE_ACTIVE_MS);
		let asked = false;
		for (let ask of asks) {
			let { building } = await baseBuilds.request(
				{ repositoryId: ask.repositoryId, os: ask.os, image: ask.image },
				{ owner: ask.repositoryOwner, name: ask.repositoryName },
			);
			asked ||= building;
		}
		if (asked) connections.wakePool();
	}
	/**
	 * Whether a pool machine may be leased as a builder for `key`'s base now: a spare whose helper
	 * key is registered, connected and taking guest launches, not draining, made at its OS's size, and
	 * from `key`'s OS and pool image.
	 */
	function buildsFor(machine: StoredMachine, key: BaseKey) {
		let connection = connections.newest(machine.id);
		if (
			!machine.helperPublicKey || !spare(runnerOf(machine.id)) || !connection || !isPool(connection)
			|| !takesGuests(connection) || connection.about?.draining || connections.drained(machine.id)
		) return false;
		let capabilities = connection.about?.capabilities;
		return madeAt(capabilities, key.os, poolCores[key.os]) && poolImage(capabilities) === key.image;
	}
	/**
	 * Whether a machine holds builder lease `lease` now, as its runner and storage both say: its
	 * builder, not gone or being spent, and the lease open by storage's clock with no base recorded
	 * for it yet (`builderLeaseState`).
	 */
	async function holdsBuilder(machineId: string, lease: BuilderLeaseRecord) {
		await readPoolRunners();
		if (!builds(runnerOf(machineId), lease.id)) return false;
		let found = await auth.storage.machines.builderLeaseState(lease.id, auth.clock());
		return !!found && "leftMs" in found;
	}
	/**
	 * When a builder's job, minted for `lease`, may be handed to `machine` now: storage says, in one
	 * read, that the machine's token is still the one that asked, the lease is open and no base is
	 * recorded for it, and how long it has left by storage's clock; then, with nothing awaited from
	 * there to the answer, this server's runner still builds that lease, and that time, counted on this
	 * process's monotonic clock from before storage was asked, hasn't run out. The milliseconds left
	 * now, or none. The machine's token was read with the lease, so the route's own check of it after
	 * the answer has nothing more to ask.
	 */
	async function builderHandoff(
		request: Request,
		machine: StoredMachine,
		lease: BuilderLeaseRecord,
	) {
		let asked = performance.now();
		let left = await auth.storage.machines.builderHolds(lease.id, machine.tokenHash, auth.clock());
		if (left === undefined) return undefined;
		let remaining = asked + left - performance.now();
		if (!builds(runnerOf(machine.id), lease.id) || !(remaining > 0)) return undefined;
		askedAs.delete(request);
		return remaining;
	}
	/** The builders told once, in this server's log, that their connector seals no bases. */
	let unsealing = new Set<string>();
	/**
	 * `repositoryId`'s snapshot base key, which its bases are sealed under, opened for one answer alone
	 * and never kept: where it can't be opened now, the answer that says so.
	 */
	async function openBaseKey(
		keys: SnapshotKeys,
		repositoryId: string,
	): Promise<SnapshotBaseKey | Response> {
		try {
			return await keys.baseKey(options.lease(), repositoryId);
		} catch (error) {
			console.error(
				`chopin: could not open the snapshot base key of repository ${repositoryId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			let unavailable = json({
				error: "snapshot-keys-unavailable",
				message:
					"Chopin can't open this repository's snapshot base key just now. Its server's log says why.",
			}, 503);
			unavailable.headers.set("retry-after", "30");
			return unavailable;
		}
	}
	/**
	 * A builder's job as its connector is handed it, with a fresh credential to its base's prefix:
	 * checked again once the credential is minted, so none goes out for a lease that ended meanwhile.
	 */
	async function builderJob(request: Request, machine: StoredMachine, lease: BuilderLeaseRecord) {
		let machineId = machine.id;
		let signing = auth.config.snapshotImages!.signing;
		let grant = await options.snapshotStore!.grant(
			[lease.repositoryId, "_bases", lease.baseId],
			lease.expiresAt.getTime(),
			snapshotCorrelation(machineId, lease.baseId),
		).catch((error: unknown) => {
			if (!(error instanceof SnapshotStoreError)) throw error;
			console.error("chopin: could not mint a base build credential -", error.message);
			return undefined;
		});
		if (!grant) {
			return json({
				error: "snapshot-store-unavailable",
				message: "Chopin can't reach its snapshot store just now",
			}, 503);
		}
		// The base this builder makes is sealed under its repository's base key, and under no other.
		let baseKey: SnapshotBaseKey | undefined;
		if (options.snapshotKeys) {
			let opened = await openBaseKey(options.snapshotKeys, lease.repositoryId);
			if (opened instanceof Response) return opened;
			baseKey = opened;
		}
		let github = await cloneToken(machine, lease);
		if (!github) fail("repository-forbidden", "Chopin can't read this repository with its App.");
		let left = await builderHandoff(request, machine, lease);
		if (left === undefined) {
			appTokens?.revoke(github.token);
			fail("run-unknown", "This machine holds no such builder lease now.");
		}
		return json({
			lease: signBuilderLease(signing, lease),
			leaseId: lease.id,
			baseId: lease.baseId,
			repository: {
				id: lease.repositoryId,
				owner: lease.repositoryOwner,
				name: lease.repositoryName,
			},
			commit: lease.commit,
			os: lease.os,
			image: lease.image,
			expiresAt: lease.expiresAt.toISOString(),
			// What its lease has left by storage's clock, which its machine times its build from: never
			// its own clock against `expiresAt`.
			expiresInMs: Math.floor(left),
			store: grant,
			...(baseKey
				? {
					encryption: {
						base: {
							version: baseKey.version,
							key: Buffer.from(baseKey.key).toString("base64url"),
						},
					},
				}
				: {}),
			github: { token: github.token, expiresAt: github.expiresAt },
		});
	}
	/**
	 * The commit a waiting base build builds: its repository's default branch head, as the App's
	 * server-held reader reads it, and only while that repository is still the one the build is for.
	 * None where the App can't read it.
	 */
	async function baseCommit(wait: BaseWait): Promise<string | undefined> {
		let app = options.app;
		let github = auth.github;
		if (!app || !github.branchHead) return undefined;
		let { owner, name } = wait.repository;
		try {
			return await withRepositoryReader(app, owner, name, async token => {
				let found = await github.repository(token, owner, name);
				if (found.id !== wait.key.repositoryId) return undefined;
				let head = await github.branchHead!(token, owner, name, found.defaultBranch);
				return /^[0-9a-f]{40}$/.test(head) ? head : undefined;
			});
		} catch (error) {
			console.error(`chopin: could not read the commit a base of ${owner}/${name} builds -`, error);
			return undefined;
		}
	}
	/**
	 * A builder's credential to clone its one repository: a token of the App that reads its contents,
	 * minted by the signer for the repository GitHub numbers as the node ID its lease recorded, never by
	 * its name alone, handed while it holds its lease, never past its lease's end as Chopin tells it,
	 * and revoked as its machine is spent or its token replaced. A builder holds no document, so
	 * `machineMay` never says yes for it: its lease is its gate (`builderHandoff`). None where the App
	 * isn't installed there, or its name now belongs to another repository.
	 */
	async function cloneToken(machine: StoredMachine, lease: BuilderLeaseRecord) {
		if (!signer) return undefined;
		let repository = {
			id: lease.repositoryId,
			owner: lease.repositoryOwner,
			name: lease.repositoryName,
		};
		let minted = await signer.mint({ kind: "machine", repository }, {
			contents: "read",
			metadata: "read",
		}).catch((error: unknown) => {
			if (error instanceof SignerRefusal) return undefined;
			throw error;
		});
		if (!minted) return undefined;
		appTokens?.add({
			token: minted.token,
			expiresAt: minted.expiresAt,
			machineId: machine.id,
			tokenHash: machine.tokenHash,
		});
		return {
			token: minted.token,
			expiresAt: new Date(Math.min(minted.expiresAt, lease.expiresAt.getTime())).toISOString(),
		};
	}
	/** The pool machine asking, as a builder: with snapshot images on, a store, and its helper key. */
	async function builderMachine(request: Request) {
		if (!baseBuilds) fail("not-found");
		compatible(request, auth.config.origin, recommended);
		microvmsOnly(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		if (machine.owner.kind !== "pool" || !machine.helperPublicKey) fail("attestation-required");
		return { machine, helperPublicKey: machine.helperPublicKey };
	}
	/**
	 * A pool machine asks for a base build: leased as a builder, in storage first, for the oldest
	 * base build waiting that it can take (`buildsFor`), and handed its job. A builder asking again
	 * while it still holds its lease is handed the same job, with a fresh credential, as a credential
	 * lasts 15 minutes at most and a build may take longer. 204 where there's nothing for it.
	 */
	route("POST", "/api/connector/base-build", async request => {
		let { machine, helperPublicKey } = await builderMachine(request);
		z.object({}).strict().parse(await body(request));
		// With snapshot encryption on, a builder whose connector doesn't seal bases is leased nothing,
		// so it never uploads one unsealed: it takes no build, as a machine with nothing to build.
		if (options.snapshotKeys && protocolOf(request) < SEALED_BASE_PROTOCOL) {
			if (!unsealing.has(machine.id)) {
				unsealing.add(machine.id);
				console.info(
					`chopin: pool builder leased nothing machine=${machine.id} reason=its connector speaks protocol ${
						protocolOf(request)
					}, which doesn't seal bases`,
				);
			}
			return new Response(null, { status: 204 });
		}
		// Nothing is leased to a builder that can't take its base's key now.
		let unfit = keysUnfit(request);
		if (unfit) return unfit;
		// The build it may take, and the commit it builds, read before it is leased: GitHub isn't
		// asked under the pool's lock.
		let offered = await connections.locked("pool", async () => {
			await readPoolRunners();
			if (builderOf(runnerOf(machine.id)) !== undefined) return undefined;
			return baseBuilds!.waiting().find(value => buildsFor(machine, value.key));
		});
		// A push while the head is read may come after it: its build follows this one (`take`).
		let pushes = offered?.pushes ?? 0;
		// The revision storage wanted when the head was read: the one this build is for.
		let wanted = offered?.wanted;
		let commit = offered && await baseCommit(offered);
		if (offered && !commit) baseBuilds!.unbuildable(offered, pushes);
		// A base builders on two pool VMs found too large to check at that commit, on that image, is too
		// large however often it is built: nothing is built until the default branch moves or the pool
		// image changes. The revision storage wanted it built at is built as far as it can be, and the
		// documents that waited on it are told why.
		if (offered && commit && await auth.storage.machines.baseTooLarge(offered.key, commit)) {
			let told = baseBuilds!.unbuildable(offered, pushes);
			if (told) {
				if (wanted !== undefined) fulfilWanted(offered.key, wanted);
				tellBaseTooLarge(offered.key, commit, told);
			}
			commit = undefined;
		}
		let lease = await connections.locked("pool", async () => {
			await readPoolRunners();
			let held = builderOf(runnerOf(machine.id));
			if (held !== undefined) {
				let found = await auth.storage.machines.builderLease(held);
				return found && await holdsBuilder(machine.id, found) ? found : undefined;
			}
			// Taken still only where it still waits and this machine may still take it.
			let wait = baseBuilds!.waiting().find(value => value === offered);
			if (!wait || !commit || !buildsFor(machine, wait.key)) return undefined;
			let record = builderLeaseFor(
				machine.id,
				helperPublicKey,
				wait,
				commit,
				auth.clock().getTime(),
			);
			// The revision it is for, kept with the lease, so a writer that reads it back knows it.
			if (wanted !== undefined) record.wantedRevision = wanted;
			leasingBuilders.set(record.id, {
				builder: record,
				tokenHash: machine.tokenHash,
				// A build a push asked for: no sooner than 15 minutes after the last, by storage's clock.
				...wait.notBefore === undefined ? {} : { everyMs: BASE_PUSH_EVERY_MS },
			});
			try {
				await runnerEvent(machine.id, { type: "lease", kind: "builder", builder: record.id });
			} finally {
				leasingBuilders.delete(record.id);
			}
			if (builderOf(runnerOf(machine.id)) !== record.id) return undefined;
			baseBuilds!.take(wait, record.id, { pushes, wanted });
			// As storage keeps it, its times those of the step that leased it.
			let leased = await auth.storage.machines.builderLease(record.id);
			if (!leased) return undefined;
			await runnerEvent(machine.id, { type: "run-started" });
			console.info(
				`chopin: pool builder leased machine=${machine.id} lease=${record.id} `
					+ `repository=${record.repositoryId} commit=${record.commit} os=${record.os} `
					+ `image=${record.image}`,
			);
			return leased;
		});
		if (!lease) return new Response(null, { status: 204 });
		await auth.machines.seen(machine);
		return await builderJob(request, machine, lease);
	});
	/** How long a copier holds its copy: its credentials last 15 minutes of it, asked for again. */
	const COPY_MS = 60 * 60_000;
	/**
	 * The pool machine asking, as a fork's copier: of the pool's copier set, with its helper key, and
	 * unspent, while snapshot encryption is on.
	 */
	async function copierMachine(request: Request) {
		if (!options.snapshotStore || !auth.config.snapshotImages || !options.snapshotKeys) {
			fail("not-found");
		}
		compatible(request, auth.config.origin, recommended);
		let machine = await machineOf(request);
		// A copier by the VM it paired as, never by a label it reports, at every claim and report.
		if (machine.owner.kind !== "pool" || !machine.helperPublicKey || !(await isCopier(machine))) {
			fail("copier-required", "Only a pool machine of the copier set copies a fork's saved point.");
		}
		if (machine.spentAt) fail("run-unknown", "This copier has copied once already.");
		return { machine, helperPublicKey: machine.helperPublicKey };
	}
	/**
	 * Whether the person who started fork `destination` can still read its repository, which holds the
	 * document it started from, as the App reads their role now. Not where it can't tell: then the
	 * fork's Chat says why it waits, once.
	 */
	async function forkerReads(destination: ChannelRecord, by: string | undefined) {
		let app = options.app;
		let person = by === undefined ? undefined : await auth.storage.users.get(by);
		let found = app && person
			? await launchRepository(app, destination.repositoryOwner, destination.repositoryName, {
				login: person.login,
				nodeId: person.id,
			}).catch(() => undefined)
			: undefined;
		if (found?.id === destination.repositoryId && found.permissions.pull) return true;
		await options.snapshotNotice?.(destination.id, {
			id: `fork-copy-access:${destination.id}`,
			text:
				"Chopin couldn't confirm that the person who started this document can still read the repository it started from, so it doesn't copy the saved point yet. Reset the Planner to start it from the repository's base instead.",
		}).catch(() => false);
		return false;
	}
	/** The chain and base of fork `destination`'s Planner, as its state keeps them. */
	async function forkTarget(destination: string) {
		return await auth.storage.machines.editSnapshots(
			options.lease(),
			destination,
			undefined,
			view => ({
				result: view.state?.chain === view.chain
					? { chain: view.chain, baseId: view.state.baseId, baseContent: view.state.baseContent }
					: undefined,
			}),
		);
	}
	/**
	 * Ends a copy that can't go on, spending its copier, and says why: its time is up, or an operator
	 * revoked the signer of the saved point it copies, which no copier then copies.
	 */
	async function copyEnded(
		copy: { id: string; machineId: string },
		why: "expired" | "failed" | "access",
	) {
		await auth.storage.machines.endCopy(
			options.lease(),
			copy.id,
			copy.machineId,
			why === "expired" ? "expired" : "failed",
		);
		return copyEndedAnswer(why);
	}
	/**
	 * A copier told its copy ended: `expired` past its time, `failed` for its saved point's signer,
	 * `access` where the fork's starter can't be confirmed to read its repository any more.
	 */
	function copyEndedAnswer(why: "expired" | "failed" | "access") {
		return json({
			error: "fork-copy-ended",
			message: why === "expired"
				? "This copy's time ran out, so Chopin ended it. The fork waits for another copier."
				: why === "access"
				? "Chopin couldn't confirm that the person who started this fork can still read its repository, so it ended this copy."
				: "An operator revoked the machine that signed the saved point this copy is for, so Chopin doesn't copy it.",
		}, 409);
	}
	/**
	 * Ends copies past their time, as the database's clock says: each spends its copier, and its fork
	 * waits for another. The writer runs it with its other cleanups.
	 */
	async function expireForkCopies() {
		for (let copy of await auth.storage.machines.expiredCopies(auth.clock())) {
			await auth.storage.machines.endCopy(options.lease(), copy.id, copy.machineId, "expired");
		}
	}
	/**
	 * A pool machine of the copier set asks for a copy: leased, in storage first, as the copier of the
	 * first sealed fork waiting whose starter can still read its repository, and handed its job. A
	 * copier asking again while its copy is open is handed the same job, with fresh credentials. 204
	 * where there's nothing for it. A machine copies once.
	 */
	route("POST", "/api/connector/fork-copy", async request => {
		let { machine, helperPublicKey } = await copierMachine(request);
		fit(z.object({}).strict(), await body(request));
		// Nothing is leased to a copier that can't take its keys now.
		let unfit = keysUnfit(request);
		if (unfit) return unfit;
		await expireForkCopies();
		let open = await auth.storage.machines.openCopy(machine.id);
		if (open && !(open.leftMs > 0)) return await copyEnded(open, "expired");
		if (open?.signerRevoked) return await copyEnded(open, "failed");
		// A copy asked for again is handed out again only while its starter still reads the repository,
		// as when it was leased.
		if (open) {
			let destination = await auth.storage.channels.get(open.destination);
			if (!destination || !await forkerReads(destination, open.fork.by)) {
				return await copyEnded(open, "access");
			}
		}
		for (let waiting of open ? [] : await auth.storage.machines.copiesWaiting()) {
			let destination = await auth.storage.channels.get(waiting.destination);
			if (!destination || !await forkerReads(destination, waiting.fork.by)) continue;
			let leased = await auth.storage.machines.leaseCopier(options.lease(), {
				id: crypto.randomUUID(),
				destination: destination.id,
				machineId: machine.id,
				forMs: COPY_MS,
			});
			if (leased !== "leased") continue;
			open = await auth.storage.machines.openCopy(machine.id);
			break;
		}
		if (!open) return new Response(null, { status: 204 });
		let destination = await auth.storage.channels.get(open.destination);
		let target = await forkTarget(open.destination);
		let base = await auth.storage.machines.base(open.fork.record.baseId);
		if (!destination || !target || !base) fail("run-unknown", "The fork this copy is for is gone.");
		let repository = destination.repositoryId;
		let ends = open.expiresAt.getTime();
		let correlation = snapshotCorrelation(machine.id, destination.id);
		let store = options.snapshotStore!;
		let grants = await Promise.all([
			store.grant([repository, open.fork.document], ends, correlation, "r"),
			store.grant([repository, destination.id], ends, correlation),
			store.grant([repository, "_bases", base.id], ends, correlation, "r"),
		]).catch((error: unknown) => {
			if (!(error instanceof SnapshotStoreError)) throw error;
			console.error(`chopin: could not hand out a fork copy's credentials: ${error.message}`);
			return undefined;
		});
		if (!grants) return snapshotStoreUnavailable();
		let keys = options.snapshotKeys!;
		let opened = await Promise.all([
			keys.key(options.lease(), open.fork.document, "disk"),
			keys.key(options.lease(), destination.id, "disk"),
			keys.baseKey(options.lease(), repository),
		]).catch((error: unknown) => {
			console.error(
				`chopin: could not open a fork copy's keys for document ${destination.id}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return undefined;
		});
		if (!opened) {
			let unavailable = json({
				error: "snapshot-keys-unavailable",
				message: "Chopin can't open this copy's keys just now. Its server's log says why.",
			}, 503);
			unavailable.headers.set("retry-after", "30");
			return unavailable;
		}
		// The last check, in one read: the copier's token still the one that asked, the copy still open,
		// its saved point's signer standing, and its time left by storage's clock, counted on this
		// process's monotonic clock from before it was asked. Nothing is awaited from here to the answer,
		// so `route` reads nothing more after it either.
		let asked = performance.now();
		let still = await auth.storage.machines.openCopy(machine.id, machine.tokenHash);
		if (!still) {
			await stillAsked(request);
			fail("run-unknown", "This copier holds no such copy now.");
		}
		if (still.id !== open.id) fail("run-unknown", "This copier holds no such copy now.");
		if (still.signerRevoked) return await copyEnded(still, "failed");
		// Whole milliseconds, as the copier is told them: none is never handed out.
		let left = Math.floor(still.leftMs - (performance.now() - asked));
		if (!(left > 0)) return await copyEnded(still, "expired");
		askedAs.delete(request);
		let [source, own, baseKey] = opened;
		let [sourceGrant, storeGrant, baseGrant] = grants;
		let key = (opened: { version: number; key: Uint8Array }) => ({
			version: opened.version,
			key: Buffer.from(opened.key).toString("base64url"),
		});
		let [helperKeyId] = trustedKeys([helperPublicKey]).keys();
		let time = auth.clock().getTime();
		// Exactly what the copy needs: the source's disk key and a read of its files, the fork's own disk
		// key and a write of its files, the base's key and a read of it. No memory key, no credential of
		// a Planner, and nothing of any other document.
		return json({
			copy: open.id,
			document: destination.id,
			chain: target.chain,
			turn: `copy-${open.id}`,
			copyOf: open.fork.record.attestationFingerprint,
			expiresAt: open.expiresAt.toISOString(),
			// What the copy has left by storage's clock, which the copier times its work from: never its
			// own clock against `expiresAt`.
			expiresInMs: left,
			source: {
				...sourceGrant,
				chain: open.fork.chain,
				generation: open.fork.record.generation,
				key: key(source),
			},
			store: { ...storeGrant, key: key(own) },
			base: {
				...baseGrant,
				id: base.id,
				contentId: base.contentId,
				rawSha256: base.rawSha256,
				compactSha256: base.compactSha256,
				record: signBaseRecord(
					auth.config.snapshotImages!.signing,
					{ baseId: base.id, digest: base.digest },
					helperKeyId!,
					time,
				),
				key: key(baseKey),
			},
			record: signWakeRecord(
				auth.config.snapshotImages!.signing,
				{ document: destination.id, generation: 0, digest: open.fork.record.digest },
				helperKeyId!,
				time,
				base,
			),
		});
	});
	/**
	 * A copier reports its copy: the fork's first generation it saved, as its helper signed it for
	 * exactly the saved point it copied, or that it failed. A copy is recorded only from the copier
	 * holding it open, only where the helper's checkpoint names the fork at generation 1 with the saved
	 * point's digest and its attestation (`copyOf`), and only where the fork's head in the store is
	 * that very save. Either way, the copier is spent in the same write.
	 */
	route("POST", "/api/connector/fork-copy/report", async request => {
		let { machine, helperPublicKey } = await copierMachine(request);
		let input = fit(
			z.union([
				z.strictObject({ copy: z.uuid(), failed: z.literal(true) }),
				z.strictObject({
					copy: z.uuid(),
					generation: z.literal(1),
					snapshot: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
					manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
					attestation: z.unknown(),
				}),
			]),
			await body(request),
		);
		let open = await auth.storage.machines.openCopy(machine.id);
		if (open?.id !== input.copy) fail("run-unknown", "This copier holds no such copy now.");
		// Each end the copier reports is written only while its token is still the one that asked, in
		// the same write; `route` then reads nothing more.
		let ending = async (outcome: "recorded" | "failed", head?: SnapshotGeneration) => {
			let ended = await auth.storage.machines.endCopy(
				options.lease(),
				open.id,
				machine.id,
				outcome,
				head,
				machine.tokenHash,
			);
			if (!ended) {
				await stillAsked(request);
				fail("run-unknown", "The fork changed while Chopin recorded its copy.");
			}
			askedAs.delete(request);
			return ended;
		};
		let refused = async () => {
			await ending("failed");
			return json({
				error: "fork-copy-refused",
				message: "Chopin couldn't verify this copy, so the fork waits for another copier.",
			}, 409);
		};
		if ("failed" in input) {
			await ending("failed");
			return new Response(null, { status: 204 });
		}
		let destination = await auth.storage.channels.get(open.destination);
		let target = await forkTarget(open.destination);
		if (!destination || !target) return await refused();
		let record = open.fork.record;
		let now = auth.clock().getTime();
		let checkpoint = verifyCheckpoint(input.attestation, helperPublicKey, {
			document: destination.id,
			chain: target.chain,
			generation: 1,
			baseId: record.baseId,
			turn: `copy-${open.id}`,
			copyOf: record.attestationFingerprint,
		}, now);
		if (!checkpoint || checkpoint.digest !== record.digest) return await refused();
		let head = await options.snapshotStore!.checkpointHead(
			destination.repositoryId,
			destination.id,
			target.chain,
			{
				generation: 1,
				baseId: target.baseId,
				...(target.baseContent ? { baseContent: target.baseContent } : {}),
			},
		);
		if (head.kind === "unreachable") return snapshotPending();
		if (
			head.kind !== "candidate" || head.snapshotId !== input.snapshot
			|| head.manifestSha256 !== input.manifestSha256
			|| checkpointFingerprint(head.attestation) !== checkpoint.attestationFingerprint
		) return await refused();
		let ended = await ending("recorded", {
			generation: 1,
			baseId: record.baseId,
			digest: checkpoint.digest,
			turn: checkpoint.turn,
			signerKeyId: checkpoint.signerKeyId,
			signerMachineId: machine.id,
			recordedAt: now,
			attestationFingerprint: checkpoint.attestationFingerprint,
			snapshotId: input.snapshot,
			manifestSha256: input.manifestSha256,
		});
		// Past its time by storage's clock, or its saved point's signer revoked: ended, not recorded.
		if (ended !== "recorded") return copyEndedAnswer(ended);
		return json({ generation: 1 });
	});
	/** A builder's report, as `/api/connector/base-build/result` takes it. */
	const builderReport = z.union([
		z.strictObject({
			lease: z.uuid(),
			attestation: z.unknown(),
			setup: z.union([
				z.strictObject({ ok: z.literal(true) }),
				z.strictObject({
					ok: z.literal(false),
					// Which step failed, by its number: never words from the machine.
					step: z.int().min(1).max(100),
					exitCode: z.int().min(1).max(255),
				}),
				z.strictObject({ ok: z.literal(false), timedOut: z.literal(true) }),
				// Why it couldn't be used, in Chopin's own words (`NOTICES["base-setup-unusable"]`).
				z.strictObject({
					ok: z.literal(false),
					unusable: z.enum(["invalid", "unsupported", "failed"]),
				}),
			]),
			contentId: z.string().regex(CONTENT_ID),
			rawSha256: z.string().regex(SHA256),
			compactSha256: z.string().regex(SHA256),
		}),
		z.strictObject({
			lease: z.uuid(),
			failed: z.literal(true),
			// Why, where it is one of Chopin's own: never words from the machine.
			reason: z.literal("too-large").optional(),
		}),
	]);
	/** A recorded base as a builder's report is answered with it. */
	let baseAnswer = (base: SnapshotBase) =>
		json({
			base: {
				id: base.id,
				kind: base.kind,
				contentId: base.contentId,
				rawSha256: base.rawSha256,
				compactSha256: base.compactSha256,
			},
		});
	/**
	 * A builder reports how its build ended: with its base, as its helper signed it (`base`), or
	 * having failed to make one (`failed`). A base is recorded once per builder lease, only while the
	 * builder still holds that lease with its machine's current token, only as its own registered
	 * helper key signed it for exactly what the lease builds, and only once its files are in the
	 * store. Its kind is the one the helper signed: the lease's first checkpoint, before setup, is a
	 * plain clone; its second, after, has the setup. Either way, the builder is spent. Where the
	 * repository's setup failed, and no base with its setup is current, each document that waited on
	 * the build is told so once. The same report again, after its base was recorded, is answered with
	 * that base.
	 */
	route("POST", "/api/connector/base-build/result", async request => {
		// Counted from its arrival, before anything held it, as a handover's hold does.
		let answerBy = arrivedAt(request) + BASE_REPORT_ANSWER_MS;
		let { machine, helperPublicKey } = await builderMachine(request);
		let report = builderReport.parse(await body(request, 32 * 1024));
		let found = await auth.storage.machines.builderLease(report.lease);
		let ended = () => fail("run-unknown", "This machine holds no such builder lease now.");
		if (!found || found.machineId !== machine.id) return ended();
		let lease = found;
		let refused = (why: string) => {
			console.error(
				`chopin: pool builder report refused machine=${machine.id} lease=${lease.id} reason=${why}`,
			);
			return fail("attestation-invalid", "Chopin couldn't accept this base.");
		};
		/** What its helper signed, and the kind its connector says, which must be the one signed. */
		let attested = (attestation: unknown, setup: { ok: boolean }) => {
			let signed;
			try {
				signed = attestedBase(attestation, helperPublicKey, lease, auth.clock().getTime());
			} catch (error) {
				if (error instanceof SignedObjectRefused || error instanceof BaseRefused) {
					return refused(error.message);
				}
				throw error;
			}
			if (signed.kind !== (setup.ok ? "blueprint" : "clone-only")) {
				return refused("its setup's outcome isn't the checkpoint its helper signed");
			}
			return signed;
		};
		/** Whether `recorded` is what this report, as its helper signed it, says: only then is it its answer. */
		let reports = (
			recorded: SnapshotBase,
			signed: Pick<SnapshotBase, "digest" | "kind" | "guestBase">,
			published: { contentId: string; rawSha256: string; compactSha256: string },
		) =>
			signed.digest === recorded.digest && signed.kind === recorded.kind
			&& signed.guestBase === recorded.guestBase && published.contentId === recorded.contentId
			&& published.rawSha256 === recorded.rawSha256
			&& published.compactSha256 === recorded.compactSha256;
		if (!("failed" in report)) {
			// The same report again, once its base is recorded: answered with what was.
			let recorded = await auth.storage.machines.base(lease.baseId);
			if (recorded) {
				if (!reports(recorded, attested(report.attestation, report.setup), report)) return ended();
				return baseAnswer(recorded);
			}
		}
		if (!await holdsBuilder(machine.id, lease)) return ended();
		await auth.machines.seen(machine);
		if ("failed" in report) {
			let failed = await connections.locked("pool", async () => {
				// Accepted in storage first, and only under the token that asked and a lease still open,
				// which spends the builder there: a token replaced meanwhile ends nothing, and once
				// spent, a replacement can't bring it back. A base too large to check is kept so with it.
				if (
					!await auth.storage.machines.endBuilder(
						options.lease(),
						lease.id,
						auth.clock(),
						machine.tokenHash,
						...report.reason ? [report.reason] as const : [],
					)
				) return undefined;
				// Too large, its build ends here, as one that recorded a base does, so its documents are told.
				let documents: string[] = [];
				if (report.reason) {
					let carried = baseBuilds!.carried(lease.id);
					documents = baseBuilds!.ended(lease.id, "none");
					if (carried !== undefined) {
						fulfilWanted(
							{ repositoryId: lease.repositoryId, os: lease.os, image: lease.image },
							carried,
						);
					}
				}
				await runnerEvent(machine.id, { type: "build-failed" });
				return documents;
			});
			if (!failed) return ended();
			if (report.reason) {
				let key = { repositoryId: lease.repositoryId, os: lease.os, image: lease.image };
				// Final only once a second pool VM says so too: one VM's word is retried, as any failure.
				let final = await auth.storage.machines.baseTooLarge(key, lease.commit).catch(error => {
					console.error("chopin: could not read whether a base was too large to check -", error);
					return false;
				});
				console.info(
					`chopin: pool base too large to check machine=${machine.id} lease=${lease.id} `
						+ `repository=${lease.repositoryId} commit=${lease.commit} os=${lease.os} `
						+ `image=${lease.image} final=${final}`,
				);
				if (final) {
					tellBaseTooLarge(key, lease.commit, failed);
				}
			}
			return new Response(null, { status: 204 });
		}
		let { digest, kind, guestBase } = attested(report.attestation, report.setup);
		let prefix = [lease.repositoryId, "_bases", lease.baseId];
		let store = options.snapshotStore!;
		// With snapshot encryption on, the builder's engine sealed the base under its repository's base
		// key: its descriptor in an envelope bound to its name, and its compact image in one, stored under
		// its keyed name and bound to its content. Both are opened here, the image read whole as it
		// arrives: a base not sealed so is one no Planner could read.
		let sealed: ObjectKeys | undefined;
		if (options.snapshotKeys) {
			let opened = await openBaseKey(options.snapshotKeys, lease.repositoryId);
			if (opened instanceof Response) return opened;
			sealed = objectKeys(opened.key);
		}
		/** Why the store doesn't hold what was reported, if it doesn't; `missing` where nothing is there. */
		let problem = await (async () => {
			let name = `bases/${report.contentId}.json`;
			let text: string | undefined;
			if (sealed) {
				let envelope = await store.readBytes(prefix, name, BASE_DESCRIPTOR_BYTES + ENVELOPE_BYTES);
				if (envelope === undefined) return "missing";
				text = openObject(name, envelope, sealed)?.toString("utf8");
				if (text === undefined) {
					return "its descriptor isn't sealed under its repository's base key";
				}
			} else {
				text = await store.read(prefix, name, BASE_DESCRIPTOR_BYTES);
				if (text === undefined) return "missing";
			}
			let compact = publishedBase(text, report, lease);
			if (typeof compact === "string") return compact;
			if (sealed) {
				let keys = sealed;
				let { key, bytes } = compact;
				// A read that can't finish in what is left of the time to answer is a store not reached, and
				// isn't started.
				let left = answerBy - performance.now();
				if (left <= 0) {
					throw new SnapshotStoreError(
						"The time to answer this report ran out before its base was read.",
					);
				}
				let opened = await store.readStreamed(
					prefix,
					storedName(key, keys),
					body => sealedDataObject(key, bytes, keys, body),
					left,
					// A builder that stopped waiting, as one that sends its report again does, stops the read.
					request.signal,
				);
				if (opened === undefined) return "missing";
				return opened
					? undefined
					: "its compact image isn't the one its descriptor names, sealed under its repository's base key";
			}
			let size = await store.size(prefix, compact.key);
			if (size === undefined) return "missing";
			return size === compact.bytes
				? undefined
				: "its compact image isn't the size its descriptor says";
		})().catch((error: unknown) => {
			if (!(error instanceof SnapshotStoreError)) throw error;
			console.error("chopin: could not read a base's files -", error.message);
			return "unreachable" as const;
		});
		if (problem === "unreachable") {
			return json({
				error: "snapshot-store-unavailable",
				message: "Chopin can't reach its snapshot store just now",
			}, 503);
		}
		if (problem === "missing") {
			fail("base-missing", "This base's files aren't in the snapshot store.");
		}
		if (problem) return refused(problem);
		let { recorded, documents } = await connections.locked("pool", async () => {
			if (!await holdsBuilder(machine.id, lease)) return ended();
			let now = auth.clock();
			let recorded = await auth.storage.machines.recordBase(
				options.lease(),
				{
					id: lease.baseId,
					builderLease: lease.id,
					repositoryId: lease.repositoryId,
					os: lease.os,
					image: lease.image,
					kind,
					digest,
					...(guestBase === undefined ? {} : { guestBase }),
					contentId: report.contentId,
					rawSha256: report.rawSha256,
					compactSha256: report.compactSha256,
					machineId: machine.id,
					keyId: lease.keyId,
					recordedAt: now,
				},
				now,
				machine.tokenHash,
			);
			if (recorded === "refused") return { recorded, documents: [] };
			let carried = baseBuilds!.carried(lease.id);
			let documents = baseBuilds!.ended(lease.id, "recorded");
			if (carried !== undefined) {
				fulfilWanted(
					{ repositoryId: lease.repositoryId, os: lease.os, image: lease.image },
					carried,
				);
			}
			await runnerEvent(machine.id, { type: "run-ended" });
			// Only the report that recorded it tells anyone; another for the same lease says what was.
			return { recorded, documents: recorded === "recorded" ? documents : [] };
		});
		if (recorded === "refused") {
			console.error(
				`chopin: pool builder report refused machine=${machine.id} lease=${lease.id} `
					+ "reason=its builder lease ended",
			);
			return ended();
		}
		// What storage holds is the answer, whichever report recorded it, if it is what this one says: a
		// report that came in beside another, and lost, is held to the same check as one sent again.
		let stored = await auth.storage.machines.base(lease.baseId);
		if (!stored || !reports(stored, { digest, kind, guestBase }, report)) return ended();
		console.info(
			`chopin: pool base ${recorded === "recorded" ? "recorded" : "already recorded"} `
				+ `machine=${machine.id} lease=${lease.id} base=${lease.baseId} `
				+ `content=${stored.contentId} kind=${stored.kind} repository=${lease.repositoryId} `
				+ `os=${lease.os} image=${lease.image}`,
		);
		let current = await auth.storage.machines.currentBase(
			lease.repositoryId,
			lease.os,
			lease.image,
		);
		if (!report.setup.ok && current?.kind === "clone-only") {
			let line = "timedOut" in report.setup
				? NOTICES["base-setup-timed-out"]()
				: "unusable" in report.setup
				? NOTICES["base-setup-unusable"](report.setup.unusable)
				: NOTICES["base-setup-failed"](report.setup.step, report.setup.exitCode);
			for (let documentId of documents) options.plannerNotice?.(documentId, line);
		}
		return baseAnswer(stored);
	});
	/**
	 * The server's pool as the Runners page shows it to a signed-in person: nothing more, as no
	 * person has a machine of their own here.
	 */
	route("GET", "/api/connector/machines", async request => {
		let session = await auth.sessions.authenticate(request);
		if (!session) fail("authentication-required");
		// The server's pool, where operators run one: the size its runners are made at, which only an
		// operator changes, and what runs and waits there now per OS, with the sizes its connected VMs
		// were made at.
		if (!auth.config.operators?.size) return json({});
		let pool = await auth.storage.machines.pool();
		return json({
			pool: {
				sizes: await poolSizes(),
				...await isOperator(session.user.id) ? { operator: true } : {},
				counts: poolCounts(pool)
					.filter(count => count.os !== "none")
					.map(({ os, runners, spares, waiting }) => ({
						os,
						runners,
						spares,
						waiting,
						made: poolMade(pool, os),
					})),
				// Whether the pool starts Planners now, or waits to try again (`startBreaker`), each OS's.
				...breakerViews(),
			},
		});
	});
	/**
	 * What runs on a pool machine: the builds holding its slots or waiting for one (with their place
	 * in line), the investigations bound to it, and the documents whose Planner it runs. Never whom
	 * for.
	 */
	async function workOn(
		machineId: string,
		active: readonly StoredInvestigation[],
	): Promise<MachineWork[]> {
		let found: MachineWork[] = [];
		let newest = connections.newest(machineId);
		let line = newest ? connections.queued(newest.id) : [];
		let builds = await options.implementations?.()?.going(machineId).catch(() => []) ?? [];
		for (let build of builds) {
			let place = line.indexOf(build.id);
			found.push({ kind: "build", ...(place >= 0 ? { waiting: place + 1 } : {}) });
		}
		let live = new Set(connections.machine(machineId).map(value => value.id));
		let investigations = active.filter(item =>
			!!item.connectionId && live.has(item.connectionId) && !item.spike
			&& ["queued", "running", "publishing"].includes(item.state)
		).sort((a, b) => a.createdAt - b.createdAt);
		let waiting = investigations.filter(item => item.state === "queued");
		for (let item of investigations) {
			found.push({
				kind: "investigation",
				...(item.state === "queued" ? { waiting: waiting.indexOf(item) + 1 } : {}),
			});
		}
		for (let _documentId of dispatched.get(machineId)?.keys() ?? []) {
			found.push({ kind: "planner" });
		}
		return found;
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
			if (token.startsWith(POOL_STATUS_PREFIX) || token.startsWith(POOL_SCALER_PREFIX)) {
				fail(
					"operator-required",
					"A pool status or scaler token can't do this: use an operator's GitHub token, or sign in as one.",
				);
			}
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
		if (!operators.some(user => user.id === who.id)) {
			fail(
				"operator-required",
				"Only the pool's operators can do this: the people CHOPIN_OPERATORS names.",
			);
		}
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
		if (token.startsWith(POOL_SCALER_PREFIX)) {
			fail(
				"operator-required",
				"A pool scaler token can't read this: use a pool status token, or an operator's GitHub token or sign-in.",
			);
		}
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
		let { label, ttlMinutes } = fit(
			z.object({
				label: machineLabel,
				ttlMinutes: z.number().int().min(1).max(60).optional(),
			}).strict(),
			await body(request),
		);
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
		let { name } = fit(
			z.object({ name: z.string().trim().min(1).max(100) }).strict(),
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
		let { name } = fit(
			z.object({ name: z.string().trim().min(1).max(100) }).strict(),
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
		let who = await scalerOrOperator(request);
		let schema = z.strictObject({ resourceId: z.string().min(1).max(1024) });
		let asked = await body(request);
		let windowsMode = !!auth.config.snapshotImages;
		let parsed = fit(
			windowsMode ? schema.extend({ os: z.enum(["windows", "linux"]).optional() }) : schema,
			asked,
		);
		let vm = virtualMachine(parsed.resourceId);
		if (!vm) fail("invalid-request", NOT_A_VM);
		if (windowsMode) {
			if (who.kind !== "scaler") {
				fail("scaler-required", "Use the scaler's bearer token to fence a Windows VM by name.");
			}
			let config = auth.config.poolAttestation;
			if (!("os" in parsed) || parsed.os !== "windows" || !config || !windowsPoolVm(config, vm)) {
				fail(
					"snapshot-uuid-required",
					"Name fences require os:windows and a configured Windows pool resource. Fence Linux VMs by UUID with DELETE /api/pool/attestations/mappings.",
				);
			}
		}
		let fenced = await auth.storage.machines.fenceResource(
			vm.resourceId,
			auth.clock(),
			!!auth.config.snapshotImages,
		);
		if (fenced.uuidRequired) {
			fail(
				"snapshot-uuid-required",
				"Fence Linux pool VMs by UUID with DELETE /api/pool/attestations/mappings.",
			);
		}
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
		await readPoolRunners();
		let [machines, active] = await Promise.all([
			auth.storage.machines.pool(),
			service.store.active(),
		]);
		return json(
			await Promise.all(machines.map(async machine => {
				let live = connections.machine(machine.id);
				let newest = connections.newest(machine.id);
				let work = await workOn(machine.id, active);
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
					// Its Planner holds files it hasn't saved: why it isn't released, or, closing, isn't spent.
					...plannerUnsaved(runnerOf(machine.id)) ? { unsavedPlanner: true } : {},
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
	/**
	 * The work storage records on a live pool machine, as an operator's inventory names it
	 * (`PoolWork`): what a conditional revoke checks, by `workHash`, and ends.
	 */
	route("GET", "/api/pool/machines/:id/work", async (request, params) => {
		await operator(request);
		let work = await auth.storage.machines.poolWork(params.id);
		if (!work) fail("not-found");
		return json({ work: work.work, workHash: work.workHash });
	});
	/**
	 * What each document's saved Planner files take in the snapshot store, as its last collection
	 * found them, the largest first, and their total: for operators to see what saved files cost.
	 */
	route("GET", "/api/pool/snapshot-storage", async request => {
		await poolReader(request);
		let documents = await auth.storage.machines.snapshotUsage();
		// With encryption on: the documents the last cleanup kept whole, as it couldn't read them.
		let unreadable = options.snapshotStore?.unreadable();
		return json({
			store: options.snapshotStore ? "on" : "off",
			...(unreadable
				? {
					unreadable: {
						keyUnavailable: unreadable.keyUnavailable,
						unopened: unreadable.unopened,
						measuredAt: new Date(unreadable.measuredAt).toISOString(),
					},
				}
				: {}),
			bytes: documents.reduce((sum, usage) => sum + usage.bytes, 0),
			documents: documents.map(({ document, repositoryId, bytes, objects, measuredAt }) => ({
				document,
				repository: repositoryId,
				bytes,
				objects,
				...(measuredAt ? { measuredAt: measuredAt.toISOString() } : {}),
			})),
		});
	});
	/** An operator revokes a pool machine: its connection ends and its token is refused from then on. */
	route("POST", "/api/pool/machines/:id/revoke", async (request, params) => {
		await operator(request);
		let { expectWorkHash } = fit(
			z.object({ expectWorkHash: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict(),
			await body(request),
		);
		let machine = await auth.storage.machines.get(params.id);
		if (!machine || machine.owner.kind !== "pool") fail("not-found");
		// With the work the operator saw (`GET …/work`): revoked only while it is still that, read in
		// the transaction that revokes it, which also answers what the revoke ended (`ended`). One
		// already revoked is answered as a revoke without it is: this one ended nothing.
		let checked: PoolWork & { cutoff?: MachineCutoffError } | undefined;
		if (expectWorkHash !== undefined) {
			let answer = await revokePoolMachineIfWork(
				machine.id,
				expectWorkHash,
				!!auth.config.snapshotImages,
			);
			if (answer.revoked) checked = answer;
			else if (answer.reason === "work-changed") {
				return json({
					error: "work-changed",
					message:
						"This pool machine's work isn't what you checked, so nothing was revoked. Read its work again (GET /api/pool/machines/:id/work), check it, and revoke it with the new workHash.",
					work: answer.work,
					workHash: answer.workHash,
				}, 409);
			}
		}
		if (!checked && auth.config.snapshotImages) {
			await auth.storage.machines.revokeSnapshotSigner(options.lease(), machine.id, auth.clock());
		}
		let revoked = checked
			? checked.cutoff ?? true
			: await revokePoolMachine(machine.id).catch((error: unknown) => {
				if (error instanceof MachineCutoffError) return error;
				throw error;
			});
		if (!revoked) fail("not-found");
		let listed = checked ? { work: checked.work, ended: checked.ended } : {};
		try {
			await disconnectMachine(machine.id);
			// Its runner, if it is one, is gone: spent once what ran there is ended, and its document
			// leases nothing else meanwhile.
			await poolMachineLost(machine.id, "revoked");
		} catch (error) {
			if (!checked) throw error;
			// Revoked already: what that ended is said now, as a repeat, ending nothing, lists none.
			console.error(`chopin: ending what ran on revoked pool machine ${machine.id} failed:`, error);
			let unfinished = json({
				error: "unavailable",
				message:
					"The pool machine is revoked, but Chopin couldn't finish ending what ran there yet. Keep this answer's work and ended, then revoke it again to finish: that ends nothing more and lists nothing.",
				...listed,
			}, 503);
			unfinished.headers.set("retry-after", "5");
			return unfinished;
		}
		if (revoked instanceof MachineCutoffError) {
			return cutoffIncomplete(revoked, "revoke it again", listed);
		}
		return json({ revoked: true, ...listed });
	});
	/**
	 * What a pool machine holds now: the launches the pool admitted to it, the builds holding or
	 * waiting for its slots, the Planners it was told to run, and the investigations bound to it,
	 * from `active` where its caller read them already.
	 */
	async function poolHeld(machineId: string, active?: readonly StoredInvestigation[]) {
		let live = new Set(connections.machine(machineId).map(value => value.id));
		let investigations =
			(active ?? await service.store.active()).filter(item =>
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
	 * item admission takes first, `PoolQueue.admissionOrder`): none open for them (no live runner, or
	 * a closing one). Each with that item, its OS, and what a spare needs to take it: the document's
	 * needs, its OS (the pool's default where it names none) and the pool's size for it.
	 */
	function runnerWaits() {
		let now = monotonic();
		let found = new Map<string, { item: PoolItem; os: RunnerOs; needs: string[] }>();
		// The OSes whose half-open start breaker already has a Planner asking for a VM as its one try.
		let trying = new Set<RunnerOs>();
		for (let item of poolQueue.admissionOrder()) {
			if (found.has(item.documentId)) continue;
			let open = liveRunner(runnerKey(item.documentId, item.userId));
			if (open && !closing(open)) continue;
			// A Planner whose person isn't signed in asks for none, nor is the start breaker's try: it
			// can't start until they are back. Nor does a wake typing started that may take no runner.
			if (
				item.kind === "planner" && (
					!plannerRequests.has(item.documentId) || !auth.sessions.signedIn(item.userId)
					|| typingWakeSpent(item.documentId, now)
				)
			) continue;
			// A Planner the start breaker holds back asks for no VM: while it is open, none does, and
			// once it is half-open, only one, the first in line, until one tries.
			let os = osOf(item.needs);
			if (item.kind === "planner" && startBreakers[os].phase !== "closed") {
				if (!plannerLeasable(item.documentId, os) || trying.has(os)) continue;
				trying.add(os);
			}
			let needs = [...needsOnPool(item.needs), sizeLabel(poolCores[os])].toSorted();
			found.set(item.documentId, { item, os, needs });
		}
		return [...found.values()];
	}
	/** Pool machines whose labels don't say what they are, already logged as a deploy error. */
	let osless = new Set<string>();
	/** Pool machines that name no one pool image while Chopin builds bases, already logged. */
	let imageless = new Set<string>();
	/**
	 * Logs once, as its deploy's error, a pool machine that names no pool image, or more than one
	 * (`poolImage`), while Chopin builds bases: it builds none, and its Planners start from a plain
	 * clone. The log says what is wrong with its labels and where to fix them.
	 */
	function saysImage(machine: StoredMachine, capabilities: readonly string[] | undefined) {
		if (!baseBuilds || poolImage(capabilities) !== undefined || imageless.has(machine.id)) return;
		imageless.add(machine.id);
		let count = (capabilities ?? []).filter(value => value.startsWith("image:")).length;
		console.error(
			`chopin: pool machine ${machine.label} (${machine.id}) `
				+ (count
					? `reports ${count} \`image:\` labels, so it builds no repository base and its Planners`
						+ " start from a plain clone. Keep only its pool image's own label,"
						+ " `--capability image:VERSION` in the `chopin init` that builds the image, where"
						+ " VERSION is the image's version, and remove the others."
					: "reports no `image:` label, so it builds no repository base and its Planners start"
						+ " from a plain clone. Add `--capability image:VERSION` to the `chopin init` that"
						+ " builds its pool image, where VERSION is the image's version."),
		);
	}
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
		return found.labels;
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
			else if (
				machine.lease || machine.builder || runnerDocument(runnerOf(machine.id))
				|| builderOf(runnerOf(machine.id)) !== undefined
			) count.runners++;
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
	 * The sizes an OS's connected pool VMs that aren't spent were made at, in cores, each with how
	 * many, largest first. A size an operator sets reaches only VMs the next pool deploy makes, so
	 * these may differ from it until then.
	 */
	function poolMade(machines: readonly StoredMachine[], os: "linux" | "windows" | "none") {
		let made = new Map<number, number>();
		for (let machine of machines) {
			if (poolOs(machine) !== os || machine.spentAt || spentMachine(machine.id)) continue;
			if (!connections.machine(machine.id).length) continue;
			let size = machine.capabilities?.find(value => value.startsWith("size:"));
			let cores = Number(size?.slice("size:".length));
			if (Number.isInteger(cores) && cores > 0) made.set(cores, (made.get(cores) ?? 0) + 1);
		}
		return [...made].toSorted(([a], [b]) => b - a).map(([cores, count]) => ({
			cores,
			machines: count,
		}));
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
	/**
	 * The pool scaler says a pool machine's VM is gone, once Azure confirmed it: kept once, on storage's
	 * clock, for a machine already retired or spent, and answered alike when said again. What the VM
	 * held is known erased only from then. A machine neither retired nor spent is refused
	 * (`409 machine-not-retired`): its scaler retires it first.
	 */
	route("POST", "/api/pool/machines/:id/deleted", async (request, params) => {
		if ((await scalerOrOperator(request)).kind !== "scaler") {
			fail("scaler-required", "Only the pool scaler says that a pool machine's VM is gone.");
		}
		fit(z.object({}).strict(), await body(request));
		// The scaler's token is read again in the write itself: one revoked meanwhile records nothing.
		let said = await auth.storage.machines.markMachineDeleted(
			options.lease(),
			params.id,
			auth.clock(),
			sha256(bearer(request)),
		);
		if (said === "unauthorized") fail("authentication-required");
		// A code of its own, which a Chopin without this route never answers.
		if (!said) fail("pool-machine-not-found", "This Chopin has no pool machine with that ID.");
		if (said === "not-retired") {
			fail(
				"machine-not-retired",
				"This pool machine is neither retired nor spent, so its VM can't be gone. Retire it first.",
			);
		}
		return new Response(null, { status: 204 });
	});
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
			let again = await revokePoolMachine(machine.id).catch(cutoff);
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
				let revoked = await revokePoolMachine(params.id).catch(cutoff);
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
	 * Settle the pool for a reader, waiting `POOL_READ_SETTLE_MS` at most: past that, the reader
	 * answers from what the server knows then, and the settle goes on. The settle it waits for began
	 * after it asked, as it joins only one that hasn't begun (`settleAfterAsked`). A settle that fails
	 * within the wait fails the reader, as before.
	 */
	async function settleForReaders() {
		let settle = settleAfterAsked();
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			settle,
			new Promise<void>(resolve => timer = setTimeout(resolve, POOL_READ_SETTLE_MS)),
		]).finally(() => clearTimeout(timer));
	}
	/**
	 * What the pool needs, for its scaler: each pool machine's state, room and what it holds, and
	 * the launches waiting that no connected machine can take now, grouped by what they need, with
	 * why. Never whom anything runs for.
	 */
	route("GET", "/api/pool/demand", async request => {
		let token = bearer(request);
		if (token.startsWith(POOL_STATUS_PREFIX)) await poolReader(request);
		else await scalerOrOperator(request);
		await settleForReaders();
		let now = auth.clock().getTime();
		let [machines, active] = await Promise.all([
			auth.storage.machines.pool(),
			service.store.active(),
		]);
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
			let running = await poolHeld(machine.id, active);
			let spent = spentMachine(machine.id) || !!machine.spentAt;
			// A builder is leased too, for its one base build, and never a spare again.
			let builder = builderOf(runnerOf(machine.id)) !== undefined || !!machine.builder;
			let leased = !!runnerDocument(runnerOf(machine.id)) || !!machine.lease || builder;
			// Why its runner closed (`runnerCloseWhy`): a Planner that never attached is "start-deadline",
			// which the pool's scaler waits out before it adds a VM.
			let closeWhy = runnerCloseWhy(runnerOf(machine.id));
			return {
				id: machine.id,
				label: machine.label,
				...(machine.resourceId ? { resourceId: machine.resourceId } : {}),
				connected,
				draining,
				leased,
				...builder ? { builder: true } : {},
				closing: leased && !spent && closing(machine.id),
				spent,
				...(closeWhy ? { closeWhy } : {}),
				// Its Planner holds files it hasn't saved: why it isn't released, or, closing, isn't spent.
				...plannerUnsaved(runnerOf(machine.id)) ? { unsavedPlanner: true } : {},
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
				&& snapshotPlacementAllows(machine.id, machine.capabilities, item.documentId)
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
		// Each base build waiting for a builder of its OS and pool image, while a machine of that
		// image is still in the pool, as a document waits for a runner: one a spare takes now needs no
		// VM. One of an image the pool no longer runs waits for none it could get.
		for (let wait of baseBuilds?.waiting() ?? []) {
			let { os, image } = wait.key;
			if (
				!machines.some(machine =>
					unspent(machine) && poolOs(machine) === os && poolImage(machine.capabilities) === image
				)
			) continue;
			let needs = [...needsOnPool([`os:${os}`]), sizeLabel(poolCores[os])].toSorted();
			let capable = shown.filter(machine =>
				machine.spare && !taken.has(machine.id) && !lacking(machine.capabilities, needs).length
			);
			let builder = machines.find(machine =>
				capable.some(value => value.id === machine.id) && buildsFor(machine, wait.key)
			);
			if (builder) {
				taken.add(builder.id);
				continue;
			}
			let reason = capable.length ? "no-room" as const : "no-capable-connected" as const;
			let key = `${needs.join(",")}\n${reason}`;
			let group = groups.get(key) ?? { needs, count: 0, oldestWaitMs: 0, reason };
			group.count++;
			group.oldestWaitMs = Math.max(group.oldestWaitMs, baseBuilds!.waitedMs(wait));
			groups.set(key, group);
		}
		return json({
			at: now,
			machines: shown.map(({ spare: _, ...machine }) => machine),
			unplaceable: [...groups.values()],
			queued: poolQueue.waiting().length,
			sizes: { ...poolCores },
			counts: poolCounts(machines),
			...breakerViews(),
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
		let asked = fit(
			z.object({
				linux: z.literal(RUNNER_CORES.linux).optional(),
				windows: z.literal(RUNNER_CORES.windows).optional(),
			}).strict(),
			await body(request),
		);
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
	/**
	 * An operator's one lever after fixing what kept Planners from starting: the pool's start breaker
	 * closes, so Planners take runners again at once, and every document's start stall
	 * (`forgetStart`) is cleared. A stalled document with messages waiting in its Chat's line
	 * for its Planner is asked for again at once, for whoever sent the first, so nobody has to send
	 * again; any other is placed again once it is used.
	 */
	/**
	 * An operator's one plain line, posted once in the Chat of each listed document that is neither
	 * archived nor gone (`skipped`), as before a change to the pool that loses something of theirs.
	 * Asked again with the same `id`, a document already told is told nothing new.
	 */
	route("POST", "/api/pool/notices", async request => {
		let who = await operator(request);
		let post = options.operatorNotice;
		if (!post) fail("not-found");
		let { id, text, documents } = fit(
			z.object({
				id: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/),
				text: z.string().trim().min(1).max(500),
				documents: z.array(z.string().min(1).max(128)).min(1).max(500),
			}).strict(),
			await body(request),
		);
		let told: Record<string, "posted" | "skipped"> = {};
		for (let documentId of new Set(documents)) {
			let channel = await auth.storage.channels.get(documentId);
			if (!channel || channel.archivedAt) {
				told[documentId] = "skipped";
				continue;
			}
			let outcome = await post(documentId, { id: `operator:${id}:${documentId}`, text });
			told[documentId] = outcome === "skipped" ? "skipped" : "posted";
		}
		console.info(
			`chopin: ${who.login} posted notice ${id} in ${
				Object.values(told).filter(said => said === "posted").length
			} documents' Chat`,
		);
		return json({ documents: told });
	});
	route("POST", "/api/pool/start-breaker/reset", async request => {
		let who = await operator(request);
		let stalled = await connections.locked("pool", async () => {
			breakerStep({ type: "reset" });
			let stalled = [...starts].filter(([, start]) => start.stalledAt !== undefined)
				.map(([documentId]) => documentId);
			for (let documentId of stalled) resetAsks.add(documentId);
			// Every document's start starts over, not only the stalled ones': the fault is fixed.
			for (
				let documentId of new Set([
					...starts.keys(),
					...startFailures.keys(),
					...startTrails.keys(),
				])
			) forgetStart(documentId);
			return stalled;
		});
		let asked = 0;
		for (let documentId of resetAsks) {
			// Taken first, so a reset sent again meanwhile doesn't ask for it twice.
			if (!resetAsks.delete(documentId)) continue;
			try {
				let [waiting] = await auth.storage.chatQueue.list(documentId);
				if (waiting) {
					await plannerAsked(documentId, "chat-retry", waiting.userId);
					asked++;
				}
			} catch (error) {
				resetAsks.add(documentId);
				throw error;
			}
			options.plannerStatus?.(documentId);
			options.runnerChanged?.(documentId);
		}
		console.info(
			`chopin: ${who.login} reset the pool's start breaker, clearing ${stalled.length} `
				+ `documents' start stalls and asking again for the ${asked} with messages waiting`,
		);
		return json(breakerViews());
	});
	/**
	 * An operator signs a person out everywhere, by their GitHub login: every Chopin sign-in of theirs
	 * ends at once, signed out of in a browser or not, with every Planner and launch resting on them.
	 */
	route("POST", "/api/operators/people/:login/sign-out-everywhere", async (request, params) => {
		let who = await operator(request);
		fit(z.object({}).strict(), await body(request));
		let [person] = await auth.storage.users.byLogins([params.login]);
		if (!person) fail("not-found");
		let ended = await auth.sessions.signOutEverywhere(person.id);
		console.info(
			`chopin: ${who.login} signed @${person.login} out everywhere, ending ${ended} sign-in(s)`,
		);
		return json({ signedOut: person.login, ended });
	});
	/** An operator sets how many Planners and runs one person may have at once on the pool. */
	route("PUT", "/api/pool/caps/:userId", async (request, params) => {
		await operator(request);
		let caps = fit(
			z.object({
				planners: z.number().int().min(0).max(100),
				runs: z.number().int().min(0).max(100),
			}).strict(),
			await body(request),
		);
		if (!await auth.storage.users.get(params.userId)) fail("not-found");
		await auth.storage.pool.setCaps({ userId: params.userId, ...caps });
		poolCaps.set(params.userId, caps);
		return json(caps);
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
	 * The saved points of a document's Planner: each generation its current chain recorded, oldest
	 * first, when it was saved, the turn it was saved after, and the saved point it restored where it
	 * was a restore; `latest` is the newest, and `restoring` the one a person asked to restore that the
	 * Planner's next wake restores.
	 */
	route("GET", "/api/channels/:channelId/agent/saved-points", async (request, params) => {
		let { channel } = await access(
			await auth.sessions.authenticate(request),
			params.channelId,
			false,
		);
		if (!options.snapshotStore || !auth.config.snapshotImages) {
			fail("snapshot-images-off", SAVED_POINTS_OFF);
		}
		let found = await auth.storage.machines.snapshotGenerations(channel.id);
		if (!found) fail("not-found");
		let restoring = await auth.storage.machines.editSnapshots(
			options.lease(),
			channel.id,
			undefined,
			view => ({
				result: view.state?.chain === view.chain
					? view.state.rollback?.record.generation
					: undefined,
			}),
		);
		return json({
			savedPoints: found.generations.map(saved => ({
				generation: saved.generation,
				savedAt: new Date(saved.recordedAt).toISOString(),
				turn: saved.turn,
				...(saved.aliasedFrom === undefined ? {} : { restoredFrom: saved.aliasedFrom }),
			})),
			...(found.generations.length ? { latest: found.generations.at(-1)!.generation } : {}),
			...(restoring === undefined ? {} : { restoring }),
		});
	});
	/**
	 * A writer restores a document's Planner to one of its saved points (`generation`, from
	 * `GET .../agent/saved-points`). Its runner is let go the usual way, saving its latest files
	 * first, so every later saved point stays too; the Planner's next wake, from a message or a build,
	 * restores it and records it as the newest saved point. Nothing is leased for it. Answers `202`
	 * with `{ restoring }`, or `200` with `{ latest }` where it is the latest saved point already (which
	 * withdraws a restore that waited). Refused while the Planner is in a turn (`409 planner-busy`).
	 */
	route("POST", "/api/channels/:channelId/agent/rollback", async (request, params) => {
		let { channel } = await access(
			await auth.sessions.authenticate(request),
			params.channelId,
			true,
		);
		if (!options.snapshotStore || !auth.config.snapshotImages) {
			fail("snapshot-images-off", SAVED_POINTS_OFF);
		}
		let { generation } = fit(
			z.object({ generation: z.number().int().min(1) }).strict(),
			await body(request),
		);
		if (options.attachments?.()?.busy(channel.id)) {
			return json({
				error: "planner-busy",
				message:
					"The Planner is in a turn. Wait for it to finish, or stop it, then restore the saved point.",
			}, 409);
		}
		let found = await auth.storage.machines.snapshotGenerations(channel.id);
		let target = found?.generations.find(saved => saved.generation === generation);
		let unknown = () =>
			json({
				error: "saved-point-not-found",
				message:
					`This document's Planner has no saved point ${generation}. List them with GET /api/channels/${channel.id}/agent/saved-points.`,
			}, 404);
		if (!found || !target) return unknown();
		let asked = await auth.storage.machines.editSnapshots(
			options.lease(),
			channel.id,
			undefined,
			view => requestRollback(view, found.chain, target),
		);
		if (asked === "current") return json({ latest: generation });
		if (asked === "busy") {
			let busy = json({
				error: "saved-points-busy",
				message:
					"Chopin is settling this Planner's saved files: a lost machine's last save, or a cleanup of the snapshot store. Ask again shortly.",
			}, 409);
			busy.headers.set("retry-after", "30");
			return busy;
		}
		if (asked !== "requested") return unknown();
		// Its runner goes the usual way: its latest files saved first, then let go.
		await connections.locked("pool", async () => {
			for (let [runner, state] of Array.from(runnerStates ?? [])) {
				if (runnerDocument(state) !== channel.id) continue;
				await runnerEvent(runner, { type: "unused" });
				await runnerEvent(runner, { type: "tick" });
			}
		});
		return json({ restoring: generation }, 202);
	});
	/** A fork this Chopin can't start now: why, and what changes it. */
	function forkUnavailable(message: string) {
		return json({ error: "fork-unavailable", message }, 409);
	}
	function savedPointNotFound(document: string, generation: number) {
		return json({
			error: "saved-point-not-found",
			message:
				`That document's Planner has no saved point ${generation}. List them with GET /api/channels/${document}/agent/saved-points.`,
		}, 404);
	}
	/** Whether an unrevoked, unspent pool machine of the copier set says its engine forks. */
	async function copierReady() {
		for (let machine of await auth.storage.machines.pool()) {
			if (
				!machine.spentAt && machine.capabilities?.includes(SNAPSHOT_FORK_CAPABILITY)
				&& await isCopier(machine)
			) return true;
		}
		return false;
	}
	/**
	 * Whether `machine` is of the copier set (POOL_COPIER_SCALE_SET): the scale set the pool scaler
	 * said, from Azure Resource Manager, the VM it paired as belongs to (`poolVmScaleSet`). Never by a
	 * VM's name or the `role:copier` label its connector reports. None where no copier set is
	 * configured.
	 */
	async function isCopier(machine: Pick<StoredMachine, "id">) {
		let set = auth.config.poolAttestation?.copierSet;
		return !!set && (await auth.storage.machines.poolVmScaleSet(machine.id)) === set;
	}
	/**
	 * Whether a pool machine that can still take work, unrevoked and unspent, says its snapshot engine
	 * forks.
	 */
	async function forkCapable() {
		return (await auth.storage.machines.pool()).some(machine =>
			!machine.spentAt && machine.capabilities?.includes(SNAPSHOT_FORK_CAPABILITY)
		);
	}
	/** Why a fork of another document's saved point can't start on this deployment, or none. */
	async function forkBlocked(source: ChannelRecord): Promise<string | undefined> {
		// No key of a document is ever opened for another's Planner: a sealed saved point is copied by a
		// copier, a pool machine of the copier set that boots no guest, and none is there.
		if (options.snapshotKeys && !auth.config.poolAttestation?.copierSet) {
			return "Chopin can't start a document from a saved point while snapshot encryption is on and this Chopin has no copier set: its operator sets POOL_COPIER_SCALE_SET to the scale set whose machines copy sealed saved points.";
		}
		if (options.snapshotKeys && !(await copierReady())) {
			return "Chopin can't start a document from a saved point while snapshot encryption is on and the pool has no copier: a machine of its copier set copies sealed saved points. Its operator adds the copier set.";
		}
		if (osOf(source.needs) === "windows") {
			return "Chopin can't start a document from a Windows document's saved point yet.";
		}
		// Files sealed otherwise than encryption is now can't be read, by a fork or by their own.
		let sealed = await auth.storage.machines.editSnapshots(
			options.lease(),
			source.id,
			undefined,
			view => ({ result: view.state?.chain === view.chain && !!view.state.sealed }),
		);
		if (!!sealed !== !!options.snapshotKeys) {
			return sealed
				? "Chopin can't start a document from that saved point: its files were saved with snapshot encryption on, which is off now."
				: "Chopin can't start a document from that saved point: its files were saved before snapshot encryption was turned on.";
		}
		return undefined;
	}
	/**
	 * Whether a writer may start a new document of `repositoryId` from saved point `generation` of
	 * `source`, asked before the document is made: none where they may, else the answer. A fork
	 * reads only its disk, so the new document's Planner starts its programs afresh; it is taken only
	 * where it can run: snapshot images on and not encrypted, a Linux source, and a pool machine whose
	 * engine forks.
	 */
	async function forkRefusal(
		source: string,
		generation: number,
		repositoryId: string,
	): Promise<Response | undefined> {
		if (!options.snapshotStore || !auth.config.snapshotImages) {
			return json({ error: "snapshot-images-off", message: SAVED_POINTS_OFF }, 404);
		}
		let from = await auth.storage.channels.get(source);
		if (!from || from.repositoryId !== repositoryId) {
			return json({
				error: "fork-source-not-found",
				message:
					"No document of this repository has that ID. A fork starts from a document of its own repository.",
			}, 404);
		}
		let blocked = await forkBlocked(from);
		if (blocked) return forkUnavailable(blocked);
		if (!(await forkCapable())) {
			return forkUnavailable(
				"This deployment's snapshot engine can't start a document from a saved point yet: no pool machine says it can. Its operator updates the pool machines' image.",
			);
		}
		let found = await auth.storage.machines.snapshotGenerations(source);
		if (!found?.generations.some(saved => saved.generation === generation)) {
			return savedPointNotFound(source, generation);
		}
		return undefined;
	}
	/**
	 * Keeps on new document `document`, which no Planner has started, that its Planner starts from
	 * saved point `generation` of `source`: none once kept, else the answer.
	 */
	async function startFork(
		document: string,
		source: string,
		generation: number,
		by: string,
	): Promise<Response | undefined> {
		// With encryption on, the fork's own files are sealed, and a copier makes its first generation.
		let started = await auth.storage.machines.startFork(
			options.lease(),
			document,
			source,
			generation,
			{ by, sealed: !!options.snapshotKeys },
		);
		if (started === "forked") return undefined;
		if (started === "busy") {
			let busy = json({
				error: "saved-points-busy",
				message: "Chopin is settling that document's saved files. Ask again shortly.",
			}, 409);
			busy.headers.set("retry-after", "30");
			return busy;
		}
		return savedPointNotFound(source, generation);
	}
	/**
	 * Why a fork's first wake can't go ahead on `machine`: `unsupported` where its engine can't fork,
	 * so the Planner waits for a machine that can; a reason where none can, which a Planner reset ends.
	 * None where it may. The source is read again here: a fork waits on a document of its own
	 * repository that still exists.
	 */
	async function forkWakeRefusal(
		machine: StoredMachine,
		channel: ChannelRecord,
		source: string,
	): Promise<string | undefined> {
		let from = await auth.storage.channels.get(source);
		if (!from || from.repositoryId !== channel.repositoryId) {
			return "The document this one was started from is gone, so its Planner can't start from that saved point. Reset the Planner to start again from the repository's base.";
		}
		let blocked = await forkBlocked(from);
		if (blocked) return `${blocked} Reset the Planner to start again from the repository's base.`;
		if (machine.capabilities?.includes(SNAPSHOT_FORK_CAPABILITY)) return undefined;
		// None can now, as after the pool went back to an older image: said, never waited on in silence.
		if (!(await forkCapable())) {
			return "No pool machine can start this Planner from the saved point it was made from now. Ask your Chopin operator to update the pool machines' image, or reset the Planner to start again from the repository's base.";
		}
		return "unsupported";
	}
	/**
	 * A writer sets the capability labels a document needs of a machine that takes a teammate's or
	 * pool launch of it, such as os:windows or tool:cuda; an empty list needs none. With `{ os }`
	 * instead, as the composer's OS menu sends, only its OS changes and the rest are kept. Once its
	 * Planner has started its OS is fixed: another is refused, `409 os-fixed` (`setNeeds`).
	 */
	route("PUT", "/api/documents/:id/needs", async (request, params) => {
		let { channel } = await access(await auth.sessions.authenticate(request), params.id, true);
		let asked = fit(
			z.union([
				z.object({ needs: z.array(z.string().max(100)).max(64) }).strict(),
				z.object({ os: z.enum(["linux", "windows"]) }).strict(),
			]),
			await body(request),
		);
		let set = await setNeeds(
			channel,
			"needs" in asked ? asked.needs : withOs(channel.needs ?? [], asked.os),
		);
		if (set.kind === "os-fixed") return json({ error: set.message, code: "os-fixed" }, 409);
		return json({ needs: set.channel.needs ?? [] });
	});
	/**
	 * A document's needs replaced by what was `asked`, as every way of setting them does: its OS kept
	 * once it is fixed, and another refused (`os-fixed`). What of it the pool holds hears the change.
	 */
	async function setNeeds(channel: ChannelRecord, asked: readonly string[]) {
		let set = await setDocumentNeeds(
			auth.storage.channels,
			channel,
			asked,
			options.poolDefaultNeeds,
		);
		if (set.kind === "set" && set.changed) await needsChanged(set.channel);
		return set;
	}
	/**
	 * A document's Planner starts (its first message to it, or its first turn, `runnerTurnStart`):
	 * its OS is fixed on the one it runs on now, named in its needs, so a change of the pool's default
	 * moves it nowhere either. Only a new Planner runs on another. Its people hear it
	 * (`session:runner`). A child's Planner is its root's.
	 */
	async function fixOs(documentId: string): Promise<void> {
		let channel = await auth.storage.channels.get(documentId);
		if (channel?.parentChannelId) {
			channel = await auth.storage.channels.get(channel.parentChannelId);
		}
		if (!channel || channel.osFixed) return;
		let fixed = await auth.storage.channels.fixOs({
			id: channel.id,
			fallback: options.poolDefaultNeeds ?? POOL_DEFAULT_NEEDS,
		});
		if (fixed.changed) options.runnerChanged?.(channel.id);
	}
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
	 * Whether a build or investigation waiting in the pool's line waits only for the room its own
	 * document's Planner holds on the document's runner, which would take it were the Planner not
	 * there next. That Planner gives its room once it stops, at once when it is idle with its last turn
	 * saved (`yieldIdlePlanner`): `replying` while its turn runs or waits on a question. `unsaved`
	 * while, between turns, it keeps files its last turn didn't save on that machine: it keeps its
	 * room until a turn saves them. The runner takes no new work from `closingBy` on, when its life
	 * ends (or sooner), and keeps the Planner, and what is still unsaved, until a turn saves it.
	 * None for one the runner could take now, or that something else keeps out, or before storage's
	 * runners are read.
	 */
	function waitingForPlanner(id: string): WaitingForPlanner | undefined {
		let item = poolQueue.waiting().find(value => value.id === id);
		if (item?.kind !== "run" || !runnerStates) return undefined;
		let [machineId, state] =
			[...runners()].find(([, value]) => runnerDocument(value) === item.documentId) ?? [];
		// Only the one the runner would take next: another waits behind that one first.
		if (machineId === undefined || poolQueue.nextFor(machineId)?.id !== id) return undefined;
		let here = poolQueue.admittedTo(machineId);
		let planner = here.find(value =>
			value.kind === "planner" && value.documentId === item.documentId
		);
		if (
			!planner || poolRoom(machineId, item, here)
			|| !poolRoom(machineId, item, here.filter(value => value !== planner))
		) return undefined;
		let attachments = options.attachments?.();
		if (attachments?.busy(item.documentId) || attachments?.waiting(item.documentId)) {
			return { replying: true };
		}
		if (!attachments?.unsaved(item.documentId) || !state?.lease) return {};
		return {
			unsaved: true,
			closingBy: new Date(state.lease.at + POOL_RUNNER_MAX_LIFE_MS).toISOString(),
		};
	}
	/**
	 * Where this server runs a pool (it has operators), a document's runner as its people see it: the
	 * OS it runs (Windows when the document's needs ask for it, else the pool's default), whether that
	 * OS is fixed (`fixed`: its Planner has started, or an agent made it), and how far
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
	async function runnerStatus(documentId: string, known?: ChannelRecord): Promise<
		| {
			os: "linux" | "windows";
			fixed?: true;
			phase?: "waiting" | "starting" | "connecting" | "ready";
			position?: number;
			reason?: RunnerReason;
		}
		| undefined
	> {
		if (!auth.config.operators?.size) return undefined;
		let channel = await channelOf(documentId, known);
		if (!channel) return undefined;
		let os = osOf(channel.needs);
		let said = { os, ...(channel.osFixed ? { fixed: true as const } : {}) };
		await readPoolRunners();
		let open = [...runners()].find(([machineId, state]) =>
			runnerDocument(state) === documentId && !turnHeld(machineId)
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
			poolOs(machine) === os
			&& snapshotPlacementAllows(machine.id, machine.capabilities, documentId) && (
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
		// Its Planner waits, held back by the pool's start breaker: it asks for no VM, so has no place.
		if (phase === "none" && breakerHolding(documentId)) {
			return { ...said, phase: "waiting", reason: "pool-start-paused" };
		}
		if (phase === "none") return said;
		if (!started && open && snapshotRestoreStages.get(open) === documentId) {
			return { ...said, phase: "connecting", reason: "restoring-snapshots" };
		}
		if (phase !== "waiting") return { ...said, phase };
		// Unschedulable, not silent: the pool has no VM of its OS at all, not even one being made; or
		// none made at the size its OS's runners are made at now, as until the next pool deploy after
		// an operator changes it.
		let ofOs = machines.filter(machine =>
			poolOs(machine) === os && !machine.drainingAt && unspent(machine)
		);
		let reason: RunnerReason | undefined = !ofOs.length
			? "no-machine-for-os"
			: !ofOs.some(machine => madeAt(machine.capabilities, os, poolCores[os]))
			? "no-machine-of-size"
			: undefined;
		return {
			...said,
			phase,
			position: runnerPosition(phase, place),
			...(reason ? { reason } : {}),
		};
	}
	/**
	 * Whether a document's attached Planner is on a runner that starts nothing new there now, Planner
	 * turns included (`turnHeldAt`): it closes, or is gone, or its life is up, or it no longer has
	 * what the document needs, whether or not a settle has told it yet, and its Planner holds no files
	 * it hasn't saved there, which would keep its turns there. A turn asked then waits for the
	 * document's next runner. Answered once storage's runners are read; its runner then hears all
	 * that, and the turn asked, so a Planner idle with its turn saved stops there.
	 */
	async function runnerTurnHeld(documentId: string, requestedBy?: string): Promise<boolean> {
		await readPoolRunners();
		let machineId = options.attachments?.()?.holding(documentId)?.machineId;
		if (machineId === undefined || runnerDocument(runnerOf(machineId)) !== documentId) return false;
		let covered = await runnerCovers(machineId, documentId);
		// On the runner as it is once that is known.
		let state = runnerOf(machineId);
		if (
			runnerDocument(state) !== documentId
			|| !turnHeldAt(state, auth.clock().getTime(), covered, monotonic())
		) return false;
		// Held for its Planner's word on its last turn: kept with the answer, so the wait's end wakes it.
		let due = saveWordWait(state);
		if (due !== undefined) saveWordHolds.set(machineId, { document: documentId, due });
		// Its runner hears what its Planner did since the last settle before it closes, so a turn under
		// way, or one not saved, is kept until it saves; then the turn asked.
		if (requestedBy !== undefined) {
			if (!plannerRequests.has(documentId)) plannerRequests.set(documentId, requestedBy);
			void connections.locked("pool", async () => {
				await settlePool();
				await runnerEvent(machineId, { type: "turn-asked" });
			}).catch(error =>
				console.error("chopin: could not hold a turn on a closing runner -", error)
			);
		}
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
	 * Before a turn starts on a document's attached Planner, its OS is fixed (`fixOs`); then, on its
	 * runner, one step of the runner, under the line's lock, decides it (`turn-begin`). `held` where
	 * the runner starts nothing new now; else the runner counts it as running from then, so a close
	 * that comes before it is sent keeps it to its end. Its start is then stored, after every change
	 * of the record asked before, so a restart in the middle of it, or before its client says it
	 * saved, never reads a saved state from before it: `unrecorded`, and the turn doesn't start,
	 * where storage (or fixing its OS) can't. A turn of the Planner's own begins its next turn; a
	 * background job's only makes its files unsaved.
	 */
	async function runnerTurnStart(
		documentId: string,
		start: TurnStart,
	): Promise<"held" | "unrecorded" | TurnReservation | undefined> {
		// A Planner being stopped as unused takes no new turn: the turn waits for it to be placed again.
		if (idleStopping.has(documentId)) return "held";
		// Its OS is fixed before any turn of it starts, wherever it runs, and before its runner's step
		// reads what the document needs (`turn-begin` observes it): a runner of an OS chosen just
		// before closes, and the turn waits for one of the OS it keeps. One whose OS can't be fixed
		// now doesn't start.
		let fixed = await fixOs(documentId).then(() => true, error => {
			console.error("chopin: could not fix a document's OS as its turn starts -", error);
			return false;
		});
		if (!fixed) return "unrecorded";
		await readPoolRunners();
		let begun = await connections.locked("pool", async () => {
			if (idleStopping.has(documentId)) return "held" as const;
			let machineId = attachedRunner(documentId);
			if (machineId === undefined) return undefined;
			let effects = await runnerEvent(machineId, { type: "turn-begin", turn: start.turn });
			// Held for its Planner's word on its last turn: kept as the step says, so the wait's end wakes it.
			for (let effect of effects || []) {
				if (effect.type === "hold-turn" && effect.saveWordDue !== undefined) {
					saveWordHolds.set(machineId, { document: documentId, due: effect.saveWordDue });
				}
			}
			return {
				machineId,
				effects,
				savedBefore: savedBeforeUnsentTurn(runnerOf(machineId), start.turn),
				key: runnerLease(runnerOf(machineId))?.key,
			};
		});
		if (begun === "held") return "held";
		if (!begun) return undefined;
		if (!begun.effects) return "unrecorded";
		if (begun.effects.some(effect => effect.type === "hold-turn")) return "held";
		let { machineId } = begun;
		let before: PlannerTurnRecord | undefined;
		let rollback = () =>
			connections.locked("pool", async () => {
				if (runnerDocument(runnerOf(machineId)) === documentId) {
					await runnerEvent(machineId, { type: "turn-unsent", turn: start.turn });
				}
			});
		let recorded = await plannerRecord(machineId, from => {
			before = from;
			return start.kind === "planner"
				? { n: (from?.n ?? 0) + 1, turn: start.turn, jobs: from?.jobs ?? {} }
				: { ...from ?? { n: 0 }, jobs: { ...from?.jobs, [start.session]: start.turn } };
		}).catch(error => {
			console.error("chopin: could not record a pool runner's turn starting -", error);
			return false;
		});
		if (!recorded) {
			await rollback();
			return "unrecorded";
		}
		// A job its client will never say is saved, kept for the runner it began on while that runner
		// counts it pending.
		let { key } = begun;
		if (
			start.kind === "job" && !start.reportsSaved && key !== undefined
			&& runnerLease(runnerOf(machineId))?.key === key
			&& plannerTurns.get(machineId)?.jobs[start.session] === start.turn
		) {
			let kept = unreportedJobs.get(machineId);
			if (kept?.key !== key) unreportedJobs.set(machineId, kept = { key, turns: new Map() });
			kept.turns.set(start.session, start.turn);
		}
		return {
			transmit: send =>
				connections.locked("pool", async () => {
					if (
						attachedRunner(documentId) !== machineId || !canTransmitTurn(runnerOf(machineId))
					) return false;
					let sent = false;
					try {
						return send(() => {
							sent = true;
						});
					} finally {
						if (sent) {
							if (auth.config.snapshotImages) {
								await queuePlannerWrite(machineId, () =>
									auth.storage.machines.editSnapshots(
										options.lease(),
										documentId,
										machineId,
										view =>
											storeIssuedSnapshotTurn(view, documentId, {
												turn: start.turn,
												...(start.kind === "job" ? { session: start.session } : {}),
											}),
									)).catch(error =>
										console.error("chopin: could not record the turn for snapshot saves", error)
									);
							}
							await runnerEvent(machineId, { type: "turn-sent" });
						}
					}
				}),
			async unsent() {
				let restored = await plannerRecord(machineId, from => {
					if (start.kind === "planner") {
						if (from?.turn !== start.turn) return undefined;
						return {
							n: from.n,
							turn: before?.turn,
							saved: before ? before.saved : begun.savedBefore,
							jobs: from.jobs,
							...(before?.unsaved ? { unsaved: before.unsaved } : {}),
						};
					}
					if (from?.jobs[start.session] !== start.turn) return undefined;
					let jobs = { ...from.jobs };
					let previous = before?.jobs[start.session];
					if (previous === undefined) delete jobs[start.session];
					else jobs[start.session] = previous;
					return {
						...from,
						jobs,
						...(!before && !from.turn ? { saved: begun.savedBefore } : {}),
					};
				});
				if (restored) await rollback();
			},
		};
	}
	/**
	 * A document's attached Planner's client said whether its last turn, `turn`, is saved
	 * (`flushed`): on its runner, kept only while `turn` is the turn begun last there, by its id,
	 * after every change of its record asked before, so a word of an older turn changes nothing,
	 * whenever it comes. It is kept while a background job's files aren't known saved, though the
	 * Planner isn't saved till they are. Its runner hears it once stored; one not stored stays not
	 * known. What it named as not saved (`omitted`) is kept with it, for a notice that its files were
	 * dropped; a later word replaces it, and one that says the turn is saved clears it.
	 */
	async function runnerFlushed(
		documentId: string,
		turn: PlannerTurnId,
		flushed: boolean,
		omitted?: UnsavedThing[],
	) {
		await plannerSaid(documentId, from => {
			if (from?.turn !== turn) return undefined;
			let { unsaved: _said, ...kept } = from;
			return {
				...kept,
				saved: flushed,
				...(!flushed && omitted?.length ? { unsaved: omitted } : {}),
			};
		});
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
	 * Whether files `turn` of a document's Planner left on its pool runner aren't known saved yet: it
	 * is the Planner's own turn begun last there and its client hasn't said it is saved, or a
	 * background job's turn whose files are pending. Only on the runner leased for the document now,
	 * never on one spent.
	 */
	function runnerUnsaved(documentId: string, turn: { session: string; turn: string }): boolean {
		for (let [machineId, record] of plannerTurns) {
			let runner = runnerOf(machineId);
			if (spent(runner) || runnerDocument(runner) !== documentId) continue;
			if (record.n > 0 && record.turn === turn.turn && record.saved !== true) return true;
			if (record.jobs[turn.session] !== turn.turn) continue;
			// A job's files wait for its client's word that they are saved. A job whose client said, as
			// it started, that it never gives it (no `portable-idle`) would stay pending for good, and
			// keep the login it rested on: it counts only while its link runs it
			// (`plannerWorkRunning`). One not known so, as after a restart, counts as pending.
			let kept = unreportedJobs.get(machineId);
			let silent = kept?.key === runnerLease(runner)?.key
				&& kept?.turns.get(turn.session) === turn.turn;
			if (!silent) return true;
		}
		return false;
	}
	/**
	 * The SHA-256 of the manifest a saved report names, read from the store with the document's
	 * read-only credential and accepted only where it is that generation of the chain, on the
	 * document's base, carrying the report's attestation; none where it can't be read or isn't.
	 */
	async function acceptedManifest(
		documentId: string,
		chain: string,
		report: ClientMessageOf<"flushed">,
	): Promise<string | undefined> {
		let store = options.snapshotStore;
		let fingerprint = checkpointFingerprint(report.attestation);
		if (
			!store || !report.flushed || report.generation === undefined
			|| typeof report.snapshot !== "string" || !fingerprint
		) return undefined;
		let state: SnapshotState | undefined = await auth.storage.machines.editSnapshots(
			options.lease(),
			documentId,
			undefined,
			view => ({ result: view.chain === chain ? view.state : undefined }),
		);
		if (!state || state.chain !== chain) return undefined;
		let channel = await auth.storage.channels.get(documentId);
		if (!channel || channel.archivedAt) return undefined;
		let read = await store.acceptedManifest(channel.repositoryId, documentId, chain, {
			generation: report.generation,
			snapshotId: report.snapshot,
			attestationFingerprint: fingerprint,
			baseId: state.baseId,
			...(state.baseContent ? { baseContent: state.baseContent } : {}),
		});
		if (read.kind === "unreachable") {
			console.warn(`chopin: snapshot manifest unreadable document=${documentId}; not saved yet`);
		}
		return read.kind === "candidate" ? read.manifestSha256 : undefined;
	}
	async function runnerSnapshotFlushed(
		documentId: string,
		machineId: string,
		chain: string,
		report: ClientMessageOf<"flushed">,
		job: boolean,
		late?: true,
	): Promise<boolean> {
		if (!auth.config.snapshotImages) return false;
		let saved = await queuePlannerWrite(machineId, async () => {
			// Read in the machine's write order, so reports of consecutive generations are taken in
			// the order they came, whichever store read answers first.
			let manifestSha256 = await acceptedManifest(documentId, chain, report);
			// A memory image the save says it wrote: the key version issued to this runner, and the image first
			// recorded under it, as the write reads them, decide whether it is recorded.
			let memory = report.memory && {
				...report.memory,
				repositoryId: (await auth.storage.channels.get(documentId))?.repositoryId ?? "",
			};
			let ack = await auth.storage.machines.editSnapshots(
				options.lease(),
				documentId,
				machineId,
				view => {
					if (view.chain !== chain) return { result: { saved: false, planner: undefined } };
					let change = acknowledgeSnapshot(view, documentId, {
						turn: report.turn,
						flushed: report.flushed,
						...(report.snapshot === undefined ? {} : { snapshot: report.snapshot }),
						...(report.generation === undefined ? {} : { generation: report.generation }),
						...(manifestSha256 ? { manifestSha256 } : {}),
						attestation: report.attestation,
						...(job || late ? { session: report.session } : {}),
						...(late ? { late } : {}),
						...(report.omitted?.length ? { omitted: report.omitted } : {}),
						...(memory ? { memory } : {}),
					}, auth.clock().getTime());
					return { ...change, result: { saved: change.result, planner: change.planner } };
				},
			);
			if (!ack?.planner) return ack?.saved ?? false;
			let planner = ack.planner;
			let record: PlannerTurnRecord = {
				n: planner.plannerTurn,
				...(planner.plannerTurnId === undefined
					? {}
					: { turn: planner.plannerTurnId as PlannerTurnId }),
				...(planner.plannerSaved === undefined ? {} : { saved: planner.plannerSaved }),
				jobs: planner.plannerJobs ?? {},
				...(planner.plannerUnsaved ? { unsaved: planner.plannerUnsaved } : {}),
			};
			plannerTurns.set(machineId, record);
			forgetUnreported(machineId, record);
			return ack.saved;
		});
		if (!report.flushed && report.omitted?.some(item => item.reason === "store-unavailable")) {
			await snapshotUnavailableNotice(documentId, machineId);
		}
		if (report.flushed && !saved) {
			console.warn(
				`chopin: snapshot checkpoint refused machine=${machineId} document=${documentId}`,
			);
		}
		await tellRunnerSaved(machineId);
		return saved;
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
		if (recorded) await tellRunnerSaved(machineId);
	}

	async function tellRunnerSaved(machineId: string) {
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
		let snapshotChain = auth.config.snapshotImages
			? await auth.storage.machines.snapshotAttachState(documentId, machineId).then(found =>
				found && found.machine?.snapshotMode?.chain === found.chain ? found.chain : undefined
			)
			: undefined;
		let last = plannerTurns.get(machineId);
		if (!last && snapshotChain === undefined) return undefined;
		return {
			...(snapshotChain === undefined ? {} : { snapshotChain }),
			...(last?.turn === undefined
				? {}
				: {
					lastTurn: {
						turn: last.turn,
						...(last.saved === undefined ? {} : { flushed: last.saved }),
					},
				}),
			...(last && Object.keys(last.jobs).length ? { jobs: { ...last.jobs } } : {}),
		};
	}
	/**
	 * What storage has of each pool runner's Planner (`PlannerTurnRecord`). Read back with the runners
	 * (`readPoolRunners`); changed only by `plannerRecord`, once storage has the change.
	 */
	let plannerTurns = new Map<string, PlannerTurnRecord>();
	/**
	 * By pool machine, the runner lease (`key`) and, by job session, the turn begun there whose
	 * client said, as it started, that it never tells whether a turn's files are saved
	 * (`TurnStart.reportsSaved`). Each is kept only while that runner is the machine's and counts the
	 * turn pending (`forgetUnreported`). In this process only: after a restart no job is known so,
	 * and each counts as pending again.
	 */
	let unreportedJobs = new Map<string, { key: string; turns: Map<string, string> }>();
	/**
	 * Drops what `unreportedJobs` keeps for a pool machine whose runner is no longer the one it was
	 * kept for (spent, released or another's), and, given the runner's Planner record as it now is,
	 * each job turn the record no longer counts pending.
	 */
	function forgetUnreported(machineId: string, record?: PlannerTurnRecord) {
		let kept = unreportedJobs.get(machineId);
		if (!kept) return;
		if (runnerLease(runnerOf(machineId))?.key !== kept.key) {
			unreportedJobs.delete(machineId);
			return;
		}
		if (!record) return;
		for (let [session, turn] of kept.turns) {
			if (record.jobs[session] !== turn) kept.turns.delete(session);
		}
		if (kept.turns.size === 0) unreportedJobs.delete(machineId);
	}
	/** Each pool runner's Planner record's changes, one after another, in the order they were asked. */
	let plannerWrites = new Map<string, Promise<unknown>>();
	function queuePlannerWrite<T>(machineId: string, write: () => Promise<T>): Promise<T> {
		let done = (plannerWrites.get(machineId) ?? Promise.resolve()).then(write);
		plannerWrites.set(machineId, done.catch(() => {}));
		return done;
	}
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
		return queuePlannerWrite(machineId, async () => {
			let from = plannerTurns.get(machineId);
			let to = change(from);
			if (!to) return false;
			if (to === from) return true;
			let written = await auth.storage.machines.plannerRecord(options.lease(), machineId, {
				plannerTurn: to.n,
				...(to.turn === undefined ? {} : { plannerTurnId: to.turn }),
				...(to.saved === undefined ? {} : { plannerSaved: to.saved }),
				...(Object.keys(to.jobs).length ? { plannerJobs: to.jobs } : {}),
				...(to.unsaved?.length ? { plannerUnsaved: to.unsaved } : {}),
			}, from?.n);
			if (!written) return false;
			plannerTurns.set(machineId, to);
			forgetUnreported(machineId, to);
			return true;
		});
	}
	/**
	 * Whether a runner still has what its document needs of a pool machine, as its connector last
	 * said (or storage, while it is away); not for a document gone.
	 */
	async function runnerCovers(machineId: string, documentId: string, reads?: SettleReads) {
		// The machine's capabilities as they are once the channel is in hand, whichever read it was.
		let covers = async (channel: ChannelRecord | undefined) => {
			let capabilities = connections.newest(machineId)?.about?.capabilities
				?? (await auth.storage.machines.get(machineId))?.capabilities;
			return !!channel
				&& !(capabilities && lacking(capabilities, needsOnPool(channel.needs)).length);
		};
		// The settle's read says yes for most runners. A no closes the runner, which can't be undone,
		// and the document's needs may have changed since the settle read them: storage says so first,
		// then the machine's capabilities, read after it, as a reconnect may have changed them meanwhile.
		if (reads && await covers(await reads.channel(documentId))) return true;
		return await covers(await auth.storage.channels.get(documentId));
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
		let input = fit(
			z.object({
				id: z.string().uuid(),
				brief: z.string().min(1).max(limits.brief),
			}).strict(),
			await body(request),
		);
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
		// The attempt is asked for as of now on the database's clock, before its person's sign-in is
		// read: signing them out everywhere from here on refuses it.
		let asked = await storedNow();
		let signedIn = await auth.sessions.authenticate(request);
		// Its person's sign-out generation, read before their sign-in is handed over for GitHub below:
		// signing them out everywhere after this refuses the attempt, whatever any clock says.
		let generation = signedIn ? await signOutGeneration(auth.storage, signedIn.user.id) : undefined;
		let { session, channel } = await access(signedIn, params.id, true);
		await mutationAllowed(params.id);
		fit(z.object({}).strict(), await body(request));
		let value = await service.store.get(params.experiment);
		if (!value || value.documentId !== params.id) fail("not-found");
		let context = await options.context(params.id);
		if (!context) fail("not-found");
		let connection = await choose(session.user.id, channel.repositoryId, params.id);
		let result = await service.authorize(
			value.id,
			connection.id,
			{
				id: value.id,
				documentId: params.id,
				requester: value.requester,
				authorizer: session.user.id,
				brief: value.brief,
				source: value.input?.source
					?? await sourceFor(connection, channel.id, undefined, session.user.id),
				context: `Document revision ${context.revision}\n${context.source}`,
			},
			asked,
			generation,
		);
		// It waits in the line until a machine admits it: a new attempt anew, wherever an earlier
		// attempt of it was admitted.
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
	});
	route("POST", "/api/documents/:id/experiments/:experiment/retry", async (request, params) => {
		await access(await auth.sessions.authenticate(request), params.id, true);
		await mutationAllowed(params.id);
		fit(z.object({}).strict(), await body(request));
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
	async function disconnectMachine(
		machineId: string,
		code?: string,
		why: "lost" | "revoked" = "lost",
	) {
		let live = connections.machine(machineId);
		connections.revokeMachine(machineId, code);
		let pooled = (await auth.storage.machines.get(machineId))?.owner.kind === "pool";
		// What the line gave it and it hadn't started goes back in the line; a pool machine's started
		// launches end as lost too.
		if (pooled) await poolMachineLost(machineId, why);
		else await poolDrained(machineId);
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
	 * The limits a pool machine's agents run under: those of the size its connection says it was made
	 * at (`poolLimits`), the same on every host it may land on. No other machine runs anything.
	 */
	function limitsOf(connection: Connection, machine: StoredMachine): ResourceLimits {
		return poolLimits(connection.about?.capabilities ?? machine.capabilities) ?? {};
	}
	/** How many of each connection's resources reports wait for its machine's admission. */
	let resourcesWaiting = new WeakMap<Connection, number>();
	/**
	 * Per machine: the resources report storage last kept, as this process wrote it, or found it as
	 * a connection of the machine opened. Each is written with the machine's admission, so these are
	 * in the order its reports came.
	 */
	let resourcesSaved = new Map<string, ResourcesReport | undefined>();
	/**
	 * What a connector reports of its machine's resources on a request of its connection, heard when
	 * it changed: applied to the machine's admission and then stored, so the pool's list reports the
	 * limits it applies. A request that reports none changes nothing. Reports are heard one at a time
	 * with the machine's admission, as its connections open, in the order they came, so a later one
	 * (a withdrawn shared budget included) is never undone by an earlier one, and storage keeps them
	 * in that order. One storage can't keep is still applied, as it is the connector's word of what
	 * it holds, and is logged and stored on a later request: the report never fails the connector's
	 * call.
	 */
	async function reportedResources(connection: Connection, request: Request) {
		let report = parseResourcesReport(name => request.headers.get(name) ?? undefined);
		// Storage keeps what the machine's newest connection applies: what it reported last, or what
		// it opened with, which a write storage refused as it opened still owes.
		let speaks = () => connections.newest(connection.machineId)?.id === connection.id;
		let stored = (kept: ResourcesReport | undefined) =>
			resourcesSaved.has(connection.machineId)
			&& sameResources(kept, resourcesSaved.get(connection.machineId));
		let waiting = resourcesWaiting.get(connection) ?? 0;
		if (
			!waiting && (!report || sameResources(report, connection.about?.resources))
			&& (!speaks() || stored(connection.about?.resources))
		) return;
		resourcesWaiting.set(connection, waiting + 1);
		try {
			// Applied between claims, never during one: it may run more builds at once now, or fewer.
			await connections.admitting(connection.machineId, async () => {
				if (report && !sameResources(report, connection.about?.resources)) {
					connection.about = { ...connection.about, resources: report };
					connections.resized(connection.id);
				}
				// Only its machine's newest connection speaks for it in storage: an older one still
				// polling says what it held. What it applies is read here, after any report ahead of this.
				let keeping = connection.about?.resources;
				if (!speaks() || stored(keeping)) return;
				try {
					await auth.storage.machines.reportResources(
						connection.machineId,
						keeping,
						connection.tokenHash,
					);
					resourcesSaved.set(connection.machineId, keeping);
				} catch (error) {
					console.error(
						`chopin: could not record the resources of machine ${connection.machineId} -`,
						error instanceof Error ? error.message : "unknown error",
					);
				}
			});
		} finally {
			resourcesWaiting.set(connection, (resourcesWaiting.get(connection) ?? 1) - 1);
		}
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
		if (isPool(connection)) farewells.add(connection.id);
		connections.revoke(connection.id);
		let gone = !connections.machine(connection.machineId).length;
		// A pool machine's work is the pool's: once the machine has no connection left it is waited
		// for, or goes back in line or ends as lost (`poolMachineLost`), as its connection's end
		// decides (`onEnded`), each only once its copy there is ended.
		if (isPool(connection)) {
			await leaving.get(connection.machineId);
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
	 * A connection's machine, checked again as it is now, and a run's document, as its pool machine
	 * reaches it. A connection is checked per document, as its work is claimed.
	 */
	async function connector(token: string) {
		// A build's run credential from before a restart is accepted again for the connection that
		// now holds its build, once its machine has come back.
		let durable = !connections.holds(token) ? connections.durableRun(token) : undefined;
		if (durable) await options.implementations?.()?.adopt(token, durable);
		await resumeInvestigationCredential(token);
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
		if (found.grant.run) await target(found.connection, found.grant.run.documentId);
		if (!connections.get(found.connection.id)) fail("connection-unavailable");
		await auth.machines.seen(machine);
		// One that ended or ran out of life while its machine was saved as seen is refused.
		if (!connections.touch(found.connection)) fail("connection-unavailable");
		return { ...found, machine, wakes };
	}
	/**
	 * A run's document as its connection's machine reaches it. A pool machine reads GitHub as
	 * nobody: it reaches only what the pool placed on it, for people whose access was checked when
	 * they asked and is checked again at each token. A person's own machine reaches none: Chopin
	 * runs nothing there.
	 */
	async function target(connection: Connection, documentId: string) {
		if (!isPool(connection)) fail("repository-forbidden");
		return placedDocument(documentId);
	}
	/**
	 * The id of the document whose Planner `machineId` was told to run at `address`, as its Planner
	 * poll told it (`plannerDocuments`). chopin 0.0.68 and before renew a running Planner's credential
	 * by that address. Only the documents told to this machine are looked at, so an address says
	 * nothing of any other document, and one whose Planner was taken from the machine is not found.
	 */
	async function toldAddress(machineId: string, address: string): Promise<string | undefined> {
		for (let documentId of dispatched.get(machineId)?.keys() ?? []) {
			let channel = await auth.storage.channels.get(documentId);
			if (!channel) continue;
			let told = await documentUrl(channel, auth.storage.channels).catch(() => undefined);
			if (told && new URL(told, auth.config.origin).href === address) return documentId;
		}
		return undefined;
	}
	/** A document as a pool machine reaches it: the document alone, live. */
	async function placedDocument(documentId: string) {
		let channel = await auth.storage.channels.get(documentId);
		if (!channel) fail("not-found");
		if (channel.archivedAt) fail("document-archived");
		return channel;
	}
	/**
	 * The checkout work on a document starts from: the plan source's commit when the Planner pushed
	 * the plan's files (`plan`), else the head of the repository's default branch on GitHub. It waits
	 * in the line (`poolPlace`) and runs on whichever pool machine takes it, so GitHub is read as its
	 * requester may, with the App's reader for the repository; a plan source it can't find there
	 * refuses the work with `plan-source-unavailable`.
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
		let app = options.app;
		let person = await auth.storage.users.get(requester);
		if (!app || !person) fail("repository-forbidden");
		let read = <T>(operation: (token: string) => Promise<T>) =>
			withRepositoryReader(app, repository.owner, repository.name, operation);
		let found = await launchRepository(app, repository.owner, repository.name, {
			login: person.login,
			nodeId: person.id,
		});
		if (!found?.permissions.pull) found = undefined;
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
	 * The work in `states` on this machine, including a running investigation whose connector is
	 * still taking its claim back after a restart.
	 */
	async function machineWork(connection: Connection, states: string[]) {
		let live = new Set(connections.machine(connection.machineId).map(value => value.id));
		return (await service.store.active()).filter(item =>
			states.includes(item.state) && (item.claim
				? item.claim.machineId === connection.machineId
				: item.connectionId !== undefined && live.has(item.connectionId))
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
		let input = fit(
			z.object({
				view: z.string().min(1).max(64),
				decision: z.string().uuid().optional(),
				remove: z.boolean().optional(),
			}).strict(),
			await body(request),
		);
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
		let input = fit(
			z.object({ view: z.string().max(64), patch: selectionPatchSchema }).strict(),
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
		let { connection, grant, machine, wakes } = await connector(token);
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
		let call = fit(
			z.object({
				jsonrpc: z.literal("2.0"),
				id: z.union([z.string(), z.number()]).optional(),
				method: z.string(),
				params: z.record(z.string(), z.unknown()).optional(),
			}),
			JSON.parse(bytes.toString("utf8")),
		);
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
				// it runs, or holds stopped for good (`held`), which it still takes as assigned. Never work,
				// which its own poll without `planners` waits for.
				let running = new Set(args.planners as string[]);
				// A document named in both is taken as running, as `planners` says: a connector never names
				// one twice, and one that did only adds what it runs.
				let named = new Set([...running, ...(args.held as string[] | undefined) ?? []]);
				// Only what runs is adopted: a held Planner runs nowhere.
				await connections.locked("pool", () => adoptReported(connection.machineId, running));
				let changed = async (): Promise<PlannerControl | undefined> => {
					// A pool machine takes what it can from the pool's line, the Planners it asks for
					// placed as it asks.
					await admitPool(connection);
					let gathered = await plannerDocuments(connection);
					if (await admitPool(connection)) gathered = await plannerDocuments(connection);
					// Checked again just before it answers, and before anything is taken as told: a token
					// replaced meanwhile gets no answer, and what it would have been told waits for the next.
					({ machine } = await connector(token));
					// Nor one whose stop began or completed while this answer was read: nothing is awaited
					// from here to the answer, so no stale offer goes out or clears a stop reason.
					let planners = gathered
						.filter(value =>
							offerable(connection.machineId, value.id)
							&& stopEpochOf(connection.machineId, value.id) === value.epoch
							&& dispatched.get(connection.machineId)?.has(value.id) === true
							&& (!value.verify || value.verify())
						)
						.map(({ id, url }) => ({ id, url }));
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
						!moved && !untoldStop && !untoldYield && planners.length === named.size
						&& planners.every(value => named.has(value.id))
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
					// A server on its way out answers at once, nothing changed: the connector asks the next.
					if (!connections.waitsStopped) control = await changed();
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
						if (await mayTake(connection, item.documentId)) {
							return { id: item.id, kind: "experiment" };
						}
					}
				};
				let offered = await queued();
				if (!offered && !untold(connection, machine)) {
					await connections.wait(connection, request.signal, wakes);
					// A server on its way out answers at once with no work: the connector asks the next.
					if (!connections.waitsStopped) {
						({ machine } = await connector(token));
						offered = await queued();
					}
				}
				// Checked again just before it answers: a token replaced meanwhile gets no work.
				if (offered || !connections.waitsStopped) ({ machine } = await connector(token));
				value = { ...offered ?? { waiting: true }, ...told(connection, machine) };
			} else if (implementationRun || Object.hasOwn(implementationSchemas(false), name)) {
				if (!implementation) fail("tool-forbidden");
				let documentId = implementation.document(connection, grant, args);
				let channel;
				try {
					channel = documentId ? await target(connection, documentId) : undefined;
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
							RUN_REASONS["owner-cannot-push"](
								gone ? `${gone.repositoryOwner}/${gone.repositoryName}` : undefined,
							),
						);
						await implementation.refused(documentId, id, "forbidden", why);
						fail("invalid-state", why);
					}
					// Gone: that work alone is refused, with the code even an older connector moves on
					// from; the sweep frees its slot.
					fail("invalid-state", error.message);
				}
				// A build begun before its person was signed out everywhere goes no further: a claim ends
				// it, and only a report that it stopped or failed is still told.
				let buildId = grant.run?.id ?? (typeof args.id === "string" ? args.id : undefined);
				let ending = name === "report_implementation_build"
					&& (args.state === "stopped" || args.state === "failed");
				if (documentId && buildId && !ending && await buildSignedOut(documentId, buildId)) {
					let build = await implementation.build(documentId, buildId);
					let why = await signedOutRun(build?.starter ?? "");
					if (name === "claim_implementation_build") {
						await implementation.refused(documentId, buildId, "forbidden", why);
					}
					fail("invalid-state", why);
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
					// A server on its way out answers at once with no work: the connector asks the next.
					if (!connections.waitsStopped) {
						await connector(token);
						value = await queued();
					}
				}
				// Checked again just before it answers: a token replaced meanwhile gets no work.
				if (value || !connections.waitsStopped) await connector(token);
				value = value ? { id: (value as { id: string }).id } : { waiting: true };
			} else if (name === "claim_experiment") {
				let id = z.string().uuid().parse(args.id);
				value = await connections.admitting(connection.machineId, async () => {
					let active = await machineWork(connection, ["running", "publishing"]);
					if (active.some(item => item.id !== id) || await implementation?.busy(connection)) {
						fail("workspace-busy");
					}
					let attempt = await service.store.attempt(id);
					let offered = attempt?.value;
					if (!attempt || !offered || offered.connectionId !== connection.id) {
						fail("connection-forbidden");
					}
					// A claim made already, its answer lost, carries on; a new one starts nothing on a machine
					// that drains, nor a teammate's on a machine that no longer takes it.
					// A Run asked for before its person was signed out everywhere ends here: the claim it would
					// get, or got, is judged by that Run's stamp, read with it. Only the record read is stopped,
					// never one a Run asked for since has changed.
					let claim = offered.generation + (offered.state === "queued" ? 1 : 0);
					if (await attemptSignedOut(attempt, claim)) {
						let why = await signedOutRun(offered.input?.authorizer ?? offered.requester);
						if (["queued", "running"].includes(offered.state)) {
							await service.stop(id, "interrupted", why, value => {
								if (value.revision !== offered.revision) fail("revision-conflict");
							}).catch((error: unknown) => {
								if (!(error instanceof ExperimentError) || error.code !== "revision-conflict") {
									throw error;
								}
							});
						}
						fail("invalid-state", why);
					}
					if (offered.state === "queued") {
						if (connection.about?.draining) fail("workspace-busy");
						if (!await mayTake(connection, offered.documentId)) {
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
						channel = await target(connection, offered.documentId);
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
							RUN_REASONS["document-changed"](),
						);
						fail("invalid-state");
					}
					let assigned = connection.tokenHash && poolQueue.machineOf(id) === connection.machineId
						? {
							machineId: connection.machineId,
							tokenHash: Buffer.from(connection.tokenHash).toString("hex"),
						}
						: undefined;
					// The record as it was judged above, or nothing: a Run asked for since is judged on its own.
					let claimed = await service.claim(id, connection.id, assigned, offered.revision);
					return {
						input: claimed.input,
						generation: claimed.generation,
						// Its failed report may carry what its agent last printed, where it never started.
						takesLines: true,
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
				// Read with its latest Run's stamp, so the claim it is called for is judged by that Run's.
				let attempt = await service.store.attempt(id);
				let current = attempt?.value;
				if (
					current?.claim && current.connectionId !== connection.id && !grant.run
					&& ["renew_experiment", "complete_experiment", "fail_experiment"].includes(name)
				) {
					await moveInvestigation(id, generation, connection);
					attempt = await service.store.attempt(id);
					current = attempt?.value;
				}
				if (
					!attempt || !current || current.connectionId !== connection.id
					|| grant.run && current.documentId !== grant.run.documentId
				) fail("connection-forbidden");
				if (!grant.run) await target(connection, current.documentId);
				// Its person was signed out everywhere since its Run was asked for, or it is a claim of an
				// earlier Run: only its failure is still told.
				if (name !== "fail_experiment" && await attemptSignedOut(attempt, generation)) {
					fail("invalid-state", await signedOutRun(current.input?.authorizer ?? current.requester));
				}
				// A spike's result is only ever its own short report, through submit_spike_result.
				if (
					current.spike
					&& ["submit_experiment_result", "submit_investigation_result"].includes(name)
				) fail("tool-forbidden");
				if (name === "complete_experiment") {
					value = await service.complete(id, connection.id, generation);
					appTokens?.ended(id);
				} else if (name === "fail_experiment") {
					let lines = launchLines.optional().parse(args.lines);
					// Checked inside the write, so a report retried after a lost answer lands once and a
					// report delayed past a retry is refused rather than failing the next attempt.
					// Kept only where it is exactly a reason Chopin writes; an older connector's agent's
					// words are told by their kind (`classifyIncoming`).
					let ended = await service.failClaim(
						id,
						connection.id,
						generation,
						classifyIncoming(z.string().max(2000).parse(args.error), { from: "connector" }),
					);
					value = ended.value;
					// Logged once, by the report that failed it: never by one refused or repeated.
					if (ended.failed) {
						logLaunchLines(
							`investigation ${id} of document ${current.documentId} on machine ${connection.machineId}`,
							lines,
						);
					}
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
			if (error instanceof ChannelArchived) {
				let tool = String(call.params?.name ?? "unknown");
				console.warn(
					`chopin: refused /connector/mcp ${tool} for archived document ${error.channelId} from machine ${connection.machineId}`,
				);
				let code = tool === "claim_implementation_build" ? "invalid-state" : "document-archived";
				return respond({
					isError: true,
					content: [{ type: "text", text: `${code}: ${error.message}` }],
				});
			}
			if (error instanceof ChannelMissing) {
				let tool = String(call.params?.name ?? "unknown");
				console.warn(
					`chopin: refused /connector/mcp ${tool} for missing document ${error.channelId} from machine ${connection.machineId}`,
				);
				let code = tool === "claim_implementation_build" ? "invalid-state" : "not-found";
				return respond({
					isError: true,
					content: [{ type: "text", text: `${code}: ${error.message}` }],
				});
			}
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
		await connections.sweep();
		// A run that ended without a word here, as one its machine never came back for, has its
		// GitHub tokens revoked too, whatever the rest of the sweep meets.
		await appTokens?.check();
		await retrySnapshotNotices().catch(error =>
			console.error("chopin: could not retry snapshot loss notices", error)
		);
		announceStalled();
		await plannersIdle().catch(error =>
			console.error("chopin: could not stop an unused document's Planner -", error)
		);
		// Automatic work (rebuilds, prototypes) resumes once the stored choices can be read.
		await service.recover(false, resumingInvestigation);
		await readPoolPaired();
		await readPoolRunners();
		// Runners hear the time here too, not only as machines poll or launches are admitted: one whose
		// machine went away, with nothing else of the pool asking, is lost once its recovery time is up,
		// and what it held ends with it.
		if (runners().size) {
			await connections.locked("pool", () => settlePool()).catch(error =>
				console.error("chopin: could not settle the pool on its sweep -", error)
			);
		}
		logUnplaceable();
		await takeBasePushes().catch(error =>
			console.error("chopin: could not take the pushes kept for bases -", error)
		);
		await refreshActiveBases().catch(error =>
			console.error("chopin: could not ask for the day's base builds -", error)
		);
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
			// One its pool machine was given and hadn't claimed waits for that machine while it is
			// waited for (`mayWait`).
			let given = poolQueue.machineOf(value.id);
			if (value.state === "queued" && given !== undefined && mayWait(given)) continue;
			if (
				value.connectionId && value.connectionId !== POOL_CHOICE
				&& !connections.get(value.connectionId) && !resumingInvestigation(value)
			) {
				await service.stop(
					value.id,
					"interrupted",
					"Workspace connection expired. Propose a new attempt to retry.",
					item => {
						if (item.connectionId !== value.connectionId) fail("stale-claim");
					},
				).catch(error => {
					if (!(error instanceof ExperimentError) || error.code !== "stale-claim") throw error;
				});
			}
		}
	}
	/** A document's Planner attached, detached or was released: its chosen machines are asked again. */
	function plannerChanged(channelId: string) {
		let runner = attachedRunner(channelId);
		if (runner !== undefined && !turnHeld(runner) && options.attachments?.()?.attached(channelId)) {
			plannerRequests.delete(channelId);
		}
		// It attached, so whatever kept it from starting is over.
		if (options.attachments?.()?.attached(channelId)) forgetStartFailure(channelId);
		let repositoryId = repositories.get(channelId);
		if (repositoryId !== undefined) connections.wake(repositoryId);
		else {
			void channelOf(channelId).then(
				channel => channel && connections.wake(channel.repositoryId),
				() => {},
			);
		}
	}
	function forgetPlannerRequest(documentId: string): void {
		plannerRequests.delete(documentId);
		let id = plannerItem(documentId);
		if (poolQueue.machineOf(id) === undefined) poolQueue.cancel(id);
	}

	/**
	 * A document was archived: nobody asks for its Planner any more, and no answer to a machine's poll
	 * that read the document before the archive offers it, as its stop epoch moves on for every machine
	 * told of it, placed for it, or holding its Planner (a hold restored after a restart may be the
	 * only reason a machine is offered it, until the hold ends). The next poll reads it archived and
	 * withdraws it.
	 */
	function documentArchived(documentId: string): void {
		forgetPlannerRequest(documentId);
		let machines = new Set<string>();
		let placed = poolQueue.machineOf(plannerItem(documentId));
		if (placed !== undefined) machines.add(placed);
		let holder = options.attachments?.()?.holding(documentId)?.machineId;
		if (holder !== undefined) machines.add(holder);
		for (let [machineId, told] of dispatched) if (told.has(documentId)) machines.add(machineId);
		for (let machineId of machines) bumpStopEpoch(machineId, documentId);
	}

	/**
	 * Documents were deleted for good: each machine running one's Planner stops it and is told who
	 * deleted it, and once that Planner has exited its connector asks `planner/kept`, which says to
	 * forget the document's disk.
	 */
	async function documentsDeleted(deleted: ChannelRecord[], login: string) {
		documentsDeletedCount++;
		for (let channel of deleted) {
			repositories.delete(channel.id);
			inUse.delete(channel.id);
			idleCheckedOrder.delete(channel.id);
			forgetPlannerRequest(channel.id);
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
			forgetStart(channel.id);
			toldLost.delete(channel.id);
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
		runnerSnapshotStart,
		expireForkCopies,
		forkRefusal,
		startFork,
		runnerSnapshotFlushed,
		runnerSaving,
		runnerUnsaved,
		runnerState,
		/** Storage's runners read, as before anything is admitted: `runnerState` holds them after. */
		runnersRead: () => readPoolRunners(),
		/**
		 * A Planner on a pool machine asks for its repository's base (`requestBase`): the current one,
		 * and whether one is being built.
		 */
		requestBase,
		recordBasePush,
		machineMay,
		/**
		 * A build of a document ended: that build's (`buildId`) run logins and GitHub tokens end at
		 * once, and a token being minted for it is refused, before anything is read again; then the
		 * tokens of each of the document's runs that is over.
		 */
		buildEnded: (documentId: string, buildId: string) => {
			runEnded(buildId);
			appTokens?.ended(buildId);
			void appTokens?.check(documentId);
		},
		route,
		body,
		json,
		sweep,
		restoreInvestigations,
		takers,
		mayTake,
		plannerChanged,
		plannerSeen,
		plannerFocused,
		plannerAsked,
		forgetPlannerRequest,
		documentArchived,
		plannerStarting,
		setNeeds,
		fixOs,
		documentsDeleted: (deleted: ChannelRecord[], login: string) =>
			void documentsDeleted(deleted, login).catch(err =>
				console.error("chopin: could not stop a deleted document's Planner on its machine -", err)
			),
		/** Whether this server runs Planners on people's machines: HARNESS=remote, machines' own GitHub. */
		plannerMachines: !!options.planners && auth.machines.durable,
		sourceFor,
		endLaunchCopy,
		/**
		 * One GitHub read of `owner/name` for a launch, with the App's reader: no machine holds a
		 * GitHub authorization of its own. Undefined where it can't be read so.
		 */
		launchRead: async <T>(
			owner: string,
			name: string,
			operation: (token: string) => Promise<T>,
		): Promise<T | undefined> =>
			options.app && withRepositoryReader(options.app, owner, name, operation),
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
		runLive,
		/**
		 * Whether a run's repository login is still its run's, as the logins' sweep asks
		 * (`RepositoryStores` `live`): the run still runs, at the attempt the login was asked for in. A
		 * login of an earlier attempt of a run that started again is not the next one's, and one from
		 * before attempts were named stands for the first attempt alone (`sameAttempt`). Undefined
		 * when the run can't be read now.
		 */
		runLoginLive: async (slot: Extract<RepositoryLoginSlot, { kind: "run" }>) => {
			try {
				return await runLive(slot.runId, slot.documentId, slot);
			} catch {
				return undefined;
			}
		},
		/**
		 * Whether the run a launch's owner names (`runOwner`) still runs at the attempt the launch was
		 * handed out for; false for a malformed one.
		 */
		ownerRunLive: async (owner: string, documentId: string | undefined) => {
			let run = ownedRun(owner);
			return run !== undefined && await runLive(run.runId, documentId, run);
		},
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
			/** Where a waiting pool launch stands in the pool's line, from 1. */
			position: (id: string) => poolQueue.position(id),
			waitingForPlanner,
		},
	};
}

/** What a resource ID that names no virtual machine is told. */
const NOT_A_VM =
	"resourceId isn't a virtual machine's Azure resource ID: give /subscriptions/SUBSCRIPTION/resourceGroups/GROUP/providers/Microsoft.Compute/virtualMachines/NAME.";
