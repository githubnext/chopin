import {
	ChannelMutationEpochs,
	freshOpenChannel,
	type SocketOpenChannel,
	takeOpenChannel,
	trackChannelMutations,
	withFreshOpenChannel,
} from "./socket/open-channel";
import { registerImplementationRoutes } from "./tasks/routes";
import { CredentialSealer, UNWRAPPED_FOR_MS } from "./auth/sealing";
import { CredentialMoves } from "./auth/credential-moves";
import type { CredentialForm, SealedColumn } from "./storage/port";
import { launchIssuers, registerIssuers } from "./machine-issuers";
import { draftInstruction, draftRefusal } from "./tasks/draft";
import { planningReadiness } from "./tasks/plan-graphs";
import { READINESS_INSTRUCTION } from "./tasks/readiness-instruction";
import { ReadinessReviews } from "./tasks/readiness-review";
/**
 * The server.
 *
 * One process: the WebSocket every room talks over, and — in production — the
 * built client alongside it. In development Vite serves the client and proxies
 * `/ws` here, so the browser sees one origin either way and the client never
 * needs to know which mode it is in.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { displayTitle, parse, ulid } from "@chopin/dialect";

import {
	copilotModels,
	harnessFor,
	plannerCatalog,
	plannerCommands,
	plannerFirstOfferPending,
	plannerOffered,
	plannerOfferIncoming,
	plannerOfferKnown,
	plannerOutdated,
	plannerRanWithoutOffer,
	plannerRunsPerPerson,
	plannerSteers,
	shutdownHarnesses,
} from "./harness/harnesses";
import {
	chooseModel,
	publishModelState,
	sessionModel,
	TURN_LIST_WAIT_MS,
	turnModel,
	turnReadsImages,
} from "./chat/model-choice";
import { keptList, lastModels } from "./chat/last-models";
import type { ModelChoiceDeps } from "./chat/model-choice";
import * as Threads from "./chat/threads";
import {
	admitAgent,
	AGENT_UPGRADE_HEADERS,
	GrantedLinks,
	isAgentSocket,
	openAgentSocket,
} from "./harness/remote/endpoint";
import {
	answerBy,
	askOnce,
	notAttachedRefusal,
	PlannerAsks,
	PlannerAttachments,
	RequestWait,
	startingRefusal,
	untilAnswer,
} from "./harness/remote/attachments";
import { refusal, refusalWords } from "@chopin/protocol/reasons";
import type { Refusal } from "@chopin/protocol/reasons";
import type { PlannerAttachment } from "./harness/remote/attachments";
import { MachinePlanners, PLANNER_CREDENTIAL_KEPT_MS } from "./harness/remote/machine-planners";
import { plannerWorkRunning, restTurn } from "./harness/remote/turn-rests";
import { attachedLink } from "./harness/remote/registry";
import { documentUrl } from "./channels/document-url";
import { ActiveOwnerBindings } from "./agent/active-owner";
import { registerAuthRoutes } from "./auth/routes";
import { WEBHOOK_DELIVERY_KEPT_MS } from "./auth/github-webhook";
import { registerExperimentRoutes, SWEEP_MS } from "./experiments/routes";
import { startExperimentSweeps } from "./experiments/sweep";
import { PostgresMachineStoreServer } from "./machine-store/server";
import { RepositoryStores } from "./machine-store/repositories";
import { SnapshotStore } from "./snapshot-store/store";
import { checkSnapshotDeployment, SnapshotKeys } from "./snapshot-store/data-keys";
import { MachineStores } from "./machine-store/service";
import { attachmentLimits } from "./attachments/limits";
import { registerAttachmentRoutes } from "./attachments/routes";
import { registerImageRoutes } from "./images/routes";
import { openaiTranscriber } from "./transcription/openai";
import { registerTranscriptionRoutes } from "./transcription/routes";
import type { ExperimentRuntime } from "./experiments/routes";
import type { MachineMay } from "./experiments/machine-may";
import { signedOutSince, signOutGeneration, workDocument } from "./auth/session";
import type { SessionEnd } from "./auth/session";
import type { Instruction, ServerInstructionDeps } from "./chat/server-instruction";
import { fingerprint } from "./experiments/service";
import * as Chat from "./chat/service";
import { pageAsk } from "./chat/pages";
import { answerWake } from "./chat/wake";
import { plannerAttachment } from "./chat/planner-attachment";
import * as Initiative from "./chat/initiative";
import * as Typing from "./chat/typing";
import { copiedFrom, reactInChat, reactInThread } from "./chat/thread-reactions";
import { createChildDocuments } from "./chat/children";
import { createRootChat } from "./chat/root";
import { serverInstruction as runServerInstruction } from "./chat/server-instruction";
import { CHAT_CAPABILITIES, incomingFrame, sidebarFrame } from "./chat/incoming";
import { registerMentionRoutes } from "./chat/mention-routes";
import { ReferenceService } from "./chat/references";
import { RepositoryFiles } from "./chat/repository-files";
import { RepositoryPeople } from "./chat/repository-people";
import { createConversationRuntime } from "./conversation-plan/runtime";
import { createEditingUnlocked } from "./plan/editing-unlocked";
import { researchBriefDefinition } from "./jobs/research-brief";
import {
	admitFrame,
	answerOpen,
	answerPage,
	answerWhenRestored,
	FLEETING,
	greetJoinedPlan,
	inTurn,
	letIn,
	prepareOpenedPlan,
	presentAfterAccess,
	readyPlan,
	recoverAttachedPlan,
	restoring,
	stopAnswering,
} from "./conversation-plan/service-opening";
import type { Admitting } from "./conversation-plan/service-opening";
import { handleConversationCommand } from "./conversation-plan/commands";
import { handleResearchCommand } from "./conversation-plan/research-commands";
import { startAcceptedResearch } from "./conversation-plan/accepted-research";
import { registerChannelRoutes } from "./channels/routes";
import { DocumentDeletion } from "./channels/deletion";
import { DocumentHistory } from "./channels/history";
import * as Comments from "./comments/service";
import { clientBuild, proxy, serve } from "./client";
import { describe, load } from "./config";
import { GitHubAppClient } from "./github/app";
import { checkAppKey } from "./github/app-key";
import { GitHubClient, GitHubError } from "./github/client";
import { plannerWorkspace } from "./harness/atomic/workspace";
import { GitHubReferences } from "./github/references";
import { builders, named, pictures, present } from "./people";
import { sharedRead } from "./shared-read";
import { registerConnectorScript } from "./http/connector-script";
import { cut } from "./handover/cut";
import {
	acquireWhenFree,
	leaseReadFailure,
	outlastStoppedHolder,
	writerRefusal,
} from "./handover/lease-wait";
import { DeferredWarm } from "./handover/deferred-warm";
import { abandonable, Requests } from "./handover/requests";
import { restoreHeldChannels } from "./handover/startup-holds";
import { type Stopper, stopper } from "./handover/stop";
import { StandbyWarmup } from "./handover/standby-warmup";
import { finishTurns } from "./handover/turns";
import { handedTurn, handedTurnChannels } from "./harness/remote/handed-turns";
import { Readiness, registerHealthRoutes } from "./http/health";
import { orUnavailable } from "./http/unavailable";
import { KeyVaultHold } from "./auth/key-vault-hold";
import { Router } from "./http/router";
import { applyRequestTimeout, serverIdleTimeoutSeconds } from "./http/timeout";
import { JobExecutionError, JobRegistry } from "./jobs/registry";
import * as JobBrowser from "./jobs/browser";
import { DocumentDescriptionProjector } from "./jobs/document-description";
import { documentSummaryDefinition } from "./jobs/document-summary";
import { versionSummaryDefinition } from "./jobs/version-summary";
import { HistorySummaries } from "./jobs/history-summaries";
import { jobPayer, workerCredential } from "./jobs/worker-payer";
import { JobRunner } from "./jobs/runner";
import { researchAnswerDefinition, researchEvidenceDefinition } from "./jobs/research-workspace";
import { JobService } from "./jobs/service";
import { DocumentSummaryCoordinator } from "./jobs/summary-coordinator";
import {
	invokeRouted,
	keptCallerStands,
	mayInvokeSystem,
	SYSTEM_TURN_FORBIDDEN,
	SYSTEM_TURNS_LIMITED,
	SystemTurns,
} from "./mcp/invoke";
import { answerDecisionFingerprint, IdempotentDecisionAnswers } from "./mcp/decisions";
import { RESTARTING } from "./mcp";
import { createNewDocument } from "./agent/new-documents";
import { senderSignedIn, senderWrites } from "./chat/sender-access";
import { buildState, orchestrate } from "./agent/orchestrate";
import type { NewDocumentDeps } from "./agent/new-documents";
import type { OrchestrateDeps, PlannerState } from "./agent/orchestrate";
import type { BuildRequest } from "@chopin/protocol/implementation";
import { startSettle } from "./experiments/settle-turn";
import { openDecisions } from "./conversation-plan/decisions";
import { locksEditing, requestBuild } from "./tasks/builds";
import {
	buildHolds,
	builtAfter,
	DOCUMENT_CHANGED_AS_PRESSED,
	PRESSER_SIGNED_OUT,
} from "./tasks/build-holds";
import type { BuildHolds } from "./tasks/build-holds";
import { handBuildToPlanner } from "./tasks/build-handoff";
import { StaleReadyWake } from "./tasks/plan-state-wake";
import { announceImplementation } from "./tasks/notifications";
import { createdPlanState, planStateNotice, storedPlanState } from "./tasks/plan-state";
import type { PlanState, PlanStateMarked } from "./tasks/plan-state";
import {
	createDocument as createHostedDocument,
	MCP_SESSION_IDLE_MS,
	type PlannerInvocation,
} from "./mcp/hosted";
import { PendingSystemInstructions, type SystemDelivery } from "./mcp/system-instructions";
import { CANNOT_STEER } from "./chat/steering";
import { registerMcpRoutes } from "./mcp/routes";
import { registerNavigationRoutes } from "./navigation/routes";
import { answerFromInbox, InboxHolds } from "./questions/inbox-answer";
import { registerDecisionInboxRoutes } from "./questions/inbox-routes";
import { AI_PROXY_PATH, isAiProvider } from "@chopin/protocol/ai-credentials";
import { chopinWords, type ClassifiedReason } from "@chopin/protocol/agent-failure";
import { AiCredentials, launchSteps } from "./ai/credentials";
import { aiAccountRefusal } from "./ai/account-check";
import { accountModels } from "./ai/account-models";
import { modelCatalog } from "./ai/model-catalog";
import { aiProxy } from "./ai/proxy";
import { copilotTokenCheck, heldCopilotRefusals } from "./ai/copilot";
import { githubSignIn, registerAiRoutes } from "./ai/routes";
import { AiUsage } from "./ai/usage";
import {
	AiLaunchRefused,
	CATALOG_OWNER,
	catalogOnly,
	endLaunch,
	handOut,
	PLANNER_AI_LAUNCH_MS,
} from "./ai/launches";
import * as Edit from "./plan/edit";
import * as Service from "./plan/service";
import { askForWaiting as askThroughGate, type WaitingAsked } from "./chat/line-ask";
import * as Inject from "./questions/inject";
import * as Marks from "./comments/inject";
import * as Questions from "./questions/service";
import * as Explore from "./questions/explore";
import { runningFindingRefs } from "./questions/service-findings";
import { answerTurns } from "./questions/answer-turns";
import type { Saver } from "./questions/answer-turns";
import { decisionGeneration } from "./questions/card-actions";
import { createHumanInput, rejoinInput } from "./harness/atomic/human-input";
import type { RejoinHost } from "./harness/remote/link";
import { deterministicChannelId } from "./channels/id";
import type { Incoming, Research as ResearchWire } from "@chopin/protocol";
import { investigationFinding } from "./experiments/document";
import { backfillPlannerAskThreads } from "./questions/backfill";
import { registerResearchWorkspaceRoutes } from "./research/routes";
import { demoRoster } from "./demo/roster";
import {
	researchJobSettles,
	ResearchWorkspaceError,
	ResearchWorkspaceService,
} from "./research/service";
import { placeResearchReference as placeResearch } from "./research/placement";
import * as Rooms from "./rooms";
import { ACCESS_RECHECK_MS, accessHolds, askAccess } from "./socket/access";
import { admit, admitSidebar, refused } from "./socket/admission";
import { buildOf, cooling, Overflowed, pageOf } from "./socket/overflowed";
import { refreshAuthorization } from "./socket/authorization";
import {
	recheckDecisionWatch,
	releaseDecisionWatch,
	repositoryReader,
	unwatchDecisions,
	unwatchRequest,
	watchDecisions,
	watchRequest,
} from "./socket/decision-watch";
import { OpenSockets } from "./socket/open-sockets";
import { guardedUpgrade } from "./socket/upgrade-guard";
import { SessionSockets } from "./socket/session-sockets";
import {
	ChannelArchived,
	ChannelMissing,
	StorageError,
	StorageUnreachable,
} from "./storage/errors";
import { machineUser } from "./storage/model";
import { createStorage } from "./storage/registry";
import { databaseHost, untilReachable } from "./storage/reachable";
import { WriterLease } from "./storage/writer-lease";
import {
	broadcast,
	broadcastRepository,
	DEFLATE,
	fail,
	PASSING,
	relay,
	reply,
	repositoryTopic,
	tell,
	topic,
} from "./wire";

import { AGENT_PATH, LINK_CLOSE } from "@chopin/agent-link";
import { BUILD_PARAM, PAGE_PARAM, SERVICE_RESTART } from "@chopin/protocol/restart";
import { PLANNER_NAME } from "@chopin/protocol/address";

import type { Server, ServerWebSocket } from "bun";
import type { AccountModels } from "./ai/account-models";
import type { LaunchSteps } from "./ai/credentials";
import type { Payer } from "./ai/payer";
import type { AgentAi, AgentSocketData } from "./harness/remote/endpoint";
import type { RepositoryAuthorizer, WatchTopics } from "./socket/decision-watch";
import type { DocumentSummaryInput } from "./jobs/document-summary";
import type { JobDefinition } from "./jobs/registry";
import type { InvestigationPlacement } from "./plan/room";
import { type LeaseCause, mayLease } from "./experiments/lease-cause";
import {
	focusReport,
	inView,
	TypingWakes,
	typingWakes,
	viewNow,
} from "./experiments/view-activity";
import type {
	ChannelRecord,
	JsonValue,
	Lease,
	LoginRest,
	PendingSystemInstruction,
	PlannerLinkHold,
} from "./storage/model";
import type { Deleter } from "./channels/deletion";
import type {
	AuthorizationResult,
	SidebarSocket,
	SidebarSocketData,
	Socket,
	SocketData,
} from "./wire";

type ResearchRequestView = ResearchWire.RequestView;

const config = load();
/** What a message may carry in force now; none where the server takes no files. */
const chatAttachmentLimits = attachmentLimits(config);
/** The one decisions boundary, checked against Atomic's registry before anything starts. */
const decide = await openDecisions(config);
await checkAppKey(config.auth.app);
harnessFor(config);
const storage = createStorage(config.storage);
const channelEpochs = new ChannelMutationEpochs();
trackChannelMutations(storage, channelEpochs);
const documentHistory = new DocumentHistory(storage);
const router = new Router();

/** Where the built client lands. Used only when there is no dev client. */
const CLIENT = config.clientDir ?? join(import.meta.dir, "../../web/dist");
/** What `session:hello` names as this server's client build; none in development. */
const CLIENT_BUILD = clientBuild(CLIENT);

/**
 * How long an empty room is kept before its document is released.
 *
 * A reload is a departure followed by an arrival, and discarding the document
 * in between would cost the epoch and everyone's undo history for a keypress.
 */
const EVICT_MS = 30_000;
const LEASE_TTL_MS = 30_000;
const LEASE_RENEW_MS = 10_000;
const LEASE_SAFETY_MS = 5_000;
const LEASE_RETRY_MS = 1_000;
/** How often a process waiting for the writer lease reads it (covering expiry or a lost LISTEN). */
const LEASE_POLL_MS = 100;
/**
 * How long a process that took over from a running writer delays non-urgent startup maintenance
 * so background sweeps do not compete with the reconnect burst on the database pool.
 */
const HANDOVER_MAINTENANCE_DELAY_MS = 3_000;
/** How long past a stopped server's lease's end a server started after it still waits for it. */
const LEASE_GRACE_MS = 5_000;
const SESSION_CLEANUP_MS = 5 * 60_000;
/**
 * How often a process reads again which people it holds logins of GitHub refused, as another
 * process recorded it, and ends those logins (`Sessions.recheckRefusals`): within twice this, with
 * the read, no login is used after another process records its person's refusal.
 */
const REFUSAL_RECHECK_MS = 15_000;
/** How often the writer moves stored credentials off the forms an operator is retiring. */
const CREDENTIAL_MOVE_EVERY_MS = 10 * 60_000;
/** How often the writer asks GitHub again about the people whose refusal is pending. */
const PENDING_SWEEP_MS = 5 * 60_000;
/** How often this process looks whether the work resting on each login still runs (`sweepRests`). */
const REST_SWEEP_MS = 15_000;
const RESEARCH_RECOVERY_RETRY_MS = 10_000;

let server: Server<SocketData>;
const writerLease = new WriterLease(storage.leases, {
	ttlMs: LEASE_TTL_MS,
	renewMs: LEASE_RENEW_MS,
	safetyMs: LEASE_SAFETY_MS,
	retryMs: LEASE_RETRY_MS,
}, () => stops().leaseLost());
const readiness = new Readiness(() => writerLease.holds(), {
	standby: config.handover.wait,
});
/** Maximum concurrently parked requests in standby (`Requests.hold`) before answering 503. */
const HANDOVER_MAX_HELD = 512;
/**
 * Sizing target and hard window ceiling for spreading parked `/ws/handover` upgrades with random
 * full-jitter delays on readiness to reduce simultaneous reconnect contention on the database pool.
 */
const HANDOVER_RELEASE_RATE_PER_SECOND = 840;
const HANDOVER_RELEASE_MAX_WINDOW_MS = 150;
/** Interval between deferred speculative account-model warms once the handover burst window passes. */
const HANDOVER_ACCOUNT_WARM_STEP_MS = 100;
/** The paths that need no lease, so a process waiting for it answers them at once. */
const HEALTH_PATHS = new Set([
	"/api/health/live",
	"/api/health/ready",
	"/api/health/handover",
	"/api/health/credentials",
]);
/**
 * The renewals this process holds while Key Vault doesn't answer, after a retirement refused their
 * store: one hold for every kind of credential, so its bound is the process's.
 */
const credentialHold = new KeyVaultHold();
const requests = new Requests({
	holdMs: config.handover.holdMs,
	maxHeld: HANDOVER_MAX_HELD,
	exempt: async (request, url) => {
		if (HEALTH_PATHS.has(url.pathname)) return true;
		if (request.method !== "GET" && request.method !== "HEAD") return false;
		if (url.pathname === "/" || url.pathname.startsWith("/assets/")) return !config.devClient;
		return !config.devClient && await Bun.file(join(CLIENT, url.pathname)).exists();
	},
	// An MCP client shows the body of a refused call, so it says what happened in its own terms.
	retryLater: (_request, url) =>
		url.pathname === "/mcp" ? { contentType: "application/json", body: RESTARTING } : undefined,
	releasePace: {
		match: (_request, url) => url.pathname === "/ws/handover",
		ratePerSecond: HANDOVER_RELEASE_RATE_PER_SECOND,
		maxWindowMs: HANDOVER_RELEASE_MAX_WINDOW_MS,
	},
});
let experiments: ExperimentRuntime | undefined;
/**
 * The one gate every credential a machine is handed, and every use of a live one, passes (see
 * `MachineMay`), as the connector routes decide it; nothing before they are registered.
 */
let machineMay: MachineMay = async (machine, purpose, documentId, requester) =>
	await experiments?.machineMay(machine, purpose, documentId, requester) ?? false;
let implementations: ReturnType<typeof registerImplementationRoutes> | undefined;
/** Build plan presses kept until their document's Planner runs (`HARNESS=remote` only). */
let buildHoldService: BuildHolds | undefined;
let stopExperimentSweeps: ReturnType<typeof startExperimentSweeps> | undefined;
let sessionCleanup: ReturnType<typeof setInterval> | undefined;
let refusalRecheck: ReturnType<typeof setInterval> | undefined;
let pendingSweep: ReturnType<typeof setInterval> | undefined;
/** Ends, each minute, the messages that waited for their session's machine an hour (`checkMachineWait`). */
let machineWaitSweep: ReturnType<typeof setInterval> | undefined;
let settlingPending: Promise<void> | undefined;
let recheckingRefusals: Promise<void> | undefined;
let credentialMoveSweep: ReturnType<typeof setInterval> | undefined;
let movingCredentials: Promise<unknown> | undefined;
let restSweep: ReturnType<typeof setInterval> | undefined;
let sweepingRests: Promise<void> | undefined;
let cleaningSessions: Promise<void> | undefined;
let aiCredentials: AiCredentials | undefined;
/**
 * The public model catalog the process holds, which the AI proxy serves launches and each person's
 * list of models from their AI accounts is read from.
 */
let modelCatalogs = modelCatalog();
/**
 * Each person's models from their own AI accounts, listed by Chopin for their composer while a
 * remote Planner has yet to say what it offers.
 */
let accountLists: AccountModels | undefined;
const accountWarm = new DeferredWarm(userId => {
	if (!draining && writerLease.holds()) accountLists?.warm(userId);
});
/**
 * When each person's AI accounts last changed in this process: a list a Planner reported for them
 * before then was listed through accounts they may no longer have, so it is not their last list.
 */
let accountsChangedAt = new Map<string, number>();
/** Whether AI launches nothing owns are ended with each sweep: once holds and runs are back. */
let aiRetiring = false;
let aiUsage: AiUsage | undefined;
let machineStoreServer = config.machineStore
	? new PostgresMachineStoreServer(config.machineStore)
	: undefined;
let machineStores = config.machineStore && machineStoreServer
	? new MachineStores({
		storage,
		server: machineStoreServer,
		clock: () => new Date(),
		...(config.machineStore.retentionMs === undefined
			? {}
			: { retentionMs: config.machineStore.retentionMs }),
	})
	: undefined;
/** Documents' snapshot data keys, wrapped in storage, while a wrapping key turns encryption on. */
let snapshotKeys = config.snapshotKeys
	? new SnapshotKeys(config.snapshotKeys, storage.machines)
	: undefined;
/**
 * Where pool Planners save their files (`SNAPSHOT_STORE_URL`). With encryption on, a document's
 * manifests are read under its disk key, opened for each read or collection that asks.
 */
let snapshotStore = config.snapshotStore
	? new SnapshotStore(
		config.snapshotStore,
		snapshotKeys
			? {
				documentKey: async document => (await snapshotKeys!.key(heldLease(), document, "disk")).key,
			}
			: {},
	)
	: undefined;
/**
 * Launches' logins to their repositories' databases on the machine store's server. A run's ends
 * with the run; a Planner's with its document, its machine's revocation, or a week unrenewed.
 */
let repositoryStores = machineStoreServer
	? new RepositoryStores({
		storage,
		lease: heldLease,
		server: machineStoreServer,
		key: config.auth.encryptionKey,
		...(config.auth.credentialVault ? { vault: config.auth.credentialVault } : {}),
		writer: () => writerLease.holds(),
		clock: () => new Date(),
		machineMay,
		live: async record => {
			if (record.slot.kind === "run") return await experiments?.runLoginLive(record.slot);
			if (record.slot.kind === "planner") {
				let channel = await storage.channels.get(record.slot.documentId);
				if (!channel || channel.archivedAt) return false;
			}
			return undefined;
		},
	})
	: undefined;
/** What a remote Planner client that offered `ai-credentials` hands its sessions' models. */
let plannerAi: AgentAi | undefined;
let ownerBindings: ActiveOwnerBindings | undefined;
/** The GitHub App, asked whether a waiting message's sender may still edit when no login of theirs is here. */
let githubApp: GitHubAppClient | undefined;
let plannerAttachments: PlannerAttachments | undefined;
/** Planner credentials and logins for paired machines' Planners, under the remote harness. */
let machinePlanners: MachinePlanners | undefined;
/** Each document's recent automatic follow-ups through `invoke_planner`, for their hourly limit. */
let systemTurns = new SystemTurns();
let pendingSystemInstructions = new PendingSystemInstructions({
	store: storage.systemInstructions,
	lease: heldLease,
	now: () => hostedAuth.clock(),
	available: plannerReady,
	deliver: deliverSystemInstruction,
});
/** Browser sockets by login, so a login that ends closes them before another broadcast. */
let sessionSockets = new SessionSockets(sessionId => hostedAuth.sessions.isLive(sessionId));
// Behind the hand-over proxy, which holds a browser's attempt until the next process is ready,
// browsers come back at once.
const openSockets = new OpenSockets({ reconnectSpreadMs: config.handover.wait ? 0 : undefined });
let jobRunner: JobRunner | undefined;
let researchService: ResearchWorkspaceService | undefined;
let researchRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
let maintenanceTimer: ReturnType<typeof setTimeout> | undefined;
let recoveringResearch: Promise<void> | undefined;
let referenceService: ReferenceService | undefined;
/**
 * The files a person can mention: a checkout the Planner works in, where the document has one,
 * and else what GitHub lists for the default branch, read as the person's own session.
 */
const repositoryFiles = new RepositoryFiles({
	checkout: async (channelId, repository) => {
		if (config.harness !== "atomic") return undefined;
		let workspace = await plannerWorkspace(channelId, repository);
		return workspace.checkout ? workspace.cwd : undefined;
	},
	remote: async (sessionId, repository) => {
		let github = hostedAuth.github;
		if (!(github instanceof GitHubClient)) return undefined;
		let session = await hostedAuth.sessions.resolve(sessionId);
		if (!session) return undefined;
		let { value } = await hostedAuth.sessions.use(
			session,
			token =>
				github.repositoryFiles(token, repository.owner, repository.name, repository.defaultBranch),
		);
		return value;
	},
});
const repositoryPeople = new RepositoryPeople({
	remote: async (sessionId, repository) => {
		let github = hostedAuth.github;
		if (!github.repositoryCollaborators) return undefined;
		let session = await hostedAuth.sessions.resolve(sessionId);
		if (!session) return undefined;
		let { value } = await hostedAuth.sessions.use(
			session,
			token => github.repositoryCollaborators!(token, repository.owner, repository.name),
		);
		return value;
	},
});
let summaryCoordinator: DocumentSummaryCoordinator | undefined;
let planStateWake: StaleReadyWake | undefined;
let readinessReviews = new ReadinessReviews({
	list: id => experiments!.service.store.list(id),
	start: (channelId, about) =>
		startSettle(
			{
				instruction: serverInstructionDeps(),
				channel: id => storage.channels.get(id),
				attached: plannerAttachments ? plannerReady : undefined,
			},
			channelId,
			current => {
				if (Service.implementationActive(current) || current.chat?.busy) return;
				return {
					handle: PLANNER_NAME,
					said: "Checking decisions and investigations needed before building",
					text: READINESS_INSTRUCTION,
					about,
				};
			},
		),
});
let descriptionProjector: DocumentDescriptionProjector | undefined;
let researchBriefJobs: JobService | undefined;
let documentLocks = new Map<string, Promise<void>>();
let documentTransitions = new Map<string, Promise<void>>();
let archivingChannels = new Set<string>();
let deletingChannels = new Set<string>();
let conversationRuntime = createConversationRuntime({
	config,
	decide,
	server: () => server,
	unavailable: id => archivingChannels.has(id) || deletingChannels.has(id),
	plannerAway: id => !!plannerAttachments && !plannerAttachments.attached(id),
	researchJobs: () => researchBriefJobs,
});

function heldLease(): Lease {
	if (!writerLease.held) throw new Error("storage writer lease is unavailable");
	return writerLease.held;
}

function withDocumentLock<T>(channelId: string, action: () => Promise<T>): Promise<T> {
	let previous = documentLocks.get(channelId) ?? Promise.resolve();
	let operation = previous.then(action, action);
	let settled = operation.then(() => {}, () => {});
	documentLocks.set(channelId, settled);
	void settled.finally(() => {
		if (documentLocks.get(channelId) === settled) documentLocks.delete(channelId);
	});
	return operation;
}

function withDocumentTransition<T>(channelId: string, action: () => Promise<T>): Promise<T> {
	let previous = documentTransitions.get(channelId) ?? Promise.resolve();
	let operation = previous.then(action, action);
	let settled = operation.then(() => {}, () => {});
	documentTransitions.set(channelId, settled);
	void settled.finally(() => {
		if (documentTransitions.get(channelId) === settled) documentTransitions.delete(channelId);
	});
	return operation;
}

/**
 * Hold another document's room open for a Planner tool: a child's, or one its root created.
 *
 * The document's transition serializes this with archive and delete; an edit
 * itself still queues behind the document's own browser batches through
 * `Service.exclusive` inside the tool.
 */
function withHeldPlan<T>(
	channelId: string,
	action: (opened: Service.Plan) => Promise<T>,
): Promise<T> {
	return withDocumentTransition(channelId, async () => {
		if (deletingChannels.has(channelId) || archivingChannels.has(channelId)) {
			throw new Error("document is unavailable");
		}
		await Rooms.get(channelId)?.closing;
		let held = Rooms.hold(channelId);
		try {
			return await action(await plan(held.room, server));
		} finally {
			held.release();
			evict(held.room);
		}
	});
}

function presence(server: Server<SocketData>, room: Rooms.Room): void {
	broadcast(server, room.id, {
		kind: "session:presence",
		ts: 0,
		members: Rooms.members(room),
	});
}

function documentBackend(): Service.Backend {
	return {
		documentTitles: true,
		continuesCutTurns: config.harness === "atomic",
		rejoinPlannerQuestions: (plan, server) =>
			plannerAttachments?.rejoinInputs(plan.id, plannerQuestions(plan, server)),
		onChannelRenamed: announceChannel,
		storage,
		lease: () => {
			if (!writerLease.held) throw new Error("storage writer lease is unavailable");
			return writerLease.held;
		},
		writer: () => writerLease.holds(),
		fatal: err => {
			console.error("chopin: plan persistence failed -", err);
			abandon();
		},
		onDocumentPersisted: target => {
			void documentHistory.record(target);
			summaryCoordinator?.schedule(target);
			planStateWake?.schedule(target);
		},
		onBuildStopped: (id, buildId) => {
			experiments?.buildEnded(id, buildId);
		},
		onBuildNotice: (id, notice) => {
			announceBuildNotice(id, notice)
				.then(
					outcome =>
						outcome === "posted" && notice.handoff && !cutting
						&& handBuildToPlanner(buildHandoffDeps(), id, notice.handoff),
					err => console.error(`[build] could not post ${notice.id} in ${id}'s Chat:`, err),
				)
				.catch(err =>
					console.error(`[build] could not hand ${notice.id} to ${id}'s Planner:`, err)
				);
		},
		onEditingUnlocked: createEditingUnlocked({
			withDocumentLock,
			opened: id => Rooms.get(id)?.plan,
			wake: opened => conversationRuntime.wake(opened),
			onError: (message, err) => console.error(message, err),
		}),
		onDiscard: (channelId, reason, refusedSockets) => {
			let room = Rooms.get(channelId);
			if (!room) return;
			let held = room.plan;
			if (held && Service.discarded(held)) {
				room.plan = undefined;
				void conversationRuntime.stop(held).catch(err => {
					console.error(`[plan] could not stop discarded runtime for ${channelId}:`, err);
				});
				void Chat.close(held.chat).catch(err => {
					console.error(`[plan] could not close discarded chat for ${channelId}:`, err);
				});
			}
			let missing = reason instanceof ChannelMissing;
			for (let ws of room.members.values()) {
				ws.data.canEdit = false;
				if (ws.data.closed) continue;
				// Reset only the sender(s) whose committing batch storage refused so their refused Yjs
				// ops and outbox are discarded; close every other socket via the standard reload/deleted
				// path without a reset so unaffected editors keep their unsent outboxes across reconnect.
				if (refusedSockets?.has(ws)) {
					tell(ws, { kind: "plan:reset", ts: 0, epoch: "", reason: "rebuilt" });
				}
				ws.close(
					missing ? 4404 : SERVICE_RESTART,
					missing ? "document deleted" : "document reload required",
				);
			}
			if (room.members.size === 0 && !room.holds) Rooms.forget(room);
		},
	};
}

function buildHandoffDeps() {
	return {
		agent: !!config.agent,
		channel: (id: string) => storage.channels.get(id),
		...(plannerAttachments ? { attached: plannerReady } : {}),
		start: serverInstruction,
	};
}

/**
 * Hand saved answers to decisions the Planner left open to the Planner, as one turn it acts on
 * for the answers saved close together. Like other server-authored turns it runs only under the
 * existing owner, and under the remote harness only while a Planner is attached; answers that
 * found no Planner wait in storage and start once one is, after a restart too. Only an answer a
 * person saved in a browser names its saver, and a turn is that person's request only when every
 * answer it carries does (`answerInstruction`); one an agent gave through `/mcp` or `orchestrate`,
 * or one a client could not be given, names none.
 */
const decisionAnswers = answerTurns({
	store: storage.decisionAnswers,
	start: async (channelId, compose) => {
		if (!config.agent) return "drop";
		let channel = await storage.channels.get(channelId);
		if (!channel || channel.parentChannelId) return "drop";
		if (plannerAttachments && !await plannerReady(channelId)) return false;
		return serverInstruction(channelId, compose);
	},
	// Answers saved while a Planner turn runs or waits join the turn after it.
	busy: channelId => {
		let chat = Rooms.get(channelId)?.plan?.chat;
		if (!chat || chat.closed || (!chat.busy && chat.waiting.length === 0)) return undefined;
		return chat.running ?? Bun.sleep(1_000);
	},
});

/**
 * Keeps a saved answer for the Planner. `saver` is the one the questions core reported for a
 * browser's Save, and `undefined` for an agent's answer or one a client could not be given: every
 * caller says which (held by `answer-handoff.test.ts`).
 */
function handOffAnswer(
	channelId: string,
	id: string,
	generation: number,
	saver: Saver | undefined,
	by = saver?.userId,
): void {
	void decisionAnswers.answered(channelId, id, generation, saver).then(async () => {
		if (by === undefined) return;
		await afterPlannerRequest(async requested => {
			await plannerStarting(channelId, "decision-answer", by, requested);
			if (await plannerReady(channelId)) await decisionAnswers.pending(channelId);
		});
	}).catch(err => console.error("chopin: could not keep a saved decision for the Planner -", err));
}

/**
 * Hands answered Planner decisions whose asking client could not receive the answer (dropped,
 * detached, or abandoned before acknowledgement) to `decisionAnswers` for durable turn delivery.
 */
function unsentPlannerDecisions(plan: Service.Plan, decisions: string[]): void {
	for (let id of decisions) {
		let record = plan.records.get(id);
		if (record?.status !== "answered" || record.origin !== "planner") continue;
		handOffAnswer(plan.id, id, decisionGeneration(record), undefined);
	}
}

/**
 * What a remote Planner's rebuilt hold needs from a document that has opened, to wait again for
 * the answers to the questions its client left open before a restart: it asks them of the
 * members again, and an answer its client can never be given becomes a turn of its own.
 */
function plannerQuestions(plan: Service.Plan, server: Server<SocketData>): RejoinHost {
	let live = () => !plan.persistence.closing && !plan.chat.closed;
	return {
		join: (asked, signal) => rejoinInput({ id: plan.id, plan, server }, asked, signal),
		live,
		// A session a restart rebuilt asks here as a retained session of this Chat would.
		humanInput: report =>
			createHumanInput(
				{ id: plan.id, plan, server, anchors: () => Service.anchors(plan, server, plan.id) },
				report,
			),
		unsent: decisions => unsentPlannerDecisions(plan, decisions),
	};
}

/** Wake owner-bound work: background jobs and answers that waited for an owner. */
function ownerAvailable(channelId: string): Promise<void> {
	let opened = Rooms.get(channelId)?.plan;
	if (opened) conversationRuntime.wake(opened);
	void decisionAnswers.pending(channelId).then(() => pendingSystemInstructions.resume(channelId))
		.catch(err => console.error("chopin: could not hand waiting work to the Planner -", err));
	void reviewCompletedInvestigations(channelId);
	planStateWake?.check(channelId);
	return jobRunner?.ownerAvailable(channelId) ?? Promise.resolve();
}

function serverInstructionDeps(): ServerInstructionDeps {
	return {
		agent: !!config.agent,
		perPerson: id => plannerRunsPerPerson(config.harness, id),
		unavailable: id => deletingChannels.has(id),
		owner: async id => await ownerBindings?.resolve(id),
		transition: withDocumentTransition,
		open: room => plan(room, server),
		conversation,
		instruct: async (context, { handle, text, said, about }) => {
			// This runs inside the document transition, after any archive has committed.
			if (about?.readiness && (await storage.channels.get(context.room))?.archivedAt) return;
			return Chat.instruct(context, handle, text, said, about);
		},
		evict,
	};
}

/** Start a Planner turn nobody typed, under the existing owner only; true once Chat accepted it. */
function serverInstruction(
	channelId: string,
	compose: (plan: Service.Plan) => Instruction | undefined,
): Promise<boolean> {
	return runServerInstruction(serverInstructionDeps(), channelId, compose);
}

function placeResearchReference(
	channelId: string,
	workspaceId: string,
): Promise<"placed" | "deferred"> {
	return placeResearch(channelId, workspaceId, {
		get: Rooms.get,
		exclusive: withDocumentLock,
		detached: async (id, action) => {
			let detached = await Service.open(id, documentBackend(), server);
			try {
				return await action(detached);
			} finally {
				await Service.close(detached);
			}
		},
	});
}

/**
 * Put a Planner-proposed investigation's card in its open document. Closing waits for Chat
 * while holding the document lock, so a host tool skips placement rather than wait behind it.
 */
async function placeInvestigationReference(
	channelId: string,
	id: string,
	after?: { index: number; digest: string },
): Promise<InvestigationPlacement | "closing" | "unopened"> {
	if (Rooms.get(channelId)?.closing) return "closing";
	return withDocumentLock(channelId, async () => {
		let active = Rooms.get(channelId)?.plan;
		if (Rooms.get(channelId)?.closing || active?.persistence.closing) return "closing";
		if (!active) return "unopened";
		return Service.placeInvestigationReference(active, id, after);
	});
}

/**
 * The research an earlier process left unfinished: what is pending, then what ended. A database
 * that can't be reached meanwhile is tried again in a while; any other failure stops the process.
 */
function recoverResearch(): void {
	let recovering: Promise<void> = (async () => {
		let recovery = await researchService!.recoverPendingPlannerInline(placeResearchReference);
		scheduleResearchRecovery(recovery.deferred);
		await researchService!.recoverTerminalPlannerInline();
	})().catch(err => {
		if (unreachableWhileWriter(err)) {
			console.warn(
				`chopin: research recovery couldn't reach the database (${err.reason}); trying again`,
			);
			// Over the schedule's pending-only recovery, which this one does too.
			if (researchRecoveryTimer) clearTimeout(researchRecoveryTimer);
			researchRecoveryTimer = setTimeout(() => {
				researchRecoveryTimer = undefined;
				if (!draining) recoverResearch();
			}, RESEARCH_RECOVERY_RETRY_MS);
			return;
		}
		console.error("chopin: research recovery failed -", err);
		abandon();
	}).finally(() => {
		if (recoveringResearch === recovering) recoveringResearch = undefined;
	});
	recoveringResearch = recovering;
}

function scheduleResearchRecovery(deferred: number): void {
	if (deferred === 0 || researchRecoveryTimer || draining) return;
	researchRecoveryTimer = setTimeout(() => {
		researchRecoveryTimer = undefined;
		if (draining) return;
		recoveringResearch = researchService!.recoverPendingPlannerInline(placeResearchReference).then(
			result => {
				scheduleResearchRecovery(result.deferred);
			},
			err => {
				if (unreachableWhileWriter(err)) {
					console.warn(
						`chopin: research reference recovery couldn't reach the database (${err.reason}); trying again`,
					);
					scheduleResearchRecovery(1);
					return;
				}
				console.error("chopin: research reference recovery failed -", err);
				abandon();
			},
		).finally(() => {
			recoveringResearch = undefined;
		});
	}, RESEARCH_RECOVERY_RETRY_MS);
}

/**
 * Attach the document to a room, once.
 *
 * Two clients opening at the same moment must not build two documents, so the
 * first stores its promise and the second waits on it.
 */
/**
 * The room's plan, opened if it is not. `restored`, when given, is called with the document as soon
 * as it is restored, while its Chat is still being read from storage (`Service.open`), so its opener
 * is answered first; it is not called where the plan is opened whole first (an open that saves) or
 * was already open.
 */
async function plan(
	room: Rooms.Room,
	server: Server<SocketData>,
	restored?: (document: Service.Plan) => void,
): Promise<Service.Plan> {
	if (room.closing) await room.closing;
	if (deletingChannels.has(room.id)) throw new Error("document is unavailable");
	if (room.opening) {
		if (restored) answerWhenRestored(room, restored);
		let opened = await room.opening;
		conversationRuntime.wake(opened);
		return opened;
	}
	if (room.plan) {
		conversationRuntime.wake(room.plan);
		return room.plan;
	}
	let backend = documentBackend();
	let ready = restoring(room, restored);
	let opening = room.opening ??= withDocumentLock(room.id, async () => {
		if (deletingChannels.has(room.id)) throw new Error("document is unavailable");
		if (room.plan) return room.plan;
		let opened = await Service.open(
			room.id,
			backend,
			server,
			ready,
			standbyWarmup?.take(room.id),
		).finally(() => stopAnswering(room));
		let channel: ChannelRecord | undefined;
		await prepareOpenedPlan(room, opened, async () => {
			if (deletingChannels.has(room.id)) throw new Error("document is unavailable");
			channel = Service.openedChannel(opened);
			room.parentChannelId = channel.parentChannelId;
			if (room.closing) throw new Error("document is unavailable");
			if (config.conversationPlan && !channel.archivedAt && !channel.parentChannelId) {
				await backfillPlannerAskThreads(opened);
			}
		});
		await conversationRuntime.attach(
			room,
			opened,
			!!channel?.archivedAt,
			!!channel && !channel.parentChannelId,
		);
		if (!channel?.archivedAt) {
			if (summaryCoordinator) void summaryCoordinator.ensure(room.id).catch(() => {});
			if (Inject.enabled(opened)) Inject.ask(opened, server, room.id);
			if (Marks.enabled(opened)) await Marks.mark(opened);
			// Work that ended while the document was closed, or whose commit failed, settles now.
			if (!opened.parentChannelId) {
				void Explore.sweep(opened, server, room.id, exploreDeps)
					.catch(error => console.error("[questions] finding sweep failed:", error));
			}
		}
		return opened;
	});
	try {
		let opened = await opening;
		opened.chat.initiativeEnabled = config.agent && !opened.parentChannelId;
		if (!opened.parentChannelId && !opened.chat.typists) watchTyping(room, opened);
		conversationRuntime.wake(opened);
		// Messages a closed Chat kept waiting in line start once it is open again, and rows it no
		// longer needs go.
		if (
			(opened.chat.queue.length > 0 && !opened.chat.queueHold) || opened.chat.staleRows?.length
		) {
			void resumeLine(room.id).catch(err =>
				console.error("chopin: could not start a document's waiting messages -", err)
			);
		}
		// So do comments to the Planner a writer's stop kept from their turns.
		if (Comments.resending(opened)) {
			void resumeComments(room.id).catch(err =>
				console.error("chopin: could not send a document's kept comments again -", err)
			);
		}
		return opened;
	} finally {
		if (room.opening === opening) {
			room.opening = undefined;
			stopAnswering(room);
		}
	}
}

/**
 * Who is writing in a document's Chat and threads, told to everyone in its room who can read it,
 * readers included, each without themselves. Access is the socket's current grant, asked of GitHub
 * as initiative and reactions ask it (`refreshAccess(…, true)`), never the one cached since its last
 * check: before each roster a member is told, and before a roster names a writer. A socket whose
 * access is refused closes and leaves the room, and a writer who can no longer write stops writing
 * everywhere.
 */
function watchTyping(room: Rooms.Room, opened: Service.Plan): void {
	let here = (member: Socket) =>
		Rooms.get(room.id) === room && room.plan === opened && !room.closing
		&& !deletingChannels.has(room.id) && !member.data.closed
		&& room.members.get(member.data.client) === member;
	let typists = Typing.createTypingPresence({
		threadExists: rootId => opened.chat.entries.some(entry => entry.id === rootId),
		members: () => Rooms.get(room.id) === room && room.plan === opened ? room.members.values() : [],
		reads: async member => {
			if (!here(member)) return "denied";
			let access = await refreshAccess(member, true);
			if (access === "denied" && !member.data.closed) member.close(4403, "authorization expired");
			return access === "allowed" && !here(member) ? "denied" : access;
		},
		writes: async client => {
			let member = room.members.get(client);
			if (!member || !here(member)) return "denied";
			let access = await refreshAccess(member, true);
			if (access !== "allowed") return access;
			return member.data.canEdit && here(member) && !archivingChannels.has(room.id)
				? "allowed"
				: "denied";
		},
	});
	opened.chat.typists = typists;
	opened.chat.composing = (turn, writing) => typists.composing(undefined, turn, writing);
}

/** Who is in a document's conversation now; readers are not (see `Initiative.people`). */
function conversationPeople(room: Rooms.Room, opened: Service.Plan): Set<string> {
	if (Rooms.get(room.id) !== room || room.plan !== opened) return new Set();
	return Initiative.people(opened.chat, room.members.values());
}

/** Tells a document's Chat when one person is left in its conversation, or a second arrives. */
function announceAlone(room: Rooms.Room): void {
	let opened = room.plan;
	if (!opened || opened.parentChannelId || room.closing) return;
	Initiative.announceAlone(opened.chat, server, room.id, conversationPeople(room, opened));
}

function chat(
	room: Rooms.Room,
	ws: Socket,
	cause?: LeaseCause,
	requested?: RequestStarted,
): Chat.Room {
	return conversation(
		room,
		ws.data.sessionId,
		{
			id: ws.data.repositoryId,
			owner: ws.data.repositoryOwner,
			name: ws.data.repositoryName,
			defaultBranch: ws.data.repositoryDefaultBranch,
		},
		{ userId: ws.data.principalId, handle: ws.data.handle },
		cause,
		requested,
	);
}

/** A room's Chat, shared by browser messages and MCP handoffs. */
function conversation(
	room: Rooms.Room,
	claimantSessionId: string | undefined,
	repository: Chat.Room["repository"],
	person?: Payer,
	cause?: LeaseCause,
	requested?: RequestStarted,
): Chat.Room {
	// Whether this request's wait for the Planner ran out, which words its refusal at once.
	let wait = new RequestWait();
	let opened = room.plan!;
	let context: Chat.Room = conversationRuntime.bind({
		chat: opened.chat,
		plan: opened,
		server,
		room: room.id,
		tellAccount: (principalId, frame) => {
			if (Rooms.get(room.id) !== room || room.plan !== opened) return;
			for (let member of room.members.values()) {
				if (!member.data.closed && member.data.principalId === principalId) tell(member, frame);
			}
		},
		config,
		decide,
		auth: hostedAuth,
		claimantSessionId,
		...(person ? { person } : {}),
		repository,
		initiativePresent: (sessionId, actor) => {
			return Rooms.get(room.id) === room && room.plan === opened && !room.closing
				&& !archivingChannels.has(room.id) && !deletingChannels.has(room.id)
				&& [...room.members.values()].some(member =>
					!member.data.closed && member.data.canEdit && member.data.sessionId === sessionId
					&& Initiative.actor(member) === actor
				);
		},
		people: () => conversationPeople(room, opened),
		peopleChanged: () => announceAlone(room),
		initiativeAuthorize: async (sessionId, actor) => {
			let member = [...room.members.values()].find(member =>
				!member.data.closed && member.data.sessionId === sessionId
				&& Initiative.actor(member) === actor
			);
			if (!member || await refreshAccess(member, true) !== "allowed") return false;
			return !member.data.closed && member.data.canEdit
				&& room.members.get(member.data.client) === member
				&& Rooms.get(room.id) === room && room.plan === opened && !room.closing
				&& !archivingChannels.has(room.id) && !deletingChannels.has(room.id);
		},
		reactionAuthorize: async (sessionId, actor) => {
			let member = [...room.members.values()].find(member =>
				!member.data.closed && member.data.sessionId === sessionId
				&& Initiative.actor(member) === actor
			);
			// Read access is enough: this only keeps a reader's reaction from being answered after the
			// reader has left or lost it. It starts nothing and grants nothing.
			if (!member || await refreshAccess(member, true) !== "allowed") return false;
			return !member.data.closed && room.members.get(member.data.client) === member
				&& Rooms.get(room.id) === room && room.plan === opened && !room.closing
				&& !archivingChannels.has(room.id) && !deletingChannels.has(room.id);
		},
		// A Build kept for a sleeping Planner hears its draft turn's output, which keeps it waiting for it.
		turnOutput: () => buildHoldService?.heard(room.id),
		plannerNotAttached: plannerAttachments
			? () =>
				wait.refusal(plannerAttachments!, room.id, async () => {
					// On a runner that closes (its life is up, or its OS changed), it takes no new turn: the
					// next starts on a fresh pool machine.
					let askedBy = cause !== undefined && mayLease(cause) ? person?.userId : undefined;
					let ready = await plannerAttachments!.turnReady(
						room.id,
						async () => !!await experiments?.runnerTurnHeld(room.id, askedBy),
					);
					if (ready === "ready") return undefined;
					if (ready === "held") return refusal("runner-moving");
					let channel = await storage.channels.get(room.id);
					let path = channel
						? await documentUrl(channel, storage.channels)
						: `/channels/${room.id}`;
					return plannerNotAttached(
						room.id,
						new URL(path, hostedAuth.config.origin).href,
						`${repository.owner}/${repository.name}`,
					);
				})
			: undefined,
		plannerStarting: plannerAttachments && cause
			? by =>
				wait.starting(() => plannerStarting(room.parentChannelId ?? room.id, cause, by, requested))
			: undefined,
		...(experiments ? { setNeeds: experiments.setNeeds } : {}),
		aiAccount: plannerAttachments
			? userId =>
				aiCredentials ? aiAccountRefusal(aiCredentials, userId) : Promise.resolve(undefined)
			: undefined,
		// A message sent while a turn runs reaches it only where the harness takes input mid-run, and
		// only its own person's where each turn runs on its person's AI accounts.
		steers: () => plannerSteers(room.id),
		perPerson: () => plannerRunsPerPerson(config.harness, room.id),
		...(config.harness === "remote"
			? { plannerRefusal: (payer: Payer | undefined) => attachedLink(room.id)?.refusal(payer) }
			: {}),
		writes: (userId, sessionId, handle) => memberWrites(repository, userId, sessionId, handle),
		signedIn: (userId, sessionId) => senderSignedIn(storage, userId, sessionId, new Date()),
		// An MCP caller's instruction kept for its machine starts only while its caller still stands.
		callerStands: keptCallerStands(hostedAuth),
		// One whose caller is known to stand again, with nothing starting its machine, asks for it
		// through the line's one gate (`askForWaiting`).
		...(plannerAttachments
			? {
				askForWaiting: (item: Chat.Queued) =>
					askForWaiting(room, opened, repository, item, () => opened.chat.queue.includes(item)),
			}
			: {}),
		persist: chat => Service.persist(opened, chat),
		...(room.parentChannelId
			? {
				rootChannelId: room.parentChannelId,
				root: rootChat(room, room.parentChannelId, claimantSessionId, repository, person),
			}
			: {
				children: createChildDocuments({
					rootId: room.id,
					repositoryId: repository.id,
					channels: storage.channels,
					server,
					withChildPlan: withHeldPlan,
				}),
			}),
		modelChoice: payer => turnModel(modelChoices, room.id, payer),
		sessionChoice: payer => sessionModel(modelChoices, room.id, payer),
		commands: () => modelChoices.commands?.(room.id) ?? Promise.resolve(undefined),
		fileExists: (path, sessionId) => repositoryFiles.has(room.id, repository, sessionId, path),
		readsImages: userId => turnReadsImages(modelChoices, room.id, userId),
		activeOwner: () => ownerBindings!.resolve(room.id),
		ownerAvailable: () => ownerAvailable(room.id),
		unsentDecisions: decisions => unsentPlannerDecisions(opened, decisions),
		jobs: config.backgroundJobs ? jobService : undefined,
		references: referenceService,
		investigations: experiments
			? {
				async list() {
					return {
						investigations: (await experiments!.service.store.list(room.id))
							.filter(value => !value.spike)
							.sort((a, b) => Number(!!b.buildBlocker) - Number(!!a.buildBlocker))
							.map(
								value => ({
									id: value.id,
									brief: value.brief.slice(0, 400),
									state: value.state,
									revision: value.revision,
									buildBlocker: value.buildBlocker,
								}),
							),
					};
				},
				async read(id, dataset, offset = 0) {
					let value = await experiments!.service.store.get(id);
					if (!value || value.documentId !== room.id) throw new Error("Investigation unavailable");
					if (dataset) {
						let data = value.result?.datasets.find(item => item.key === dataset);
						if (!data) throw new Error("Dataset unavailable");
						let rows: typeof data.rows = [];
						for (let row of data.rows.slice(offset, offset + 50)) {
							if (JSON.stringify([...rows, row]).length > 40_000) break;
							rows.push(row);
						}
						if (!rows.length && offset < data.rows.length) {
							throw new Error(
								"This row exceeds the tool response limit. Inspect the dataset download or request a later offset.",
							);
						}
						return {
							...data,
							rows,
							totalRows: data.rows.length,
							nextOffset: offset + rows.length < data.rows.length
								? offset + rows.length
								: undefined,
						};
					}
					return {
						id: value.id,
						revision: value.revision,
						buildBlocker: value.buildBlocker,
						state: value.state,
						source: value.input?.source,
						report: value.result?.report.slice(0, 16_000),
						reportTruncated: (value.result?.report.length ?? 0) > 16_000,
						datasets: value.result?.datasets.map(data => ({
							key: data.key,
							title: data.title,
							rows: data.rows.length,
						})),
						decisions: value.decisions.slice(-10).map(decision => ({
							...decision,
							rationale: decision.rationale.slice(0, 2000),
							rationaleTruncated: decision.rationale.length > 2000,
						})),
					};
				},
				async propose(request) {
					// Like Research, investigations start only in a top-level document.
					if (room.parentChannelId) {
						throw new Error("Investigations start only in a top-level document, not a child.");
					}
					await experiments!.access(
						await hostedAuth.sessions.forUser(request.userId),
						room.id,
						true,
					);
					await experiments!.mutationAllowed(room.id);
					let hash = fingerprint([room.id, request.entryId, request.key]);
					let id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${
						hash.slice(17, 20)
					}-${hash.slice(20, 32)}`;
					let value = await experiments!.service.create(
						room.id,
						request.userId,
						request.brief,
						id,
						undefined,
						request.buildBlocker,
					);
					let placed: InvestigationPlacement | "closing" | "unopened" | "locked";
					try {
						placed = await placeInvestigationReference(room.id, value.id, request.after);
					} catch (error) {
						if (!(error instanceof Service.ImplementationActiveError)) throw error;
						placed = "locked";
					}
					if (placed !== "closing" && placed !== "unopened" && placed !== "locked") {
						return {
							id: value.id,
							state: value.state,
							placement: placed,
							message: placed === "present"
								? "Its card is already in the document. A person selects Run on it to execute."
								: placed === "anchored"
								? "Its card is now under the related block. A person selects Run on it to execute."
								: `Its card is at the end of the document${
									request.after ? " because the related block changed or repeats" : ""
								}. A person selects Run on it to execute.`,
						};
					}
					// A record without a card has nowhere to run from, so withdraw it.
					let withdrawn = await experiments!.service.stop(
						value.id,
						"cancelled",
						"Its card could not be placed.",
					).catch(() => value);
					return {
						id: value.id,
						state: withdrawn.state,
						placement: placed,
						message: placed === "locked"
							? "A build locked the document before its card was placed, so the proposal was withdrawn. Propose it again after the build."
							: placed === "closing"
							? "The document is closing, so its card was not placed and the proposal was withdrawn. Propose it again once the document is open."
							: "The document was not open to place its card, so the proposal was withdrawn. Propose it again while the document is open.",
					};
				},
				async setBuildBlocker(request) {
					await experiments!.access(
						await hostedAuth.sessions.forUser(request.userId),
						room.id,
						true,
					);
					if (
						deletingChannels.has(room.id) || archivingChannels.has(room.id)
						|| Rooms.get(room.id)?.closing
					) throw new Error("The document is closing");
					return withDocumentLock(room.id, async () => {
						await experiments!.mutationAllowed(room.id);
						let plan = Rooms.get(room.id)?.plan;
						if (!plan) throw new Error("The document is not open");
						return Service.exclusive(plan, async () => {
							if (
								request.reason
								&& !parse(Service.source(plan)).children.some(node =>
									node.type === "mdxJsxFlowElement" && node.name === "Investigation"
									&& node.attributes.some(attribute =>
										"name" in attribute && attribute.name === "id" && attribute.value === request.id
									)
								)
							) {
								throw new Error(
									"Place its investigation card in the document before requiring it for Build",
								);
							}
							return experiments!.service.setBuildBlocker(
								room.id,
								request.id,
								request.revision,
								request.reason,
							);
						});
					});
				},
			}
			: undefined,
		hold: () => {
			let held = Rooms.hold(room.id);
			return () => {
				held.release();
				evict(held.room);
			};
		},
		createDocument: config.agent
			? request => createNewDocument(plannerDocuments(), { ...request, sourceId: room.id })
			: undefined,
		orchestrate: config.agent
			? request => orchestrate(createdDocuments(), { ...request, sourceId: room.id })
			: undefined,
		createResearch: config.agent
			? async request => {
				let service = researchService;
				if (!service) throw new Error("research workspaces are unavailable");
				let created;
				try {
					created = await service.startPlannerInline({
						channelId: room.id,
						question: request.question,
						originMessageId: request.entryId,
						requestedBy: request.userId,
						requestedByHandle: request.handle,
						beforeStart: () => ownerAvailable(room.id),
						placeReference: id => placeResearchReference(room.id, id),
					});
				} catch (err) {
					if (err instanceof ResearchWorkspaceError && err.code === "not-ready") {
						scheduleResearchRecovery(1);
					}
					throw err;
				}
				return {
					workspaceId: created.request.id,
					state: created.request.state,
					stage: created.request.stage,
				};
			}
			: undefined,
	});
	return Threads.bindTopLevel(context);
}

/**
 * A message an earlier release held for a machine is left as an ordinary posted message: nothing
 * is held now, so it is never taken by a Planner, and its row is closed. Only the holder of the
 * writer lease changes it, so an old process serving beside this one is never changed under it.
 */
async function retireHeldMessages(): Promise<void> {
	let lease = writerLease.held;
	if (!lease) return;
	let retired = await storage.deferredTurns.retire(lease, new Date());
	if (retired > 0) {
		console.log(
			`chopin: ${retired} message(s) an earlier release held for a Planner were left as ordinary messages`,
		);
	}
}

/**
 * Open-card summaries written before migration 058, or by an earlier release committing beside
 * this one, are filled again in batches once this process holds the writer lease, so no earlier
 * release can leave one stale after; an inbox read fills any it meets first.
 */
async function fillOpenCardSummaries(): Promise<void> {
	if (!writerLease.held) return;
	let repaired = 0;
	let after: string | undefined;
	do {
		let batch = await storage.decisionInbox.backfill(after, 200);
		repaired += batch.repaired;
		after = batch.next;
	} while (after && writerLease.held);
	if (repaired > 0) console.log(`chopin: filled ${repaired} open decision summaries`);
}

/**
 * The settled decisions a search of the Decisions inbox reads, for documents written before
 * migration 061 or by an earlier release, are written again in batches once this process holds
 * the writer lease; until then a search leaves out the ones not yet written.
 */
async function fillDecisionHistory(): Promise<void> {
	if (!writerLease.held) return;
	let repaired = 0;
	let after: string | undefined;
	do {
		let batch = await storage.decisionInbox.backfillHistory(after, 200);
		repaired += batch.repaired;
		after = batch.next;
	} while (after && writerLease.held);
	if (repaired > 0) console.log(`chopin: wrote the settled decisions of ${repaired} documents`);
}

/**
 * An AI request an earlier release sent and never recorded the end of is marked unknown: its
 * process stopped between the send and the record. Only the holder of the writer lease does it.
 */
async function retireAiRequests(): Promise<void> {
	let retired = await aiUsage?.retire() ?? 0;
	if (retired > 0) {
		console.log(`chopin: ${retired} AI request(s) an earlier release sent ended unrecorded`);
	}
}

/**
 * Whether a waiting message's sender may still edit its document (`chat/sender-access.ts`): their
 * own login where this process has one, else the GitHub App; `undefined` where neither can say.
 */
function memberWrites(
	repository: Chat.Room["repository"],
	userId: string,
	sessionId: string | undefined,
	handle: string,
): Promise<boolean | undefined> {
	let documents = plannerDocuments();
	return senderWrites(
		{
			login: documents.login,
			repository: documents.repository,
			...(githubApp ? { app: githubApp } : {}),
		},
		repository,
		userId,
		sessionId,
		handle,
	);
}

/**
 * Asks for the document's Planner for `item`, waiting in `room`'s line, through the line's one gate
 * (`chat/line-ask.ts`): `current` says whether it still waits where it must. Once it asked, what
 * waits for that Planner may run on it too. Says how the gate ended.
 */
function askForWaiting(
	room: Rooms.Room,
	opened: Service.Plan,
	repository: Chat.Room["repository"],
	item: Chat.Queued,
	current: () => boolean,
): Promise<WaitingAsked> {
	let channelId = room.id;
	return askThroughGate({
		attached: () => !plannerAttachments || plannerAttachments.attached(channelId),
		current: () =>
			current() && Rooms.get(channelId) === room && room.plan === opened && !opened.chat.closed,
		entry: () => opened.chat.entries.find(value => value.id === item.entry),
		writes: waiting => memberWrites(repository, waiting.userId, waiting.sessionId, waiting.handle),
		stands: keptCallerStands(hostedAuth),
		ask: async userId => {
			await experiments?.plannerAsked(channelId, "queued-message", userId);
			// It asks for the Planner again, for its sender: what waits for one may run on it too.
			void pendingSystemInstructions.requested(channelId, hostedAuth.clock()).catch(err =>
				console.error("chopin: could not hand an automatic instruction to the Planner -", err)
			);
		},
	}, item);
}

/**
 * Starts the messages a document's open Chat, and its threads, keep waiting in line, if nothing
 * holds them: after the document opens again, after a restart or hand-over, or once its machine
 * attaches. Their turns run in the repository the first of them was sent for.
 */
async function resumeLine(channelId: string, threads = false): Promise<void> {
	if (!config.agent || deletingChannels.has(channelId) || archivingChannels.has(channelId)) return;
	let room = Rooms.get(channelId);
	let opened = room?.plan;
	if (!room || !opened || opened.chat.closed || opened.parentChannelId) return;
	let waiting = () => opened.chat.queue[0] ?? Threads.waitingMessage(opened.chat);
	let first = waiting();
	if (!first && !threads && !opened.chat.staleRows?.length) return;
	// A document archived while its Chat was closed keeps no line: what waited is let go, saying so,
	// and never started.
	let channel = await storage.channels.get(channelId).catch(() => undefined);
	if (channel?.archivedAt) {
		if (opened.chat.queue.length > 0) {
			await Chat.letGoQueued(
				{ chat: opened.chat, plan: opened, server, room: channelId, auth: hostedAuth },
				"archived",
			).catch(err => console.error("chopin: could not let an archived document's line go -", err));
		}
		return;
	}
	let repository = first?.repository;
	if (!repository && threads) {
		let rows = await storage.chatQueue.list(channelId).catch(() => []);
		repository = rows.find(row => row.repository)?.repository;
	}
	if (!repository) {
		let binding = await ownerBindings?.resolve(channelId);
		repository = binding?.repository;
		binding?.release();
	}
	if (!repository || Rooms.get(channelId) !== room || room.plan !== opened) return;
	let context = conversation(room, undefined, repository);
	if (threads) await Threads.loadLines(context);
	// What waited its hour for its machine ends before it asks for the Planner again.
	let at = Date.now();
	await Threads.endWaitingForMachine(
		context,
		Chat.machineDidntStart(),
		entry => Chat.machineWaitOver(entry, at),
	);
	// So does an MCP caller's kept instruction whose caller ended: it asks for no machine.
	await Chat.letGoEndedCallers(context);
	// The first message the line's gate lets ask for the Planner asks, as its sender's request: one
	// held, refused, or past its hour asks for nothing, and the next may, so one sender's trouble
	// leaves no one else's message without a machine.
	let thread = Threads.waitingMessage(opened.chat);
	for (let item of [...opened.chat.queue, ...(thread ? [thread] : [])]) {
		let asked = await askForWaiting(
			room,
			opened,
			repository,
			item,
			() => opened.chat.queue.includes(item) || Threads.waitingMessage(opened.chat) === item,
		);
		if (asked === "asked" || asked === "attached") break;
	}
	Chat.resume(context);
}

/**
 * Opens every document whose running turn the process before handed over (`turn-handover`), so its
 * Chat holds the turn open for its client before anything waiting in its line can start, and keeps
 * the document open until the turn has ended, taken back or not. Resolves once each is held open.
 */
async function adoptHandedTurns(): Promise<void> {
	if (!config.agent || !writerLease.held) return;
	for (let id of handedTurnChannels()) {
		if (deletingChannels.has(id) || archivingChannels.has(id)) {
			handedTurn(id)?.end("ended");
			continue;
		}
		await withDocumentTransition(id, async () => {
			await Rooms.get(id)?.closing;
			let held = Rooms.hold(id);
			let ending: Promise<void>;
			try {
				await plan(held.room, server);
				let channel = await storage.channels.get(id);
				if (!channel) throw new Error("the document is gone");
				// Its default branch is read with the owner's login, once the client is back.
				let context = conversation(held.room, undefined, {
					id: channel.repositoryId,
					owner: channel.repositoryOwner,
					name: channel.repositoryName,
					defaultBranch: "",
				});
				ending = Chat.adopt(context, async () => {
					let binding = await ownerBindings?.resolve(id);
					binding?.release();
					return binding?.repository;
				});
			} catch (err) {
				held.release();
				evict(held.room);
				throw err;
			}
			void ending.finally(() => {
				held.release();
				evict(held.room);
			});
		}).catch(err => {
			console.error(`chopin: could not hold open the turn handed over in ${id} -`, err);
			handedTurn(id)?.end("ended");
		});
	}
}

/**
 * Sends each comment to the Planner that a writer's stop kept from its turn, once, as its sender's
 * (`Comments.resume`): when its document opens here as the writer's, and again when a Planner
 * attaches, since one waits for a Planner.
 */
async function resumeComments(channelId: string): Promise<void> {
	if (!config.agent || !writerLease.held) return;
	if (deletingChannels.has(channelId) || archivingChannels.has(channelId)) return;
	let room = Rooms.get(channelId);
	let opened = room?.plan;
	if (!room || !opened || opened.chat.closed || opened.parentChannelId) return;
	if (!Comments.resending(opened)) return;
	await Comments.resume(opened, mark =>
		conversation(
			room,
			mark.sessionId,
			mark.repository,
			{ userId: mark.userId, handle: mark.handle },
			"comment-send",
		));
}

/**
 * Opens every document whose Chat, or one of its threads, kept messages waiting in line, and starts
 * them, so no one has to open it first.
 */
async function resumeWaitingChats(): Promise<void> {
	if (!config.agent || !writerLease.held) return;
	let ids = await storage.chatQueue.channels();
	for (let id of ids) {
		if (deletingChannels.has(id) || archivingChannels.has(id)) continue;
		await withDocumentTransition(id, async () => {
			await Rooms.get(id)?.closing;
			let held = Rooms.hold(id);
			try {
				await plan(held.room, server);
				await resumeLine(id, true);
			} finally {
				held.release();
				evict(held.room);
			}
		}).catch(err => console.error(`chopin: could not start the messages waiting in ${id} -`, err));
	}
	if (ids.length) console.log(`chopin: resumed ${ids.length} document(s) with messages waiting`);
}

/**
 * Open a root's room and its Chat, holding it, and `alsoHold`, until `release`.
 *
 * Refuses a root being archived or deleted rather than reopening it.
 */
async function openRootChat(
	rootId: string,
	claimantSessionId: string | undefined,
	repository: Chat.Room["repository"],
	person: Payer | undefined,
	alsoHold?: string,
	cause?: LeaseCause,
	requested?: RequestStarted,
): Promise<{ context: Chat.Room; release: () => void }> {
	if (deletingChannels.has(rootId) || archivingChannels.has(rootId)) {
		throw new Error("the root document is unavailable");
	}
	await Rooms.get(rootId)?.closing;
	let holds = [Rooms.hold(rootId), ...alsoHold ? [Rooms.hold(alsoHold)] : []];
	let release = () => {
		for (let hold of holds) {
			hold.release();
			evict(hold.room);
		}
	};
	try {
		await plan(holds[0]!.room, server);
		// The person whose action this is: work it sets off runs on their AI accounts.
		return {
			context: conversation(
				holds[0]!.room,
				claimantSessionId,
				repository,
				person,
				cause,
				requested,
			),
			release,
		};
	} catch (err) {
		release();
		throw err;
	}
}

function invokeDocumentPlanner(input: PlannerInvocation) {
	return afterPlannerRequest(requested =>
		invokeRouted({
			channels: storage.channels,
			deleting: id => deletingChannels.has(id) || archivingChannels.has(id),
			transition: withDocumentTransition,
			open: (rootId, request) =>
				openRootChat(
					rootId,
					request.session?.session.id,
					request.repository,
					{ userId: request.user.id, handle: request.user.login },
					undefined,
					request.system ? "system" : "chat-send",
					requested,
				),
			plannerAccount: rootId => plannerAttachments?.holding(rootId)?.userId,
			systemTurns,
			systemInstructions: pendingSystemInstructions,
		}, input)
	);
}

/**
 * Starts a waiting automatic instruction's own turn, and says once its prompt went out or could
 * not: a notice already in Chat says only that an earlier attempt began, so its turn starts again
 * without a second notice.
 */
async function deliverSystemInstruction(
	row: PendingSystemInstruction,
	sending: () => Promise<boolean>,
): Promise<SystemDelivery> {
	let { channelId, id, instruction } = row;
	let discard = (
		reason: "document-unavailable" | "caller-not-authorized" | "expired" | "stopped",
	) => {
		console.info(
			`chopin: automatic Planner instruction dropped document=${channelId} reason=${reason}`,
		);
		return "done" as const;
	};
	let sent = Promise.withResolvers<Chat.Sent>();
	let unstarted = await withDocumentTransition(channelId, async (): Promise<
		SystemDelivery | undefined
	> => {
		let channel = await storage.channels.get(channelId);
		if (
			!channel || channel.archivedAt || channel.parentChannelId || deletingChannels.has(channelId)
		) {
			return discard("document-unavailable");
		}
		if (instruction.focus) {
			let child = await storage.channels.get(instruction.focus.channelId);
			if (!child || child.archivedAt || child.parentChannelId !== channelId) {
				return discard("document-unavailable");
			}
		}
		if (!await plannerReady(channelId) || plannerAttachments?.busy(channelId)) return "later";
		if (
			!mayInvokeSystem(
				channel.createdBy,
				plannerAttachments?.holding(channelId)?.userId,
				instruction.userId,
			)
		) {
			return discard("caller-not-authorized");
		}
		let owner = await ownerBindings?.resolve(channelId);
		if (!owner) return "later";
		let repository = owner.repository;
		owner.release();
		let writes = await memberWrites(repository, instruction.userId, undefined, instruction.handle);
		if (writes !== true) return writes === false ? discard("caller-not-authorized") : "later";
		if (row.expiresAt <= hostedAuth.clock()) return discard("expired");
		let { context, release } = await openRootChat(channelId, undefined, repository, undefined);
		let started = false;
		try {
			if (row.expiresAt <= hostedAuth.clock()) return discard("expired");
			if (context.chat.pendingSends || context.chat.queue.length) return "later";
			let refusal = await Chat.invoke(
				context,
				{ id: instruction.userId, login: instruction.handle },
				instruction.text,
				undefined,
				instruction.focus,
				release,
				`Automatic follow-up requested by @${instruction.handle}.`,
				{
					entryId: id,
					expiresAt: row.expiresAt.getTime(),
					sending: { begin: sending, outcome: sent.resolve },
				},
			);
			started = !refusal;
			if (started) return undefined;
			return row.expiresAt <= hostedAuth.clock() ? discard("expired") : "later";
		} finally {
			if (!started) release();
		}
	});
	if (unstarted) return unstarted;
	let outcome = await sent.promise;
	if (outcome === "stopped") return discard("stopped");
	if (outcome === "unknown") {
		console.info(
			`chopin: automatic Planner instruction may have reached the Planner document=${channelId}`,
		);
	}
	return outcome === "unsent" ? "unsent" : "done";
}

/**
 * A child room's way to its root's Chat.
 *
 * Opening the root holds both rooms, so the root's turn and the child's thread
 * it answers stay loaded until that instruction's own turn has ended. The
 * turn runs under the root's Planner owner or the sender's session, exactly as
 * a comment in the root does; the sender's write access was checked on the child.
 */
function rootChat(
	child: Rooms.Room,
	rootId: string,
	claimantSessionId: string | undefined,
	repository: Chat.Room["repository"],
	person: Payer | undefined,
): Chat.RootChat {
	return createRootChat({
		rootId,
		childId: child.id,
		repositoryId: repository.id,
		channels: storage.channels,
		open: () => openRootChat(rootId, claimantSessionId, repository, person, child.id),
		live: () => Rooms.get(rootId)?.plan?.chat,
	});
}

async function closeRoom(room: Rooms.Room, force = false): Promise<void> {
	if (room.closing) return room.closing;
	let closing = withDocumentLock(room.id, async () => {
		if (!force && (room.members.size > 0 || room.holds)) return;
		let held = room.plan;
		room.plan = undefined;
		if (held) {
			let stopped = conversationRuntime.stop(held);
			await stopped;
			await Service.close(held);
		}
		if (force || room.members.size === 0) {
			Rooms.forget(room);
		}
	});
	room.closing = closing;
	try {
		await closing;
	} finally {
		if (room.closing === closing) room.closing = undefined;
	}
}

/**
 * What a Planner request is refused with while the document has no Planner attached: that its
 * machine is away, that a machine is still starting it, or how to get one.
 */
async function plannerNotAttached(
	channelId: string,
	url: string,
	repository: string,
): Promise<Refusal> {
	let unavailable = plannerAttachments?.unavailable(channelId);
	if (unavailable) return unavailable;
	let starting = await experiments?.plannerStarting(channelId);
	if (starting) return startingRefusal(starting.failure, starting.waiting);
	return notAttachedRefusal(url, repository, !!experiments?.plannerMachines);
}

async function plannerReady(channelId: string): Promise<boolean> {
	return await plannerAttachments?.turnReady(
		channelId,
		async () => !!await experiments?.runnerTurnHeld(channelId),
	) === "ready";
}

/** The asks of each document's Planner under way (`askPlanner`). */
const plannerAsks = new PlannerAsks();

/** Told as a request asks for the document's Planner; `since` is when the request began (`performance.now()`). */
type RequestStarted = ((channelId: string, at: Date) => void) & { since?: number };

/**
 * Runs a person's action that may ask for the document's Planner: see `during`. The time it began
 * goes with it, so its wait for a Planner counts from then (`PLANNER_ANSWER_MS`).
 */
function afterPlannerRequest<T>(run: (started: RequestStarted) => Promise<T>): Promise<T> {
	let since = performance.now();
	return pendingSystemInstructions.during(requested => run(Object.assign(requested, { since })));
}

/**
 * A Build plan press while the document has no Planner to draft its tasks: admitted by the hold
 * service (`BuildHolds.admit`), which asks for one, as the press may (`build`), and keeps the press
 * until it runs; answers the kept press, or why it was refused.
 */
async function holdBuildPress(
	ws: Socket,
	frame: { rid: string; requestId: string; planRevision: number },
	room: Rooms.Room,
	holds: BuildHolds,
	/** When it was pressed and its presser's generation then, read before its sign-in was checked again. */
	pressed?: { asked: string; generation?: number },
): Promise<void> {
	let opened = room.plan!;
	let wait = new RequestWait();
	let admitted = await holds.admit({
		press: {
			channelId: room.id,
			id: frame.requestId,
			userId: ws.data.principalId,
			handle: ws.data.handle,
			repository: {
				id: ws.data.repositoryId,
				owner: ws.data.repositoryOwner,
				name: ws.data.repositoryName,
				defaultBranch: ws.data.repositoryDefaultBranch,
			},
			planRevision: frame.planRevision,
			...(opened.builds.length ? { afterBuild: opened.builds.at(-1)!.id } : {}),
			// A Build plan press builds a stopped build's tasks again.
			...(pressed ? { options: { retry: true, ...pressed } } : {}),
		},
		current: () => opened.revision,
		// The press is kept within a Planner request's bound however long asking takes, which goes
		// on by itself; one that ran out is not held up again by the lookups that word a refusal.
		ask: async () => {
			await afterPlannerRequest(requested =>
				wait.asking(
					signal => askPlanner(room.id, "build", ws.data.principalId, requested, signal),
					answerBy(requested.since ?? performance.now()),
				)
			);
		},
		refusal: async () => {
			let diagnose = async () => await chat(room, ws).plannerNotAttached?.();
			return plannerAttachments ? wait.refusal(plannerAttachments, room.id, diagnose) : diagnose();
		},
		sessionId: ws.data.sessionId,
	});
	if (admitted.kind === "stale") {
		fail(ws, frame.rid, DOCUMENT_CHANGED_AS_PRESSED);
		return;
	}
	if (admitted.kind === "signed-out") {
		fail(ws, frame.rid, PRESSER_SIGNED_OUT);
		return;
	}
	if (admitted.kind === "refused") {
		let { refusal } = admitted;
		fail(ws, frame.rid, refusal.message, "planner-not-attached", refusal.reason);
		return;
	}
	reply(ws, frame.rid, { kind: "implementation:draft", ts: 0, held: admitted.held });
}

/**
 * Asks for the document's Planner for `cause`, then, while a machine is starting it, waits for it to
 * attach, never past `PLANNER_ANSWER_MS` from when the request began (`requested.since`), so it is
 * answered, refused as still starting if need be, before its caller gives up.
 */
async function plannerStarting(
	channelId: string,
	cause: LeaseCause,
	by?: string,
	requested?: RequestStarted,
): Promise<boolean> {
	if (!plannerAttachments) return true;
	return await untilAnswer(
		plannerAttachments,
		channelId,
		signal => askPlanner(channelId, cause, by, requested, signal),
		answerBy(requested?.since ?? performance.now()),
	);
}

/**
 * Asks for the document's Planner for `cause`, which only a person's action may (`mayLease`):
 * true when a machine is starting it now, which may attach in a moment.
 */
async function askPlanner(
	channelId: string,
	cause: LeaseCause,
	by?: string,
	requested?: RequestStarted,
	signal?: AbortSignal,
): Promise<boolean | undefined> {
	if (!plannerAttachments || !mayLease(cause)) return false;
	requested?.(channelId, hostedAuth.clock());
	// One ask at a time for the same document, cause and person: one a request was let go of at its
	// bound still runs, and the next joins it rather than start another under the pool's locks. A
	// different cause or person, such as an explicit Retry, asks on its own (`PlannerAsks`).
	return await plannerAsks.ask(
		`${channelId}\n${cause}\n${by ?? ""}`,
		() => askPlannerOnce(channelId, cause, by),
		signal,
	);
}

/** `askPlanner`'s asking itself, once at a time per document. */
async function askPlannerOnce(
	channelId: string,
	cause: LeaseCause,
	by: string | undefined,
): Promise<boolean> {
	if (!plannerAttachments) return false;
	// A message to its Planner fixes its document's OS from now on, whether or not it runs yet; its
	// first turn does too (`runnerTurnStart`), so one this can't fix still is before it runs.
	await experiments?.fixOs(channelId).catch(err =>
		console.error("chopin: could not fix a document's OS as its Planner was asked -", err)
	);
	return await askOnce(
		plannerAttachments,
		channelId,
		async () => await experiments?.plannerAsked(channelId, cause, by),
		async () => {
			if (!experiments) return false;
			await experiments.plannerAsked(channelId, cause, by);
			let starting = await experiments.plannerStarting(channelId);
			let phase = starting?.waiting === undefined
				? undefined
				: (await experiments.runnerStatus(channelId))?.phase;
			if (
				!starting
				|| (starting.waiting !== undefined && phase !== "starting" && phase !== "connecting")
			) {
				return false;
			}
			void plannerAiReady(channelId);
			return true;
		},
	);
}

/**
 * A machine is starting a document's Planner: GitHub is asked now, while it starts, about the Copilot
 * access of the machine's own token (and its owner admitted again), as the launches the Planner asks
 * for once attached would ask, so the catalog launch that lists its models finds the answer held
 * instead of waiting on GitHub. A failure here is the launch's to meet and say.
 */
async function plannerAiReady(channelId: string): Promise<void> {
	try {
		let starting = await experiments?.plannerStarting(channelId);
		if (!starting || !aiCredentials) return;
		let machine = await storage.machines.get(starting.machineId);
		let owner = machine && !machine.revokedAt ? machineUser(machine) : undefined;
		if (owner !== undefined) await aiCredentials.available(owner, machine!.id);
	} catch {
		// Nothing is kept from a question that failed; the launch asks again.
	}
}

/** Who holds the document's Planner, or whose machine is starting it when nobody does. */
async function plannerStatus(
	channelId: string,
	known?: ChannelRecord,
): Promise<PlannerAttachment> {
	let status = plannerAttachments!.status(channelId);
	if (status.state !== "none") return status;
	return plannerAttachment(status, await experiments?.plannerStarting(channelId, known));
}

/**
 * The current token of the document's Planner owner, whose account a Copilot SDK Planner's models
 * are listed for, or none while nobody owns it. Listing only reads, so the binding is let go at once.
 */
async function plannerOwnerToken(channelId: string): Promise<string | undefined> {
	let binding = await ownerBindings?.resolve(channelId);
	try {
		return binding?.currentToken();
	} finally {
		binding?.release();
	}
}

/**
 * A document's Planner model choice: the catalog its harness reports (an attached client's own
 * under `HARNESS=remote`, its Planner owner's Copilot models under `copilot-sdk`) and the choice
 * stored for it. Nothing is offered with `AGENT=off`.
 */
const modelChoices: ModelChoiceDeps = {
	catalog: async channelId =>
		config.agent
			? plannerCatalog(config.harness, channelId, config.model || undefined, {
				token: () => plannerOwnerToken(channelId),
				changed: () => announceModel(channelId),
			})
			: undefined,
	commands: async channelId => {
		if (!config.agent) return undefined;
		let channel = await storage.channels.get(channelId);
		if (!channel) return undefined;
		return plannerCommands(config.harness, channelId, {
			owner: channel.repositoryOwner,
			name: channel.repositoryName,
		});
	},
	known: channelId => plannerOfferKnown(config.harness, channelId),
	outdated: channelId => plannerOutdated(config.harness, channelId),
	offered: channelId => plannerOffered(config.harness, channelId),
	incoming: channelId =>
		plannerOfferIncoming(
			config.harness,
			channelId,
			(plannerAttachments?.status(channelId).state ?? "none") !== "none",
		),
	fellBack: channelId => {
		if (plannerRanWithoutOffer(config.harness, channelId)) announceModel(channelId);
	},
	// The document's own list for the account, else the account's last on any document, of the
	// accounts they have now.
	lastKnown: async (channelId, userId) =>
		config.agent && config.harness === "remote"
			? keptList(storage, channelId, userId, accountsChangedAt.get(userId))
			: undefined,
	// Under the Copilot SDK, a person's own models are those Copilot offers their GitHub sign-in.
	accounts: async (userId, waitMs = ACCOUNT_LIST_WAIT_MS) => {
		if (config.harness !== "copilot-sdk") return accountLists?.read(userId, waitMs);
		if (!config.agent) return undefined;
		let login = await hostedAuth.sessions.forUser(userId);
		return login ? copilotModels(login.access.token, config.model || undefined) : undefined;
	},
	// Where each turn runs on its own person's AI accounts, the machine's list is its person's; a
	// Copilot SDK Planner's, its owner's sign-in's, is nobody else's either.
	copilot: config.harness === "copilot-sdk",
	holder: channelId => {
		if (!config.agent) return undefined;
		if (config.harness === "copilot-sdk") return null;
		let link = config.harness === "remote" ? attachedLink(channelId) : undefined;
		return link?.perPerson ? link.account : undefined;
	},
	storage,
	lease: () => {
		if (!writerLease.held) throw new Error("storage writer lease is unavailable");
		return writerLease.held;
	},
};

/**
 * Tell everyone in the document what its Planner can be set to run and what it is set to. It goes
 * through the same order as a choice, so it never tells the room an older choice after a newer one.
 */
function announceModel(channelId: string, waited = false): void {
	let room = Rooms.get(channelId);
	if (!room || room.parentChannelId || cutting) return;
	if (!modelKnownSoon(channelId, waited)) return;
	void publishModelState(modelChoices, channelId, async (state, personal) => {
		if (!server || cutting) return;
		if (!personal) return broadcast(server, channelId, state);
		// Each person is told the list last reported for their own account, and nobody else's.
		for (let ws of room.members.values()) {
			let own = await personal(ws.data.principalId);
			if (!cutting && !ws.data.closed && room.members.get(ws.data.client) === ws) tell(ws, own);
		}
	}).catch(err => console.error("chopin: could not announce a document's model choice -", err));
}

/** Documents whose model state waits, a bounded time, for their client's first report. */
const awaitingOffers = new Set<string>();

/**
 * Whether the room may be told the document's model state now. While its Planner is on its way
 * back through a hand-over window, what it offers isn't known here yet: the room keeps what it was
 * told until the Planner resumes or the window runs out, either of which announces it again. Once
 * attached, a client that offered its models is waited for until its first report
 * (`catalogChanged` announces it), or for as long as a turn waits for it (`plannerOffered`), so
 * nobody is told their own accounts' list for the moment in between. `waited` is that wait over.
 */
function modelKnownSoon(channelId: string, waited = false): boolean {
	if (plannerAttachments?.reconnecting(channelId)) return false;
	if (waited || !plannerFirstOfferPending(config.harness, channelId)) return true;
	if (!awaitingOffers.has(channelId)) {
		awaitingOffers.add(channelId);
		void plannerOffered(config.harness, channelId).catch(err =>
			console.warn(`chopin: could not wait for Planner model offer for ${channelId} -`, err)
		).finally(() => {
			awaitingOffers.delete(channelId);
			if (plannerFirstOfferPending(config.harness, channelId)) announceModel(channelId, true);
		});
	}
	return false;
}

/**
 * How long a composer's model state waits for a person's list from their accounts that is being
 * computed; one that takes longer is told when it is ready (`announceModels`).
 */
const ACCOUNT_LIST_WAIT_MS = 400;

/** Tell each document a person has open what its Planner can be set to run, as they see it now. */
function announceModels(userId: string): void {
	for (let room of Rooms.all()) {
		if ([...room.members.values()].some(ws => ws.data.principalId === userId)) {
			announceModel(room.id);
		}
	}
}

/** The models each document's Planner last reported for each account, kept for its composer. */
const keptModels = lastModels({
	storage,
	lease: () => writerLease.held,
	operatorModel: config.model || undefined,
});

/** Each document's latest status announcement, so an earlier one that resolves later is dropped. */
let plannerAnnouncements = new Map<string, number>();

/** Each document's latest runner announcement, so an earlier one that resolves later is dropped. */
let runnerAnnouncements = new Map<string, number>();
/** What each open document's room was last told of its runner: the same is not said again. */
let runnersSaid = new Map<string, string>();

/** Tell everyone in the document the OS its runner runs and how far that runner has come. */
function announceRunner(channelId: string): void {
	channelEpochs.mark(channelId);
	if (!experiments || !Rooms.get(channelId)) {
		runnersSaid.delete(channelId);
		return;
	}
	let turn = (runnerAnnouncements.get(channelId) ?? 0) + 1;
	runnerAnnouncements.set(channelId, turn);
	void experiments.runnerStatus(channelId).then(runner => {
		if (runnerAnnouncements.get(channelId) !== turn) return;
		runnerAnnouncements.delete(channelId);
		let said = JSON.stringify(runner ?? null);
		if (runnersSaid.get(channelId) === said) return;
		runnersSaid.set(channelId, said);
		if (runner && server && !cutting) {
			broadcast(server, channelId, { kind: "session:runner", ts: 0, ...runner });
		}
	}, err => {
		if (runnerAnnouncements.get(channelId) === turn) runnerAnnouncements.delete(channelId);
		console.error("chopin: could not announce a document's runner -", err);
	});
}

/** How often waiting messages are looked at for having waited an hour for their machine. */
const MACHINE_WAIT_SWEEP_MS = 60_000;

/**
 * Has a document's lines, in its Chat and its threads, read again how its Planner's start stands,
 * without asking for the Planner: what waits for its machine (`Queued.machine`) ends once nothing
 * is starting it, or once its hour is up (`startQueued`), and otherwise waits on.
 */
async function checkMachineWait(channelId: string): Promise<void> {
	let room = Rooms.get(channelId);
	let opened = room?.plan;
	if (!room || !opened || opened.chat.closed || opened.parentChannelId) return;
	let repository = (opened.chat.queue[0] ?? Threads.waitingMessage(opened.chat))?.repository;
	if (!repository) return;
	await Threads.resumeLines(conversation(room, undefined, repository));
}

/** Tell everyone in the document who holds its Planner now, or whose machine is starting it. */
function announcePlanner(channelId: string): void {
	// Its Planner attaching is its runner's first launch started, or not.
	announceRunner(channelId);
	if (!plannerAttachments || !Rooms.get(channelId)) return;
	let turn = (plannerAnnouncements.get(channelId) ?? 0) + 1;
	plannerAnnouncements.set(channelId, turn);
	void plannerStatus(channelId).then(planner => {
		if (plannerAnnouncements.get(channelId) !== turn) return;
		plannerAnnouncements.delete(channelId);
		if (server && !cutting) {
			broadcast(server, channelId, { kind: "session:planner", ts: 0, planner });
		}
		// Messages that wait for this machine end as failed, with Retry, once its start failed.
		if (planner.state === "starting" && planner.failure) {
			void checkMachineWait(channelId).catch(err =>
				console.error("chopin: could not end messages whose machine didn't start -", err)
			);
		}
	}, err => {
		if (plannerAnnouncements.get(channelId) === turn) plannerAnnouncements.delete(channelId);
		console.error("chopin: could not announce a document's Planner -", err);
	});
}

function evict(room: Rooms.Room): void {
	if (room.eviction || room.members.size > 0 || room.holds) return;
	room.eviction = setTimeout(() => {
		room.eviction = undefined;
		if (room.members.size > 0 || room.holds) return;
		void closeRoom(room).catch(err => {
			console.error("chopin: room close failed -", err);
		});
	}, EVICT_MS);
}

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Whether this socket may start Planner work in this room now.
 *
 * A Planner turn spends the claimant's entitlement and can edit the document,
 * so access is rechecked at the moment of asking rather than trusted from the
 * upgrade, and the room must still be the one the socket joined.
 */
async function plannerWritable(
	room: Rooms.Room,
	ws: Socket,
	rid: string,
	write = true,
): Promise<boolean> {
	let opened = await readyPlan(room);
	if (!opened) {
		fail(ws, rid, "document is unavailable", deletingChannels.has(room.id) ? undefined : PASSING);
		return false;
	}
	let access = await refreshAccess(ws);
	if (access === "unavailable") {
		fail(ws, rid, "authorization is temporarily unavailable", PASSING);
		return false;
	}
	if (access === "denied") {
		fail(ws, rid, "authorization expired");
		ws.close(4403, "authorization expired");
		return false;
	}
	if (write && !ws.data.canEdit) {
		fail(ws, rid, "repository write access is required");
		return false;
	}
	if (
		Rooms.get(room.id) !== room || room.plan !== opened
		|| room.closing || archivingChannels.has(room.id) || deletingChannels.has(room.id)
		|| ws.data.closed || ws.data.room !== room.id
		|| room.members.get(ws.data.client) !== ws
	) {
		// An archived or deleted document is final; a room that is only being replaced is not.
		let final = archivingChannels.has(room.id) || deletingChannels.has(room.id);
		fail(ws, rid, "document is unavailable", final ? undefined : PASSING);
		return false;
	}
	return true;
}

/** Tabs whose socket sent more than the intake holds, turned away a while so an older page doesn't send it again at once. */
const overflowed = new Overflowed();

/** What letting a frame into its room reads of this process (`admitFrame`). */
const admitting: Admitting = {
	cutting: () => cutting,
	rooms: id => Rooms.get(id),
	deleting: id => deletingChannels.has(id),
	viewer: kind => VIEWER_ALLOWED.has(kind),
	access: refreshAccess,
	fail,
};

async function receive(ws: Socket, raw: string): Promise<void> {
	let frame = incomingFrame(raw);
	if (!frame) return;
	let incoming = frame;
	// Checked again as it is handled, with nothing awaited between: what changed while it waited counts.
	let enter = (room: Rooms.Room) =>
		letIn(ws, incoming, room, admitting) ? handle(ws, incoming, room) : Promise.resolve();
	// A ping, who is typing and where a cursor is change nothing of the document, so they wait for no
	// other frame.
	if (frame.kind === "session:ping" || FLEETING.has(frame.kind)) {
		let room = await admitFrame(ws, frame, admitting);
		if (room) await enter(room);
		return;
	}
	let taken = await inTurn(ws.data, raw.length, () => admitFrame(ws, incoming, admitting), enter);
	// More waiting to be let in than any client sends while a document opens.
	if (!taken && !ws.data.closed) {
		// Its tab is turned away a while, so a page that sends the same again on each reconnect waits between them.
		overflowed.add(ws.data);
		console.warn(
			`chopin: a socket sent more than the server takes while a document opens; its tab waits a minute (${overflowed.size} such tab(s) kept)`,
		);
		ws.close(Service.TOO_FAST, "frames too fast");
	}
}

/** A frame let into its room (`admitFrame`, `letIn`), handled there. */
async function handle(ws: Socket, frame: Incoming, room: Rooms.Room): Promise<void> {
	switch (frame.kind) {
		case "session:ping":
			return tell(ws, { kind: "session:ping", ts: 0, rid: frame.rid });

		case "session:focus": {
			// In view with focus: a runner the document has stays awake. Taken once a while per socket.
			if (focusReport(ws.data, viewNow())) await experiments?.plannerFocused(room.id);
			return;
		}

		case "plan:open": {
			// Answered with the document once it is restored, ahead of its Chat and pictures.
			let answered: Promise<void> | undefined;
			let earlyPicturesKey: string | undefined;
			let earlyPictures: ReturnType<typeof pictures> | undefined;
			let here = () =>
				!cutting && Rooms.get(room.id) === room && !room.closing && !deletingChannels.has(room.id)
				&& !ws.data.closed && ws.data.room === room.id && room.members.get(ws.data.client) === ws;
			try {
				let opened = await plan(room, server, document => {
					// Start reading pictures in parallel without delaying `plan:open`, which carries the
					// document only; `present` runs below once access is applied, ahead of history frames.
					let earlyWho = { logins: named(document), ids: builders(document) };
					earlyPicturesKey = JSON.stringify(earlyWho);
					earlyPictures = sharedRead(
						greetingPictures,
						earlyPicturesKey,
						() => pictures(storage.users, earlyWho),
					).catch(err => {
						console.error(
							"chopin: could not read the pictures of a document's people -",
							err,
						);
						return [];
					});
					answered = answerOpen(document, ws, frame, here);
				});
				await answered;
				// The pictures are read beside the channel, and shared with sockets greeted at the same
				// time with the same set of people: after a restart, many rooms open at once. The
				// channel is this socket's own read, its access applied as soon as it comes.
				let who = { logins: named(opened), ids: builders(opened) };
				let key = JSON.stringify(who);
				let reading = earlyPictures && key === earlyPicturesKey
					? earlyPictures
					: sharedRead(
						greetingPictures,
						key,
						() => pictures(storage.users, who),
					).catch(err => {
						console.error("chopin: could not read the pictures of a document's people -", err);
						return [];
					});
				// One-shot consumption of this socket's admitted channel snapshot when no channel mutation
				// landed since admission; any archive, delete, rename, or subsequent open reads fresh.
				let currentChannel = takeOpenChannel(ws.data, {
					epochs: channelEpochs,
					deleting: id => deletingChannels.has(id),
					archiving: id => archivingChannels.has(id),
					recentlyDeleted: id => !!documentDeletion.recent(id),
				}) ?? await storage.channels.get(room.id);
				if (!currentChannel) throw new Error("document is unavailable");
				applyChannelAccess(ws, currentChannel, ws.data.canManage);
				announceAlone(room);
				implementations?.track(room.id);
				let parent = room.parentChannelId;
				let current = () =>
					!cutting && Rooms.get(room.id) === room && room.plan === opened
					&& !room.closing && !deletingChannels.has(room.id)
					&& !ws.data.closed && ws.data.room === room.id
					&& room.members.get(ws.data.client) === ws;
				let greeted = await greetJoinedPlan(
					opened,
					ws,
					frame,
					!!config.conversationPlan,
					// A cut begun meanwhile reads no history: the process is handing its rooms over.
					current,
					// A child's threads are worked on by its root's Chat.
					parent
						? { working: thread => Chat.workingFor(Rooms.get(parent)?.plan?.chat, thread, room.id) }
						: undefined,
					!!answered,
					// Who the document names but the room does not hold, ahead of the history frames
					// that name them, after `plan:open` and access application, only while still here.
					() => presentAfterAccess(reading, current, people => present(ws, people)),
				);
				// A socket or room gone while the greeting waited is sent nothing more.
				if (!greeted) return;
				// Thread summaries and session context/compaction state follow the history.
				if (
					!parent && !ws.data.closed && room.members.get(ws.data.client) === ws
					&& room.plan === opened
				) {
					await Threads.greetThreads(chat(room, ws), ws).catch(err =>
						console.error("chopin: could not send thread summaries -", err)
					);
					let typists = opened.chat.typists;
					if (typists && !ws.data.closed) typists.greet(ws);
				}
				// What the Planner can be set to run, and what it is set to, for the composer: told once it
				// is known, if it isn't yet (`modelKnownSoon`, which announces it to the room then).
				if (!parent && modelKnownSoon(room.id)) {
					void publishModelState(modelChoices, room.id, async (state, personal) => {
						let own = personal ? await personal(ws.data.principalId) : state;
						if (!ws.data.closed && room.members.get(ws.data.client) === ws) tell(ws, own);
					}).catch(err => console.error("chopin: could not send a model choice -", err));
				}
				// A reload while the room stays open settles a finding whose event was missed.
				if (!parent) {
					void Explore.sweep(opened, server, room.id, exploreDeps)
						.catch(error => console.error("[questions] finding sweep failed:", error));
				}
			} catch (err) {
				// Once the cut has begun nothing is answered: the socket closes with it, and the browser
				// opens the document again from the next process.
				if (cutting) return;
				fail(ws, frame.rid, err instanceof Error ? err.message : "cannot open plan");
				// Answered with a document that could not then open: it opens again from the start.
				if (answered && !ws.data.closed) ws.close(1011, "cannot open document");
			}
			return;
		}

		case "plan:update":
			// One made while the document still opened has waited for it (`admitFrame`).
			if (room.plan) Service.submit(room.plan, ws, frame);
			else fail(ws, frame.rid, "document is unavailable", PASSING);
			return;

		case "plan:awareness":
			if (room.plan) Service.awareness(room.plan, ws, frame);
			return;

		case "plan:titling":
			if (room.plan && typeof frame.active === "boolean") {
				Service.titling(room.plan, ws, { active: frame.active, edited: frame.edited === true });
			}
			return;

		case "plan:close":
			if (room.plan) Service.departed(room.plan, ws);
			return;

		case "chat:pacing":
			if (!room.plan || room.plan.parentChannelId || typeof frame.active !== "boolean") return;
			if (archivingChannels.has(room.id) || room.closing || ws.data.closed) return;
			Initiative.pacing(chat(room, ws), ws, frame.active);
			return;

		case "chat:typing": {
			if (!room.plan || room.plan.parentChannelId || typeof frame.active !== "boolean") return;
			if (archivingChannels.has(room.id) || room.closing || ws.data.closed) return;
			let current = Typing.typed(chat(room, ws), ws, {
				active: frame.active,
				thread: frame.thread,
				seq: frame.seq,
				at: frame.at,
			});
			// Only a report taken as current wakes anything: not a late, stale or malformed one.
			if (current) await typingWake(room, ws);
			return;
		}

		case "chat:participation":
			if (!await plannerWritable(room, ws, frame.rid)) return;
			await Initiative.setParticipation(chat(room, ws), ws, frame);
			return;

		case "chat:model":
			if (!await plannerWritable(room, ws, frame.rid)) return;
			await chooseModel(modelChoices, {
				server,
				ws,
				channelId: room.id,
				userId: ws.data.principalId,
				child: !!room.plan?.parentChannelId,
				announce: () => announceModel(room.id),
			}, frame);
			return;

		case "chat:thread": {
			let opened = await readyPlan(room);
			if (!opened) {
				fail(
					ws,
					frame.rid,
					"document is unavailable",
					deletingChannels.has(room.id) ? undefined : PASSING,
				);
				return;
			}
			let access = await refreshAccess(ws);
			if (access === "unavailable") {
				fail(ws, frame.rid, "authorization is temporarily unavailable", PASSING);
				return;
			}
			if (access === "denied") {
				fail(ws, frame.rid, "authorization expired");
				ws.close(4403, "authorization expired");
				return;
			}
			if (
				Rooms.get(room.id) !== room || room.plan !== opened || room.closing
				|| deletingChannels.has(room.id) || ws.data.closed || ws.data.room !== room.id
				|| room.members.get(ws.data.client) !== ws
			) {
				fail(ws, frame.rid, "document is unavailable", PASSING);
				return;
			}
			await Threads.openThread(
				chat(room, ws),
				ws,
				frame,
				ws.data.canEdit && !ws.data.channelArchivedAt && !archivingChannels.has(room.id),
			);
			return;
		}

		case "chat:page": {
			let rid = frame.rid;
			if (!pageAsk(frame)) return fail(ws, rid, "invalid page request");
			let opened = await readyPlan(room);
			// Once the cut has begun nothing is answered: the socket closes with it.
			if (cutting) return;
			if (!opened || opened.parentChannelId) {
				fail(
					ws,
					frame.rid,
					"document is unavailable",
					!opened && !deletingChannels.has(room.id) ? PASSING : undefined,
				);
				return;
			}
			// What a reader may no longer read is not sent, as a thread's history is not.
			let access = await refreshAccess(ws);
			if (cutting) return;
			if (access === "unavailable") {
				fail(ws, frame.rid, "authorization is temporarily unavailable", PASSING);
				return;
			}
			if (access === "denied") {
				fail(ws, frame.rid, "authorization expired");
				ws.close(4403, "authorization expired");
				return;
			}
			// Read in the document's queue, as the greeting is, so a change still being saved is in it
			// only once saved.
			let answered = await answerPage(
				opened,
				ws,
				frame,
				() =>
					!cutting && Rooms.get(room.id) === room && room.plan === opened && !room.closing
					&& !deletingChannels.has(room.id) && !ws.data.closed && ws.data.room === room.id
					&& room.members.get(ws.data.client) === ws,
			);
			if (!answered && !cutting) fail(ws, frame.rid, "document is unavailable", PASSING);
			return;
		}

		case "chat:send":
			room.plan?.chat.typists?.sent(ws.data.client, frame.thread);
			try {
				if (!await plannerWritable(room, ws, frame.rid)) return;
				await afterPlannerRequest(requested =>
					Threads.sendMessage(chat(room, ws, "chat-send", requested), ws, frame)
				);
			} catch (error) {
				// Nothing it threw says the message is at fault: it is sent again.
				fail(
					ws,
					frame.rid,
					error instanceof Error ? error.message : "cannot send message",
					PASSING,
				);
			}
			return;

		case "chat:edit-queued":
		case "chat:cancel-queued":
			try {
				if (!await plannerWritable(room, ws, frame.rid)) return;
				await Threads.changeQueued(chat(room, ws), ws, frame);
			} catch (error) {
				fail(
					ws,
					frame.rid,
					error instanceof Error ? error.message : "cannot change the message",
					PASSING,
				);
			}
			return;

		case "chat:retry":
			try {
				if (!await plannerWritable(room, ws, frame.rid)) return;
				await afterPlannerRequest(requested =>
					Threads.retryMessage(chat(room, ws, "chat-retry", requested), ws, frame)
				);
			} catch (error) {
				fail(
					ws,
					frame.rid,
					error instanceof Error ? error.message : "cannot retry the reply",
					PASSING,
				);
			}
			return;

		case "chat:wake":
			await afterPlannerRequest(requested =>
				answerWake(
					ws,
					frame.rid,
					room.plan!,
					() => plannerWritable(room, ws, frame.rid),
					{
						attachments: plannerAttachments,
						experiments: experiments && {
							...experiments,
							plannerAsked: (id, cause, by) => {
								requested(id, hostedAuth.clock());
								return experiments!.plannerAsked(id, cause, by);
							},
						},
					},
					ws.data.principalId,
				)
			);
			return;

		case "implementation:draft":
			try {
				if (
					typeof frame.requestId !== "string" || !REQUEST_ID.test(frame.requestId)
					|| !Number.isInteger(frame.planRevision) || frame.planRevision < 0
					|| frame.build !== undefined && frame.build !== true
				) {
					fail(ws, frame.rid, "invalid task draft request");
					return;
				}
				let channel = await storage.channels.get(room.id);
				if (!channel || channel.parentChannelId) {
					fail(ws, frame.rid, "this document cannot be built");
					return;
				}
				// A Build press is made as of now, on the database's clock, before its sign-in is checked
				// again for the Build below, as a browser's Build is: one kept counts from here, so
				// signing its presser out everywhere from here on ends it.
				let pressed = frame.build && buildHoldService
					? await buildHoldService.pressedAt(ws.data.principalId)
					: undefined;
				if (!await plannerWritable(room, ws, frame.rid)) return;
				let opened = room.plan!;
				let refusal = draftRefusal(opened);
				if (refusal) {
					fail(ws, frame.rid, refusal);
					return;
				}
				// A draft plan's tasks may be drafted; only a Build waits for it to be ready.
				let readiness = await planningReadiness(opened, opened.revision);
				let others = readiness.blockers.filter(blocker => blocker !== readiness.draft);
				if (others.length) {
					fail(ws, frame.rid, `Resolve ${others.join(" and ")} first`);
					return;
				}
				if (frame.build && readiness.draft) {
					fail(ws, frame.rid, readiness.draft);
					return;
				}
				// A Build press finds no Planner to draft its tasks: it is kept until one runs.
				if (frame.build && buildHoldService && !await plannerReady(room.id)) {
					await holdBuildPress(ws, frame, room, buildHoldService, pressed);
					return;
				}
				let result = await afterPlannerRequest(async requested => {
					if (frame.build) await plannerStarting(room.id, "build", ws.data.principalId, requested);
					let { text, said } = draftInstruction(opened, ws.data.handle, frame.build);
					return Chat.draftTasks(
						chat(room, ws),
						ws.data.handle,
						opened.revision,
						text,
						said,
						undefined,
						ws.data.principalId,
					);
				});
				if (
					!result.ok && frame.build && buildHoldService && result.code === "planner-not-attached"
				) {
					// It left between the look and the draft.
					await holdBuildPress(ws, frame, room, buildHoldService, pressed);
					return;
				}
				if (!result.ok) {
					fail(ws, frame.rid, result.reason, result.code, result.refusal);
					return;
				}
				if (frame.build) requestBuild(opened, ws.data.principalId);
				reply(ws, frame.rid, {
					kind: "implementation:draft",
					ts: 0,
					id: result.draft.id,
					planRevision: result.draft.planRevision,
					state: result.state,
					existing: result.existing,
				});
			} catch (error) {
				fail(ws, frame.rid, error instanceof Error ? error.message : "cannot draft tasks");
			}
			return;

		case "chat:abort":
			if (!room.plan) return;
			if (room.plan.parentChannelId) {
				if (frame.rid) fail(ws, frame.rid, "this document's Chat is on its root document");
				return;
			}
			await Threads.controlMessage(chat(room, ws), ws, frame);
			return;

		case "chat:react":
			if (!room.plan) return;
			if (room.plan.parentChannelId) {
				fail(ws, frame.rid, "this document's Chat is on its root document");
				return;
			}
			// A reader may react; the access check that other requests get on arrival is made here,
			// since a viewer-allowed frame skips it.
			if (!await plannerWritable(room, ws, frame.rid, false)) return;
			{
				let context = chat(room, ws);
				let thread = frame.thread ?? copiedFrom(context, frame.id);
				if (thread !== undefined) await reactInThread(context, ws, { ...frame, thread });
				else await reactInChat(context, ws, frame);
			}
			return;

		case "conversation-plan:correct":
		case "conversation-plan:scoped-choice-save":
		case "conversation-plan:retry":
		case "conversation-plan:retry-job":
			await handleConversationCommand(frame, room, ws, {
				enabled: !!config.conversationPlan,
				runtime: conversationRuntime,
				unavailable: id => archivingChannels.has(id) || deletingChannels.has(id),
				refreshAccess: () => refreshAccess(ws),
				chat: () => chat(room, ws),
			});
			return;

		case "conversation-plan:research":
		case "conversation-plan:research-link":
		case "conversation-plan:research-edit":
		case "conversation-plan:research-presence":
			await handleResearchCommand(frame, room, ws, {
				enabled: !!config.conversationPlan,
				canExecute: config.webResearch,
				eligible: async () => {
					let channel = await storage.channels.get(room.id);
					return !!channel && !channel.parentChannelId && !channel.archivedAt;
				},
				runtime: conversationRuntime,
				research: () => researchService,
				unavailable: id => archivingChannels.has(id) || deletingChannels.has(id),
				refreshAccess,
				start: (current, socket, opened, offer) =>
					startAcceptedResearch(current, socket, opened, offer, {
						research: () => researchService,
						auth: hostedAuth,
						refreshAccess,
						unavailable: id => archivingChannels.has(id) || deletingChannels.has(id),
						ownerAvailable,
						claimsOwnership: !plannerAttachments,
						placeReference: placeResearchReference,
						scheduleRecovery: scheduleResearchRecovery,
					}),
			});
			return;

		case "question:create":
			if (room.plan) await Questions.createDecision(room.plan, server, room.id, ws, frame);
			return;

		case "question:open":
			if (room.plan) Questions.open(room.plan, ws, frame);
			return;

		case "question:edit":
			if (room.plan) await Questions.edit(room.plan, ws, frame);
			return;

		case "question:discard":
			if (room.plan) await Questions.discard(room.plan, server, room.id, ws, frame);
			return;

		case "question:reopen":
			if (room.plan) await Questions.reopen(room.plan, server, room.id, ws, frame);
			return;

		case "question:presence":
			if (room.plan) Questions.focus(room.plan, ws, frame);
			return;

		case "question:submit":
			if (room.plan) {
				let opened = room.plan;
				let claimant = chat(room, ws);
				await Questions.submit(
					opened,
					server,
					room.id,
					ws,
					frame,
					intent => conversationRuntime.contexts.remember(opened, intent.trigger, claimant),
					// A person's own Save: the turn it starts is their request, as their message's is.
					(id, generation, saver) => handOffAnswer(room.id, id, generation, saver),
				);
			}
			return;

		case "question:cancel":
			if (room.plan) await Questions.cancel(room.plan, server, room.id, ws, frame);
			return;

		case "question:why":
			if (room.plan) await Questions.setWhy(room.plan, server, room.id, ws, frame);
			return;

		case "question:option":
			if (room.plan) await Questions.addOption(room.plan, server, room.id, ws, frame);
			return;

		case "question:criterion":
			if (room.plan) await Questions.addCriterion(room.plan, server, room.id, ws, frame);
			return;

		case "question:explore":
			if (room.plan) await Explore.explore(room.plan, server, room.id, ws, frame, exploreDeps);
			return;

		case "question:explore-stop":
			if (room.plan) await Explore.stop(room.plan, server, room.id, ws, frame, exploreDeps);
			return;

		case "question:take":
			if (room.plan) await Explore.take(room.plan, server, room.id, ws, frame);
			return;

		case "question:page":
			if (room.plan) await Explore.page(room.plan, server, room.id, ws, frame, createQuestionPage);
			return;

		// A note sent to the Planner starts a turn on the sender's entitlement, so
		// their authority to do that is rechecked first, exactly as for Chat; the
		// sender's session is the turn's claimant.
		case "comment:start":
			if (!room.plan) return;
			if (frame.to === "planner" && !await plannerWritable(room, ws, frame.rid)) return;
			await afterPlannerRequest(requested =>
				Comments.start(
					room.plan!,
					server,
					room.id,
					ws,
					frame,
					frame.to === "planner" ? chat(room, ws, "comment-send", requested) : undefined,
				)
			);
			return;

		case "comment:reply":
			if (!room.plan) return;
			if (frame.to === "planner" && !await plannerWritable(room, ws, frame.rid)) return;
			await afterPlannerRequest(requested =>
				Comments.respond(
					room.plan!,
					ws,
					frame,
					frame.to === "planner" ? chat(room, ws, "comment-send", requested) : undefined,
				)
			);
			return;

		case "comment:retry":
			if (!room.plan) return;
			if (!await plannerWritable(room, ws, frame.rid)) return;
			await afterPlannerRequest(requested =>
				Comments.retry(room.plan!, ws, frame, chat(room, ws, "comment-send", requested))
			);
			return;

		case "comment:typing":
			if (room.plan) Comments.typing(room.plan, ws, frame);
			return;

		case "comment:resolve":
			if (room.plan) await Comments.resolve(room.plan, server, room.id, ws, frame);
			return;

		case "comment:reopen":
			if (room.plan) await Comments.reopen(room.plan, server, room.id, ws, frame);
			return;

		case "job:list":
			try {
				if (!config.backgroundJobs) throw new Error("background jobs are disabled");
				reply(ws, frame.rid, await JobBrowser.listJobs(jobService, room.id));
			} catch (err) {
				fail(ws, frame.rid, err instanceof Error ? err.message : "cannot list jobs");
			}
			return;

		case "job:get":
			try {
				if (!config.backgroundJobs) throw new Error("background jobs are disabled");
				reply(ws, frame.rid, await JobBrowser.getJob(jobService, room.id, frame.id));
			} catch (err) {
				fail(ws, frame.rid, err instanceof Error ? err.message : "cannot read job");
			}
			return;

		case "job:cancel":
			try {
				if (!config.backgroundJobs) throw new Error("background jobs are disabled");
				reply(
					ws,
					frame.rid,
					await JobBrowser.cancelResearchWorkspaceJob(
						jobService,
						room.id,
						frame.id,
					),
				);
			} catch (err) {
				fail(ws, frame.rid, err instanceof Error ? err.message : "cannot cancel job");
			}
			return;
	}
}

/** When each document's Planner was last asked to wake for someone typing (`typingWake`). */
let typingWakesTaken = new TypingWakes();

/**
 * Someone typed in `room`'s composer: where they may write and its Planner isn't attached, its wake
 * starts now (`composer-typing`), before they send, at most once per `TYPING_WAKE_MS` per document.
 */
async function typingWake(room: Rooms.Room, ws: Socket): Promise<void> {
	if (!experiments || !plannerAttachments) return;
	let wakes = typingWakes(
		{ canEdit: ws.data.canEdit, archived: !!ws.data.channelArchivedAt },
		{
			attached: plannerAttachments.attached(room.id),
			reconnecting: plannerAttachments.reconnecting(room.id),
		},
	);
	if (!wakes || !typingWakesTaken.take(room.id, viewNow())) return;
	await experiments.plannerAsked(room.id, "composer-typing", ws.data.principalId).catch(err =>
		console.error("chopin: could not wake a Planner for someone typing -", err)
	);
}

const VIEWER_ALLOWED = new Set([
	"session:ping",
	"session:focus",
	"chat:react",
	"plan:open",
	"plan:close",
	"chat:thread",
	"chat:page",
	"job:list",
	"job:get",
	"conversation-plan:research-link",
]);

type AnySocket = ServerWebSocket<SocketData | SidebarSocketData | AgentSocketData>;

function isSidebarSocket(ws: AnySocket): ws is SidebarSocket {
	return ws.data.sidebar === true;
}

function decisionTopics(ws: SidebarSocket): WatchTopics {
	return {
		subscribe: repositoryId => ws.subscribe(repositoryTopic(repositoryId)),
		unsubscribe: repositoryId => ws.unsubscribe(repositoryTopic(repositoryId)),
	};
}

function watchingRepository(ws: SidebarSocket, repositoryId: string): boolean {
	return !ws.data.closed && ws.data.decisionWatch.repositories.has(repositoryId);
}

async function sidebarRepositoryReader(
	ws: SidebarSocket,
): Promise<RepositoryAuthorizer | undefined> {
	let data = ws.data;
	if (data.closed || data.authorizedUntil <= Date.now()) return undefined;
	let request = new Request(hostedAuth.config.origin, { headers: { cookie: data.credential } });
	let session = await hostedAuth.sessions.authenticate(request);
	if (!session || session.user.id !== data.principalId) return undefined;
	data.authorizedUntil = session.session.expiresAt.getTime();
	return repositoryReader(async (owner, name) => {
		let access = await hostedAuth.sessions.use(
			session,
			token => hostedAuth.github.repositoryAccess(token, owner, name),
		);
		return access.value;
	});
}

function expireSidebar(ws: SidebarSocket): void {
	if (!ws.data.closed) ws.close(4403, "authorization expired");
}

async function receiveSidebar(ws: SidebarSocket, raw: string): Promise<void> {
	let frame = sidebarFrame(raw);
	if (!frame) return;
	switch (frame.kind) {
		case "session:ping":
			return tell(ws, { kind: "session:ping", ts: 0, rid: frame.rid });

		case "sidebar:watch":
			return watchSidebarDecisions(ws, frame.rid, frame.repositories);

		case "sidebar:unwatch": {
			let repositoryIds = unwatchRequest(frame.repositoryIds);
			if (!repositoryIds) return fail(ws, frame.rid, "invalid decision unwatch");
			unwatchDecisions(ws.data.decisionWatch, repositoryIds, decisionTopics(ws));
			return;
		}

		default:
			return fail(ws, (frame as { rid: string }).rid, "unsupported sidebar request");
	}
}

async function watchSidebarDecisions(
	ws: SidebarSocket,
	rid: string,
	value: unknown,
): Promise<void> {
	let requested = watchRequest(value);
	if (!requested) return fail(ws, rid, "invalid decision watch");
	let authorize: RepositoryAuthorizer | undefined;
	try {
		authorize = await sidebarRepositoryReader(ws);
	} catch {
		return fail(ws, rid, "authorization is temporarily unavailable", PASSING);
	}
	if (!authorize) {
		fail(ws, rid, "authorization expired");
		return expireSidebar(ws);
	}
	let outcome = await watchDecisions(
		ws.data.decisionWatch,
		requested,
		authorize,
		decisionTopics(ws),
	);
	if (ws.data.closed) return;
	reply(ws, rid, {
		kind: "sidebar:watched",
		ts: 0,
		watched: outcome.watched.map(repository => repository.repositoryId),
		refused: outcome.refused,
		unavailable: outcome.unavailable,
	});
	for (let { repositoryId, channelIds } of outcome.watched) {
		void Service.tellRepositoryUnanswered(
			storage,
			ws,
			repositoryId,
			channelIds,
			() => watchingRepository(ws, repositoryId),
		).catch(err => {
			if (!ws.data.closed) console.warn("chopin: could not send decision snapshot -", err);
		});
	}
}

async function recheckSidebar(ws: SidebarSocket): Promise<void> {
	if (ws.data.closed) return;
	let authorize = await sidebarRepositoryReader(ws);
	if (ws.data.closed) return;
	if (!authorize) return expireSidebar(ws);
	let dropped = await recheckDecisionWatch(ws.data.decisionWatch, authorize, decisionTopics(ws));
	if (dropped.length > 0 && !ws.data.closed) {
		tell(ws, { kind: "sidebar:unwatched", ts: 0, repositoryIds: dropped });
	}
}

function scheduleSidebarRecheck(ws: SidebarSocket): void {
	if (ws.data.closed) return;
	ws.data.recheckTimer = setTimeout(() => {
		void recheckSidebar(ws).catch(err => {
			if (!ws.data.closed) console.warn("chopin: could not recheck sidebar repositories -", err);
		}).finally(() => scheduleSidebarRecheck(ws));
	}, ACCESS_RECHECK_MS);
}

async function refreshAccess(ws: Socket, forceGitHub = false): Promise<AuthorizationResult> {
	let access = await refreshAuthorization(ws.data, forceGitHub, forced => checkAccess(ws, forced));
	// A connection refused can no longer write: what it was writing ends, whoever asked.
	if (access === "denied") Rooms.get(ws.data.room)?.plan?.chat.typists?.retire(ws.data.client);
	return access;
}

function applyChannelAccess(
	ws: Socket,
	channel: ChannelRecord,
	canManage: boolean,
	publish = true,
): void {
	let data = ws.data;
	let archivedAt = channel.archivedAt?.toISOString();
	let description = channel.description?.value;
	let descriptionRevision = channel.description?.revision ?? 0;
	let canEdit = canManage && !archivedAt && !archivingChannels.has(data.room);
	if (
		(channel.updatedAt.toISOString() !== data.channelUpdatedAt
			|| archivedAt !== data.channelArchivedAt
			|| descriptionRevision !== data.channelDescriptionRevision)
		&& !data.closed && publish
	) {
		tell(ws, {
			kind: "session:channel",
			ts: 0,
			channelId: channel.id,
			title: channel.title,
			slug: channel.slug,
			updatedAt: channel.updatedAt.toISOString(),
			descriptionRevision,
			...(description ? { description } : {}),
			canManage,
			...(archivedAt ? { archivedAt } : {}),
			...(channel.fullWidth ? { fullWidth: true } : {}),
		});
	}
	if ((canEdit !== data.canEdit || canManage !== data.canManage) && !data.closed && publish) {
		tell(ws, { kind: "session:access", ts: 0, canEdit, canManage });
	}
	data.channelTitle = channel.title;
	data.channelSlug = channel.slug;
	data.channelUpdatedAt = channel.updatedAt.toISOString();
	data.channelDescription = description;
	data.channelDescriptionRevision = descriptionRevision;
	data.channelArchivedAt = archivedAt;
	if (channel.fullWidth) data.channelFullWidth = true;
	else delete data.channelFullWidth;
	let lostWrite = data.canEdit && !canEdit;
	data.canEdit = canEdit;
	data.canManage = canManage;
	if (lostWrite) Rooms.get(data.room)?.plan?.chat.typists?.retire(data.client);
}

async function checkAccess(ws: Socket, forceGitHub: boolean): Promise<AuthorizationResult> {
	if (ws.data.closed) return "denied";
	let data = ws.data;
	if (
		!data.credential
		|| !data.principalId
		|| !data.repositoryId
		|| !data.repositoryOwner
		|| !data.repositoryName
		|| (data.authorizedUntil ?? 0) <= Date.now()
	) return "denied";
	try {
		let request = new Request(hostedAuth.config.origin, { headers: { cookie: data.credential } });
		let session = await hostedAuth.sessions.authenticate(request);
		if (!session || session.user.id !== data.principalId) return "denied";
		// Being deleted: the socket hears so once the delete commits, or is served again if it fails.
		if (deletingChannels.has(data.room)) return "unavailable";
		let channel = await storage.channels.get(data.room);
		if (!channel || channel.repositoryId !== data.repositoryId) return "denied";
		if (!forceGitHub && accessHolds(data.accessChecked)) {
			applyChannelAccess(ws, channel, data.canManage);
			return "allowed";
		}
		let access = await hostedAuth.sessions.use(
			session,
			token =>
				askAccess(() =>
					hostedAuth.github.repositoryAccess(
						token,
						data.repositoryOwner!,
						data.repositoryName!,
					)
				),
		);
		// An answer that came too late to rely on, as across a suspend, is no answer.
		if (!access.value) return "unavailable";
		let repository = access.value.value;
		if (!repository || repository.id !== data.repositoryId || !repository.permissions.pull) {
			return "denied";
		}
		if (channel.repositoryId !== repository.id) return "denied";
		let canManage = repository.permissions.push || repository.permissions.admin;
		applyChannelAccess(ws, channel, canManage);
		data.accessChecked = access.value.asked;
		data.authorizedUntil = access.authenticated.session.expiresAt.getTime();
		data.repositoryDefaultBranch = repository.defaultBranch;
		return "allowed";
	} catch (err) {
		if (
			(err instanceof GitHubError
				&& (err.status === 429 || err.status === 502 || err.status === 503))
			|| (err instanceof StorageError && err.failure === "unavailable")
		) return "unavailable";
		return "denied";
	}
}

function scheduleAuthorization(ws: Socket): void {
	if (ws.data.closed) return;
	ws.data.authorizationTimer = setTimeout(() => {
		void refreshAccess(ws, true).then(result => {
			if (ws.data.closed) return;
			if (result === "denied") {
				ws.close(4403, "authorization expired");
				return;
			}
			scheduleAuthorization(ws);
		});
	}, ACCESS_RECHECK_MS);
}

function openChannelCheck(ws: Socket) {
	return {
		epochs: channelEpochs,
		repositoryId: ws.data.repositoryId,
		deleting: (id: string) => deletingChannels.has(id),
		archiving: (id: string) => archivingChannels.has(id),
		recentlyDeleted: (id: string) => !!documentDeletion.recent(id),
	};
}

type OpenedSocketValidation =
	| { kind: "ok"; snapshot?: SocketOpenChannel }
	| { kind: "deleting" | "closed" };

async function validateOpenedSocket(ws: Socket): Promise<OpenedSocketValidation> {
	// One that joined as a delete began hears of it with the room, once it commits, or is
	// refreshed by `resumeAfterDeletion` if the delete fails.
	if (deletingChannels.has(ws.data.room)) return { kind: "deleting" };
	let check = openChannelCheck(ws);
	// If no channel mutation occurred between `/ws` admission and `Rooms.join(ws)`, the admitted
	// snapshot already applied to `ws.data` is current; otherwise clear it and re-read from storage.
	let carried = freshOpenChannel(ws.data.openChannel, ws.data.room, check);
	if (carried) return { kind: "ok", snapshot: ws.data.openChannel };
	ws.data.openChannel = undefined;
	let busyBefore = channelEpochs.busy(ws.data.room);
	let epochBefore = busyBefore ? undefined : channelEpochs.epoch(ws.data.room);
	let readAt = performance.now();
	let channel = await storage.channels.get(ws.data.room);
	if (deletingChannels.has(ws.data.room)) return { kind: "deleting" };
	if (!channel || channel.repositoryId !== ws.data.repositoryId) {
		let by = documentDeletion.recent(ws.data.room)?.by.login;
		tell(ws, { kind: "session:deleted", ts: 0, channelId: ws.data.room, ...(by ? { by } : {}) });
		ws.close(4404, "document deleted");
		return { kind: "closed" };
	}
	if (ws.data.closed) return { kind: "closed" };
	applyChannelAccess(ws, channel, ws.data.canManage);
	let parentId = channel.parentChannelId;
	let parentEpoch = parentId !== undefined && !deletingChannels.has(parentId)
			&& !channelEpochs.busy(parentId)
		? channelEpochs.epoch(parentId)
		: undefined;
	let snapshot: SocketOpenChannel | undefined = epochBefore !== undefined
			&& !channelEpochs.busy(channel.id)
			&& channelEpochs.epoch(channel.id) === epochBefore
			&& !archivingChannels.has(channel.id)
			&& (parentId === undefined || parentEpoch !== undefined)
		? {
			channel,
			epoch: epochBefore,
			...(parentEpoch === undefined ? {} : { parentEpoch }),
			at: readAt,
		}
		: undefined;
	return { kind: "ok", ...(snapshot ? { snapshot } : {}) };
}

function openRoomSocket(ws: Socket): void {
	// Every mutation revalidates document state; the admission snapshot keeps startup stable.
	ws.data.canEdit = ws.data.canEdit
		&& !archivingChannels.has(ws.data.room)
		&& !deletingChannels.has(ws.data.room);
	ws.subscribe(topic(ws.data.room));
	let room = Rooms.join(ws);
	// The person's list from their accounts is computed now (or after the handover burst), so it
	// is ready when the composer is without competing with reconnect opens for database connections.
	accountWarm.request(ws.data.principalId);
	tell(ws, {
		kind: "session:hello",
		ts: 0,
		channelId: room.id,
		title: ws.data.channelTitle,
		slug: ws.data.channelSlug,
		updatedAt: ws.data.channelUpdatedAt,
		descriptionRevision: ws.data.channelDescriptionRevision,
		...(ws.data.channelDescription
			? { description: ws.data.channelDescription }
			: {}),
		you: Rooms.member(ws),
		members: Rooms.members(room),
		canEdit: ws.data.canEdit,
		canManage: ws.data.canManage,
		...(ws.data.channelArchivedAt ? { archivedAt: ws.data.channelArchivedAt } : {}),
		...(ws.data.channelFullWidth ? { fullWidth: true } : {}),
		backgroundJobs: config.backgroundJobs,
		webResearch: config.webResearch,
		...CHAT_CAPABILITIES,
		...(chatAttachmentLimits ? { attachments: chatAttachmentLimits } : {}),
		...(config.transcription
			? { transcription: { provider: "OpenAI", maxBytes: config.transcription.maxBytes } }
			: {}),
		...(CLIENT_BUILD && !config.devClient ? { build: CLIENT_BUILD } : {}),
		now: Date.now(),
	});
	if (plannerAttachments) {
		tell(ws, { kind: "session:planner", ts: 0, planner: plannerAttachments.status(room.id) });
	}
	relay(ws, { kind: "session:presence", ts: 0, members: Rooms.members(room) });
	announceAlone(room);
	scheduleAuthorization(ws);
	let validated = validateOpenedSocket(ws).catch((err): OpenedSocketValidation => {
		console.error("chopin: WebSocket open failed -", err);
		ws.close(1011, "cannot open document");
		return { kind: "closed" };
	});
	let check = openChannelCheck(ws);
	if (plannerAttachments) {
		void validated.then(async outcome => {
			if (outcome.kind !== "ok" || ws.data.closed) return;
			await experiments?.plannerSeen(
				room.id,
				freshOpenChannel(outcome.snapshot, room.id, check),
			);
			if (ws.data.closed) return;
			let planner = await withFreshOpenChannel(
				outcome.snapshot,
				room.id,
				check,
				known => plannerStatus(room.id, known),
			);
			if (!ws.data.closed && planner.state === "starting") {
				tell(ws, { kind: "session:planner", ts: 0, planner });
			}
		}).catch(err => console.error("chopin: could not read a document's Planner status -", err));
	}
	void validated.then(async outcome => {
		if (outcome.kind !== "ok" || ws.data.closed || !experiments) return;
		let runner = await withFreshOpenChannel(
			outcome.snapshot,
			room.id,
			check,
			known => experiments!.runnerStatus(room.id, known),
		);
		if (runner && !ws.data.closed) tell(ws, { kind: "session:runner", ts: 0, ...runner });
	}).catch(err => console.error("chopin: could not tell a document's runner -", err));
}

/** People's pictures, read once for sockets greeted together with the same set of people. */
const greetingPictures = new Map<string, ReturnType<typeof pictures>>();

function closeRoomSocket(ws: Socket): void {
	ws.data.closed = true;
	if (ws.data.authorizationTimer) clearTimeout(ws.data.authorizationTimer);
	let room = Rooms.leave(ws);
	ws.unsubscribe(topic(ws.data.room));
	if (!room) return;
	if (room.plan) {
		room.plan.chat.initiative?.depart(ws.data.client);
		room.plan.chat.typists?.depart(ws.data.client);
		if (!room.members.size) room.plan.chat.initiative?.cancel();
		announceAlone(room);
		Service.departed(room.plan, ws);
		Questions.away(room.plan, ws);
		conversationRuntime.processor(room.plan)?.leaveResearch(ws.data.client);
		Comments.away(room.plan, ws);
	}
	if (room.members.size > 0) presence(server, room);
	else evict(room);
}

function closeSidebarSocket(ws: SidebarSocket): void {
	ws.data.closed = true;
	if (ws.data.recheckTimer) clearTimeout(ws.data.recheckTimer);
	releaseDecisionWatch(ws.data.decisionWatch, decisionTopics(ws));
}

function upgraded(
	req: Request,
	self: Server<SocketData | SidebarSocketData | AgentSocketData>,
	data: SocketData | SidebarSocketData | AgentSocketData,
	headers?: HeadersInit,
): Response | undefined {
	if (
		req.headers.get("x-chopin-socket-probe") === "1"
		&& req.headers.get("upgrade")?.toLowerCase() !== "websocket"
	) return new Response(null, { status: 204 });
	if (self.upgrade(req, { data, headers })) return undefined;
	return new Response("upgrade failed", { status: 400 });
}

async function route(
	req: Request,
	self: Server<SocketData | SidebarSocketData | AgentSocketData>,
	abandoned: AbortSignal,
): Promise<Response | undefined> {
	let url = new URL(req.url);

	if (url.pathname === "/ws" || url.pathname === "/ws/handover") {
		let handover = url.pathname === "/ws/handover";
		let mayUpgrade = () =>
			readiness.status() === "ready" && writerLease.holds() && !draining && !cutting
			&& !abandoned.aborted && !req.signal.aborted;
		let runAdmit = () =>
			admit(req, url, hostedAuth, {
				deleting: channelId => deletingChannels.has(channelId),
				readOnly: channelId => archivingChannels.has(channelId),
				channelEpoch: channelId => channelEpochs.epoch(channelId),
				channelBusy: channelId => channelEpochs.busy(channelId),
			});
		let finishUpgrade = (outcome: Awaited<ReturnType<typeof admit>>) => {
			if ("status" in outcome) return refused(outcome);
			let build = buildOf(url.searchParams.get(BUILD_PARAM));
			let page = pageOf(url.searchParams.get(PAGE_PARAM));
			let data: SocketData = {
				...outcome.data,
				...(build ? { build } : {}),
				...(page ? { page } : {}),
			};
			// A tab whose socket sent more than the intake holds tries again later, not at once with the same.
			let cool = cooling(overflowed, data);
			if (cool) return cool;
			let pages = url.searchParams.get("chatPages") === "1";
			return upgraded(req, self, pages ? { ...data, chatPages: true } : data);
		};
		if (handover) {
			return guardedUpgrade({
				mayUpgrade,
				admit: runAdmit,
				upgrade: finishUpgrade,
			});
		}
		let outcome = await runAdmit();
		return finishUpgrade(outcome);
	}
	if (url.pathname === AGENT_PATH) {
		let outcome = await admitAgent(
			req,
			hostedAuth,
			!!plannerAttachments,
			machinePlanners,
		);
		if (outcome instanceof Response) return outcome;
		return upgraded(req, self, outcome, AGENT_UPGRADE_HEADERS);
	}
	if (url.pathname === "/ws/sidebar") {
		let outcome = await admitSidebar(req, hostedAuth);
		if ("status" in outcome) return refused(outcome);
		return upgraded(req, self, outcome.data);
	}
	// An MCP call stops its tool work when its caller goes away, and a request to the AI proxy
	// sends nothing once it does; a request the cut abandons is the same to both.
	let routed = await router.handle(
		url.pathname === "/mcp" || url.pathname.startsWith(`${AI_PROXY_PATH}/`)
			? abandonable(req, abandoned)
			: req,
		url,
	);
	if (routed) return routed;
	// No other path takes a WebSocket; the web client's fallback page is no answer to one.
	if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
		return new Response("not found", { status: 404 });
	}

	return config.devClient ? proxy(req, url, config.devClient) : serve(url, CLIENT);
}

function listen(): Server<SocketData> {
	return Bun.serve<SocketData | SidebarSocketData | AgentSocketData>({
		hostname: config.host,
		port: config.port,
		idleTimeout: serverIdleTimeoutSeconds(config.handover.holdMs),

		fetch(req, self) {
			applyRequestTimeout(req, self);
			// A request the database couldn't serve answers 503 with Retry-After, not 500.
			return requests.handle(
				req,
				abandoned => orUnavailable(req, () => route(req, self, abandoned)),
			);
		},

		websocket: {
			perMessageDeflate: DEFLATE,
			open(ws: AnySocket) {
				openSockets.opened(ws);
				if (isAgentSocket(ws)) {
					if (!plannerAttachments) return ws.close(LINK_CLOSE.failed, "unavailable");
					openAgentSocket(ws, hostedAuth, {
						attachments: plannerAttachments,
						granted: grantedLinks,
						unavailable: channelId => deletingChannels.has(channelId),
						// On a pool runner that closes, its Planner takes no new turn, whoever asks, unless it
						// holds files it hasn't saved there (`turnHeldAt`).
						// A turn's start, and whether it is saved, are stored with its runner (`runnerTurnStart`).
						turnHeld: async (channelId, start) => {
							let rested = await restTurn(
								plannerAttachments,
								hostedAuth.sessions,
								config.auth.origin,
								channelId,
								start,
							).catch(error => {
								console.error("chopin: could not record the login a turn runs on -", error);
								return refusalWords("turn-unrecorded");
							});
							if (rested) return rested;
							let said = await experiments?.runnerTurnStart(channelId, start);
							return said === "held"
								? refusalWords("runner-moving")
								: said === "unrecorded"
								? refusalWords("turn-unrecorded")
								: said;
						},
						flushed: (channelId, turn, flushed, omitted) =>
							void experiments?.runnerFlushed(channelId, turn, flushed, omitted),
						jobFlushed: (channelId, session, turn, flushed) =>
							void experiments?.runnerJobFlushed(channelId, session, turn, flushed),
						snapshotStart: async (channelId, machineId) =>
							await experiments?.runnerSnapshotStart(channelId, machineId),
						snapshotFlushed: async (channelId, machineId, chain, report, job, late) =>
							await experiments?.runnerSnapshotFlushed(
								channelId,
								machineId,
								chain,
								report,
								job,
								late,
							)
								?? false,
						// What its client says of what its runner ran is heard on its next link.
						saving: async (channelId, machineId) =>
							await experiments?.runnerSaving(channelId, machineId),
						pingEveryMs: config.agentConnectionPingMs,
						pongTimeoutMs: config.agentConnectionTimeoutMs,
						maxSilenceMs: config.agentConnectionMaxSilenceMs,
						catalogChanged: (channelId, reported) => {
							void keptModels.remember(channelId, reported);
							announceModel(channelId);
						},
						...(plannerAi ? { ai: plannerAi } : {}),
					});
					return;
				}
				// Before any subscription or frame: a login that ended since admission gets 4401.
				if (!sessionSockets.opened(ws as Socket | SidebarSocket)) return;
				if (isSidebarSocket(ws)) scheduleSidebarRecheck(ws);
				else openRoomSocket(ws as Socket);
			},

			message(ws: AnySocket, raw) {
				if (isAgentSocket(ws)) {
					ws.data.alive?.heard();
					return ws.data.link?.receive(raw);
				}
				if (typeof raw !== "string") return;
				let received = isSidebarSocket(ws) ? receiveSidebar(ws, raw) : receive(ws as Socket, raw);
				void received.catch(err => {
					console.error("chopin: WebSocket receive failed -", err);
				});
			},

			// Only agent connections are pinged by the server itself; see openAgentSocket.
			pong(ws: AnySocket) {
				if (isAgentSocket(ws)) ws.data.alive?.heard();
			},

			close(ws: AnySocket) {
				openSockets.closed(ws);
				if (isAgentSocket(ws)) {
					ws.data.alive?.stop();
					return ws.data.link?.disconnected();
				}
				sessionSockets.closed(ws as Socket | SidebarSocket);
				if (isSidebarSocket(ws)) closeSidebarSocket(ws);
				else closeRoomSocket(ws as Socket);
			},
		},
	}) as Server<SocketData>;
}

/** Nothing in memory is worth losing to a Ctrl-C. */
let draining: Promise<void> | undefined;
/**
 * How long a stopping process waits for GitHub token refreshes under way to store GitHub's answer:
 * GitHub's own request timeout (15 s), then a storage write.
 */
const REFRESHES_SETTLE_MS = 20_000;
/**
 * The cut has begun: the process no longer announces changes, admits edits or answers a message,
 * because everything it still holds is being committed for the next process.
 */
let cutting = false;
/** What the cut took from each remote Planner hold, for the next process to rebuild. */
let frozenHolds: PlannerLinkHold[] = [];
/** Startup's session reset, which replaces the held writer lease with a re-fenced one. */
let resettingLease: Promise<unknown> | undefined;
/** Ends the wait for the writer lease, if this process is still in it. */
let leaseWait: AbortController | undefined;
/** Read-only pre-reads held while waiting in standby, consumed once after takeover. */
let standbyWarmup: StandbyWarmup | undefined;

/**
 * What a person reads when a restart ends a reply that was running, and what Chat records.
 * It does not say who the reply was from, and it says what to do.
 */
const INTERRUPTED_REPLY = Chat.RESTART_INTERRUPTED;

/**
 * How long a client keeps a turn handed over (`turn-handover`) for the next process to take back,
 * after its link closes. The next process waits at least as long, and at least its hand-over window.
 */
const TURN_HANDOVER_WITHIN_MS = 30_000;

/**
 * Hands a document's running turn to the next process instead of cutting it off, where its client
 * offered `turn-handover`, and writes it into the document's link hold while this process still
 * holds the writer lease (`Chat.handTurnOver`). Says whether it did; one it did not is cut off.
 */
async function handOverTurn(chat: Chat.Chat): Promise<boolean> {
	let room = Rooms.all().find(each => each.plan?.chat === chat);
	let opened = room?.plan;
	let attachments = plannerAttachments;
	if (!room || !opened || !attachments || config.auth.local) return false;
	let id = room.id;
	return await Chat.handTurnOver(
		{ chat, server, room: id, persist: () => Service.persist(opened) },
		() => attachments.keepHandedTurn(id),
		TURN_HANDOVER_WITHIN_MS,
		INTERRUPTED_REPLY,
	);
}

/** The agent link a socket carries, if it carries one. */
function agentLinkOf(ws: ServerWebSocket<unknown>) {
	let socket = ws as AnySocket;
	return isAgentSocket(socket) ? socket.data.link : undefined;
}

/** The chats with a turn running now. */
function busyChats(): Chat.Chat[] {
	return Rooms.all().flatMap(room => room.plan ? Chat.busyChats(room.plan.chat) : []);
}

function drain(graceful: boolean): Promise<void> {
	return draining ??= (async () => {
		let errors: Error[] = [];
		let record = (reason: unknown) => {
			errors.push(reason instanceof Error ? reason : new Error(String(reason)));
		};
		let attempt = async (operation: () => Promise<unknown>) => {
			try {
				await operation();
			} catch (err) {
				record(err);
			}
		};
		let { handover } = config;
		// Whether anyone is being served: a process still waiting for the lease or starting has no
		// turn to wait for, no proxy to tell and no request to finish.
		let serving = graceful && readiness.status() === "ready";
		if (!serving) readiness.draining();
		leaseWait?.abort();
		standbyWarmup?.stop();
		requests.close();
		hostedAuth.sessions.stopRefreshing();
		// Each refresh GitHub has already answered is stored before the lease goes, however the drain
		// runs meanwhile; the ones that couldn't be are named in the log.
		let refreshesSettled = hostedAuth.sessions.settled(REFRESHES_SETTLE_MS);
		Chat.holdStarts();
		if (researchRecoveryTimer) clearTimeout(researchRecoveryTimer);
		if (maintenanceTimer) clearTimeout(maintenanceTimer);
		accountWarm.cancel();
		let expiring = experiments?.connections.stopExpiring();
		let sweeping = stopExperimentSweeps?.(expiring) ?? expiring;
		if (restSweep) clearInterval(restSweep);
		if (sessionCleanup) clearInterval(sessionCleanup);
		if (refusalRecheck) clearInterval(refusalRecheck);
		if (pendingSweep) clearInterval(pendingSweep);
		if (machineWaitSweep) clearInterval(machineWaitSweep);
		if (credentialMoveSweep) clearInterval(credentialMoveSweep);
		if (recoveringResearch) await attempt(() => recoveringResearch!);
		for (
			let result of await Promise.allSettled([
				cleaningSessions,
				sweeping,
				settlingPending,
				movingCredentials,
				// After the recheck under way, and every end it starts.
				hostedAuth.sessions.refusalEnds(),
			])
		) {
			if (result.status === "rejected") record(result.reason);
		}
		let settledRooms = new Set<Service.Plan>();
		if (serving) {
			// Still serving, so no one notices: turns finish, and every document is committed and
			// checkpointed while edits go on arriving, which leaves the cut little to write.
			await attempt(() =>
				finishTurns({
					busy: busyChats,
					interrupt: chat => Chat.interrupt(chat, INTERRUPTED_REPLY),
					settled: Chat.settled,
					// So the link a turn runs through withdraws no question when the turn is cut off.
					beforeInterrupt: () => plannerAttachments?.shutdown(),
					handOver: handOverTurn,
				}, { waitMs: handover.turnWaitMs })
			);
			let toSettle = Rooms.all().flatMap(room => room.plan ? [room.plan] : []);
			let settling = await Promise.allSettled(
				toSettle.map(opened =>
					Service.settle(opened).then(() => {
						settledRooms.add(opened);
					})
				),
			);
			for (let result of settling) {
				if (result.status === "rejected") record(result.reason);
			}
			let stoppingJobs = jobRunner?.shutdown();
			for (let result of await Promise.allSettled([stoppingJobs])) {
				if (result.status === "rejected") record(result.reason);
			}
		}
		let report = await cut({
			unready: () => {
				readiness.draining();
				// Tell open room sockets to pre-connect to `/ws/handover` on the incoming standby slot
				// while keeping their current sockets open and acknowledging edits throughout `unready`.
				if (config.handover.wait) {
					openSockets.announceHandover(
						handover.plannerWindowMs,
						"/ws/handover",
						ws => !isAgentSocket(ws as AnySocket) && !isSidebarSocket(ws as AnySocket),
					);
				}
			},
			refused: () => readiness.refusedWhileDraining,
			stopListening: async () => {
				// Not awaited: it ends when every connection has, and the sockets stay open until the
				// last step.
				if (server) void server.stop(false);
			},
			finishRequests: async bound => {
				experiments?.connections.stopWaiting();
				return requests.finish(bound);
			},
			commit: async () => {
				cutting = true;
				// Before any link closes, so none withdraws a question it asked on its way out.
				plannerAttachments?.shutdown();
				let rooms = await Promise.allSettled(
					Rooms.all().map(async room => {
						let opened = room.plan;
						if (!opened) return;
						await Service.drain(opened);
						// The Planner job it was running is settled here, so the next process opens it without a write.
						await conversationRuntime.handOver(opened);
						await Service.close(opened, {
							checkpoint: !(config.handover.wait && settledRooms.has(opened)),
						});
					}),
				);
				for (let result of rooms) {
					if (result.status === "rejected") record(result.reason);
				}
				if (summaryCoordinator) await attempt(() => summaryCoordinator!.flush());
				summaryCoordinator?.close();
				await attempt(() => documentHistory.flush());
				// What storage keeps of Copilot's answers lands before the lease is released.
				if (aiCredentials) await attempt(() => aiCredentials!.flush());
				planStateWake?.close();
				// Answers still collecting stay stored; the next process delivers them.
				decisionAnswers.close();
				let stoppingJobs = jobRunner?.shutdown();
				ownerBindings?.revokeAll();
				// After every room has closed, so what a link keeps is what its client still holds.
				frozenHolds = plannerAttachments?.freeze(handover.plannerWindowMs) ?? [];
				for (let result of await Promise.allSettled([stoppingJobs])) {
					if (result.status === "rejected") record(result.reason);
				}
			},
			// What a remote Planner's link holds is persisted here, ahead of the release.
			persistLinkState: async () => {
				await plannerAttachments?.persist(frozenHolds);
			},
			release: async () => {
				let unstored = await refreshesSettled;
				if (unstored.length > 0) {
					console.warn(
						`chopin: releasing the writer lease although ${unstored.length} GitHub token refresh(es) failed to store GitHub's answer or still ran after ${
							REFRESHES_SETTLE_MS / 1_000
						} s (sign-ins ${
							unstored.map(id => `${id.slice(0, 8)}…`).join(", ")
						}); the next writer may find their refresh tokens already spent`,
					);
				}
				// Renewals held for Key Vault are tried once more, and a sign-in's that still can't be stored is
				// revoked at GitHub, before the lease goes: nothing renewed here stays live and unstored.
				let held = await credentialHold.handOver(REFRESHES_SETTLE_MS);
				if (held > 0) {
					console.warn(
						`chopin: releasing the writer lease although ${held} renewal(s) held for Key Vault were neither stored nor let go of after ${
							REFRESHES_SETTLE_MS / 1_000
						} s; their custody records stand until an operator acknowledges them`,
					);
				}
				await attempt(() => writerLease.stop());
				if (resettingLease) await attempt(() => resettingLease!);
				let lease = writerLease.held;
				if (lease) await attempt(() => storage.leases.release(lease));
			},
			closeClients: async () => {
				if (server) {
					openSockets.announceRestart(handover.plannerWindowMs, agentLinkOf);
					await attempt(() => openSockets.stopForRestart(server));
				}
			},
		}, {
			unreadyMs: serving ? handover.unreadyMs : 0,
			requestWaitMs: serving ? handover.requestWaitMs : 0,
		});
		for (let error of report.errors) record(error);
		console.info(
			`chopin: cut finished (${
				Object.entries(report.phases).map(([name, ms]) => `${name} ${ms} ms`).join(", ")
			})`,
		);
		await attempt(() => shutdownHarnesses());
		await attempt(async () => await repositoryStores?.close());
		await attempt(async () => await machineStores?.close());
		await attempt(() => storage.close());
		if (errors.length > 0) throw new AggregateError(errors, "Chopin shutdown failed.");
	})();
}

/**
 * How the process stops: once, as the first of a signal and a failure it can't go on from says. A
 * process that can't go on, or that loses the writer lease even while it hands over, exits within
 * 10 s however its last steps go (`handover/stop.ts`).
 */
let stopping: Stopper | undefined;
function stops(): Stopper {
	return stopping ??= stopper(drain, code => process.exit(code), { abandonExitMs: 10_000 });
}

/** The process was asked to stop: it hands over, which lets running turns finish first. */
function signal(): void {
	stops().signal();
}

/**
 * The process cannot go on (it lost the writer lease, or storage failed): it stops now, with no
 * turn waited for and no window kept, because what it would serve meanwhile could not be saved.
 */
function abandon(): void {
	stops().abandon();
}

/** Whether `err` is a database that can't be reached, met while this process is still the writer. */
function unreachableWhileWriter(err: unknown): err is StorageUnreachable {
	return err instanceof StorageUnreachable && writerLease.holds() && !draining;
}

function cleanSessions(): void {
	if (cleaningSessions) return;
	cleaningSessions = hostedAuth.sessions.cleanupExpired().then(() => {}, err => {
		console.error("chopin: could not delete expired login sessions -", err);
	}).then(async () => {
		let now = hostedAuth.clock();
		await storage.mcpSessions.deleteIdle(new Date(now.getTime() - MCP_SESSION_IDLE_MS));
		await storage.mcpInvocations.deleteExpired(now);
		await hostedAuth.oauth?.sweep();
		await storage.githubRefusals.forgetRevocations(
			new Date(now.getTime() - WEBHOOK_DELIVERY_KEPT_MS),
		);
		if (writerLease.held) await pendingSystemInstructions.expire(now);
		// Planner credentials are stamped on the database's clock: forgotten as of the earlier of the
		// two clocks, so neither one running ahead forgets one early.
		let stored = storage.now ? (await storage.now()).getTime() : now.getTime();
		await storage.plannerCredentials.deleteExpired(
			new Date(Math.min(stored, now.getTime()) - PLANNER_CREDENTIAL_KEPT_MS),
		);
		await aiCredentials?.sweep();
		// Once this process serves, so its holds are rebuilt and its runs recovered: a launch nothing
		// owns now ends, whichever process handed it out.
		if (aiRetiring) await aiCredentials?.retire();
		await aiUsage?.sweep();
		await machineStores?.sweep();
		await repositoryStores?.sweep();
		// What Planners saved that nothing needs goes, once an hour at most, only from the process that
		// writes: a deleted document's files, chains a reset left, saves never recorded, and bases nothing
		// needs. An archived document keeps its chain. A misconfiguration the startup check, or the last
		// sweep, logged isn't logged again.
		if (writerLease.held) {
			// A fork's copy past its time ends, its copier spent, so the fork waits for another.
			await experiments?.expireForkCopies().catch(err => {
				console.error(
					`chopin: could not end fork copies past their time: ${
						err instanceof Error ? err.message : String(err)
					}`,
				);
			});
			// Data keys a rotated wrapping key wrapped move under today's, up to 500 each 5-minute pass:
			// this runs every SESSION_CLEANUP_MS, unlike the hourly snapshot store sweep below.
			await snapshotKeys?.rewrap(heldLease()).catch(err => {
				console.error(
					`chopin: could not rewrap snapshot keys: ${
						err instanceof Error ? err.message : String(err)
					}`,
				);
			});
			// Memory keys no wake can use any more go each pass too, so at most the head's image of a document, and the
			// images leased runners may still save, can be read: a superseded image, or a runner's unsaved one, can't.
			await storage.machines.eraseUnresumableMemoryKeys(heldLease()).catch(err => {
				console.error(
					`chopin: could not erase unused memory keys: ${
						err instanceof Error ? err.message : String(err)
					}`,
				);
			});
			await snapshotStore?.sweep(storage.machines, heldLease)
				.catch(err => {
					let line = snapshotStore!.sweepFailed(err);
					if (line) console.error(line);
				});
		}
	}).catch(err => {
		console.error(
			"chopin: could not delete idle MCP sessions, expired idempotency keys or credentials -",
			err,
		);
	}).finally(() => {
		cleaningSessions = undefined;
	});
}

async function resetOpenAgents(
	filter: (room: Rooms.Room) => boolean,
	sessionId?: string,
	revision?: number,
	reason?: ClassifiedReason,
): Promise<void> {
	await Promise.all(
		Rooms.all().filter(filter).map(room =>
			room.plan ? Chat.resetAgent(room.plan.chat, sessionId, revision, reason) : Promise.resolve()
		),
	);
}

/** What follows a document's stored revision: its history, summary and plan state. */
function documentPersisted(target: Service.DocumentTarget): void {
	void documentHistory.record(target);
	if (summaryCoordinator) void summaryCoordinator.enqueueNow(target).catch(() => {});
	planStateWake?.schedule(target);
}

/**
 * The Planner's `create_document` for a turn in `sourceId`: stored as `create_document` over MCP
 * stores one, with the person the turn is a request of as its creator: whoever's message drives
 * it, or whose saved Decision answer it hands over.
 */
function plannerDocuments(): NewDocumentDeps {
	return {
		channel: id => storage.channels.get(id),
		deleting: id => deletingChannels.has(id) || archivingChannels.has(id),
		// New work a person asks for needs a sign-in a browser still reaches: a turn still running on
		// one they signed out of finishes, and starts nothing new.
		login: async (userId, sessionId) => {
			let live = await hostedAuth.sessions.forUser(userId);
			if (!live) return undefined;
			let own = sessionId ? await hostedAuth.sessions.resolve(sessionId) : undefined;
			return own?.user.id === userId && !hostedAuth.sessions.held(own.session.id) ? own : live;
		},
		repository: async (login, owner, name) =>
			(await hostedAuth.sessions.use(
				login,
				token => hostedAuth.github.repositoryAccess(token, owner, name),
			)).value,
		branchHead: async (login, owner, name, branch) => {
			let github = hostedAuth.github;
			if (!github.branchHead) throw new Error("the base branch's commit can't be read");
			return (await hostedAuth.sessions.use(
				login,
				token => github.branchHead!(token, owner, name, branch),
			)).value;
		},
		origin: async channelId => Rooms.get(channelId)?.plan?.creation?.origin,
		created: async channelId => {
			let stored = await Service.loadStored(storage, channelId, hostedAuth.clock());
			return stored ? (await Service.readStored(stored)).creation?.origin : undefined;
		},
		create: (creator, input) =>
			createHostedDocument(
				hostedAuth,
				{
					isChannelDeleting: id => deletingChannels.has(id),
					onChannelCreated: announceCatalogue,
					onDocumentPersisted: documentPersisted,
				},
				creator,
				input,
			),
		modelChoice: async (from, userId) => {
			let choice = await storage.plannerModelChoices.get(from);
			if (!choice || (choice.model === undefined && choice.thinkingLevel === undefined)) {
				return undefined;
			}
			if (!writerLease.held) throw new Error("storage writer lease is unavailable");
			return {
				lease: writerLease.held,
				choice: {
					...(choice.model !== undefined ? { model: choice.model } : {}),
					...(choice.modelName !== undefined ? { modelName: choice.modelName } : {}),
					...(choice.thinkingLevel !== undefined ? { thinkingLevel: choice.thinkingLevel } : {}),
					userId,
					updatedAt: hostedAuth.clock(),
				},
			};
		},
		invoke: invokeDocumentPlanner,
		refusal: async (code, channel, url) => {
			if (code === "planner-busy") return CANNOT_STEER;
			if (code === "queue-full") return Chat.QUEUE_FULL;
			if (code === "system-turn-forbidden") return SYSTEM_TURN_FORBIDDEN;
			if (code === "system-turn-limited") return SYSTEM_TURNS_LIMITED;
			if (code !== "planner-not-attached") return undefined;
			return (await plannerNotAttached(
				channel.id,
				url,
				`${channel.repositoryOwner}/${channel.repositoryName}`,
			)).message;
		},
		appOrigin: hostedAuth.config.origin,
	};
}

const mcpDecisionAnswers = new IdempotentDecisionAnswers(
	storage.mcpInvocations,
	() => {
		if (!writerLease.held) throw new Error("storage writer lease is unavailable");
		return writerLease.held;
	},
	() => hostedAuth.clock(),
);

function plannerStateOf(channelId: string): PlannerState {
	let chat = Rooms.get(channelId)?.plan?.chat;
	if (chat?.busy || chat?.starting) return "working";
	if (chat?.agent || plannerAttachments?.holding(channelId)?.attached) return "idle";
	return "stopped";
}

async function readDocumentDecisions(
	channelId: string,
	filter?: Questions.DecisionFilter,
): Promise<Questions.ReadDecisionsResult> {
	let live = Rooms.get(channelId)?.plan;
	if (live) {
		return Service.exclusive(
			live,
			async () =>
				Questions.readDecisions(live.records, live.questions, live.conversationPlan, filter),
		);
	}
	let stored = await Service.loadStored(storage, channelId, hostedAuth.clock());
	if (!stored) return Questions.readDecisions([], undefined, undefined, filter);
	let projected = await Service.readStored(stored);
	return Questions.readDecisions(
		projected.records ?? [],
		projected.openQuestions,
		projected.conversationPlan,
		filter,
	);
}

/** The Planner's `orchestrate`: `create_document`'s rules, and the state of what a document created. */
function createdDocuments(): OrchestrateDeps {
	return {
		...plannerDocuments(),
		createdFrom: (sourceId, limit) => storage.channels.createdFrom(sourceId, limit),
		holdPlan: withHeldPlan,
		planner: plannerStateOf,
		build: async channelId => {
			let plan = Rooms.get(channelId)?.plan;
			if (plan) return buildState(plan);
			let stored = await Service.loadStored(storage, channelId, hostedAuth.clock());
			let sidecar = stored?.sidecar as { builds?: unknown; live?: unknown } | null | undefined;
			let builds = Array.isArray(sidecar?.builds) ? sidecar.builds as BuildRequest[] : [];
			return buildState({ builds, live: sidecar?.live });
		},
		planState: async channelId => {
			let plan = Rooms.get(channelId)?.plan;
			if (plan) return createdPlanState(plan.planState, plan.revision);
			let stored = storedPlanState(
				(await Service.loadStored(storage, channelId, hostedAuth.clock()))?.sidecar,
			);
			return stored && createdPlanState(stored.state, stored.revision);
		},
		decisions: readDocumentDecisions,
		answerDecision: input =>
			mcpDecisionAnswers.run(
				{ userId: input.user.id, channelId: input.channel.id, key: input.idempotencyKey },
				answerDecisionFingerprint(input),
				async () => {
					let current = await storage.channels.get(input.channel.id);
					if (
						!current || deletingChannels.has(input.channel.id)
						|| archivingChannels.has(input.channel.id)
					) {
						return { kind: "refused", refusal: { code: "document-unavailable" } };
					}
					if (current.archivedAt) {
						return { kind: "refused", refusal: { code: "document-archived" } };
					}
					return withImplementationPlan(input.channel.id, async opened => {
						let settled = await Questions.answerDecision(
							opened,
							opened.server,
							input.channel.id,
							{
								decisionId: input.decisionId,
								revision: input.revision,
								resolver: input.user.login,
								by: input.user.id,
								...(input.optionIds !== undefined ? { optionIds: input.optionIds } : {}),
								...(input.text !== undefined ? { text: input.text } : {}),
								...(input.answers !== undefined ? { answers: input.answers } : {}),
							},
							{
								onCommitted: () => conversationRuntime.wake(opened),
								onPlannerAnswer: (id, generation) =>
									handOffAnswer(input.channel.id, id, generation, undefined, input.user.id),
							},
						);
						if (!settled.ok) {
							let { ok: _ok, ...refusal } = settled;
							return { kind: "refused" as const, refusal };
						}
						return {
							kind: "answered" as const,
							result: {
								status: "answered" as const,
								replayed: false,
								decisionId: settled.decisionId,
								committedAt: settled.committedAt,
								resolver: settled.resolver,
								answers: settled.answers,
								decision: settled.decision,
							},
						};
					});
				},
			),
		startBuild: input => {
			if (!implementations) {
				return Promise.resolve({
					status: "refused" as const,
					code: "planner-unavailable" as const,
					message: "Builds are unavailable.",
				});
			}
			return implementations.startPlanBuild(input);
		},
		// A build's start, read before its caller's login is (`authorizeWrite`).
		now: async () => storage.now ? await storage.now() : hostedAuth.clock(),
		signOutGeneration: userId => signOutGeneration(storage, userId),
	};
}

/** Tell every sidebar watching the document's repository that its documents changed. */
function announceCatalogue(channel: Pick<ChannelRecord, "id" | "repositoryId">): void {
	if (!server || cutting) return;
	broadcastRepository(server, channel.repositoryId, {
		kind: "sidebar:catalogue",
		ts: 0,
		repositoryId: channel.repositoryId,
		channelId: channel.id,
	});
}

function announceChannel(channel: ChannelRecord): void {
	channelEpochs.mark(channel.id);
	// A machine running its Planner hears a new address on its next Planner poll; wake that poll.
	experiments?.connections.wake(channel.repositoryId);
	announceCatalogue(channel);
	let room = Rooms.get(channel.id);
	if (!room) return;
	for (let ws of room.members.values()) {
		ws.data.channelTitle = channel.title;
		ws.data.channelSlug = channel.slug;
		ws.data.channelUpdatedAt = channel.updatedAt.toISOString();
		ws.data.channelDescription = channel.description?.value;
		ws.data.channelDescriptionRevision = channel.description?.revision ?? 0;
		ws.data.channelArchivedAt = channel.archivedAt?.toISOString();
		if (channel.fullWidth) ws.data.channelFullWidth = true;
		else delete ws.data.channelFullWidth;
		ws.data.canEdit = ws.data.canManage && !channel.archivedAt;
		tell(ws, {
			kind: "session:channel",
			ts: 0,
			channelId: channel.id,
			title: channel.title,
			slug: channel.slug,
			updatedAt: channel.updatedAt.toISOString(),
			descriptionRevision: channel.description?.revision ?? 0,
			...(channel.description ? { description: channel.description.value } : {}),
			canManage: ws.data.canManage,
			...(channel.archivedAt ? { archivedAt: channel.archivedAt.toISOString() } : {}),
			...(channel.fullWidth ? { fullWidth: true } : {}),
		});
		tell(ws, {
			kind: "session:access",
			ts: 0,
			canEdit: ws.data.canEdit,
			canManage: ws.data.canManage,
		});
	}
}

async function archiveChannelLocked(channelId: string, now: Date) {
	if (deletingChannels.has(channelId)) {
		throw new StorageError("missing", `channel ${channelId} is being deleted`);
	}
	archivingChannels.add(channelId);
	channelEpochs.mark(channelId);
	let room = Rooms.get(channelId);
	for (let ws of room?.members.values() ?? []) {
		ws.data.canEdit = false;
		room?.plan?.chat.typists?.retire(ws.data.client);
	}
	try {
		await summaryCoordinator?.suspend(channelId);
		let result = await withDocumentLock(channelId, async () => {
			let active = Rooms.get(channelId)?.plan;
			if (active) {
				let stopped = conversationRuntime.stop(active);
				// No message waiting in line can be read once it is archived: each sender hears so.
				await Chat.letGoQueued(
					{ chat: active.chat, plan: active, server, room: channelId, auth: hostedAuth },
					"archived",
				);
				await Chat.resetAgent(
					active.chat,
					undefined,
					undefined,
					chopinWords("This document was archived."),
				);
				await stopped;
				await conversationRuntime.interrupt(active);
				await Service.drain(active);
				await Service.persist(active);
			}
			let runArchive = async () => {
				try {
					let archived = await storage.channels.archive({ id: channelId, now, lease: heldLease() });
					if (active) await Service.syncEpoch(active, now, archived.epoch);
					return archived;
				} catch (err) {
					if (active) {
						await Service.syncEpoch(active, now).catch(syncErr =>
							console.warn(
								`chopin: could not reconcile epoch after archive failure for ${channelId} -`,
								syncErr,
							)
						);
					}
					throw err;
				}
			};
			return active && !Service.discarded(active)
				? await Service.exclusive(active, runArchive)
				: await runArchive();
		});
		experiments?.documentArchived(channelId);
		// An archived document keeps no Planner, not even one whose connection dropped.
		await plannerAttachments?.documentEnded(channelId);
		announceChannel(result.channel);
		void Service.announceCatalogueUnanswered(server, storage, result.channel);
		return result;
	} catch (err) {
		channelEpochs.mark(channelId);
		summaryCoordinator?.resume(channelId);
		for (let ws of room?.members.values() ?? []) ws.data.canEdit = ws.data.canManage;
		throw err;
	} finally {
		archivingChannels.delete(channelId);
		let current = Rooms.get(channelId);
		let opened = await recoverAttachedPlan(current);
		if (current && opened) {
			let channel = await storage.channels.get(channelId);
			if (
				Rooms.get(channelId) === current && current.plan === opened
				&& !current.closing && !deletingChannels.has(channelId)
			) {
				await conversationRuntime.attach(
					current,
					opened,
					!!channel?.archivedAt,
					!!channel && !channel.parentChannelId,
				);
			}
		}
	}
}

function archiveChannel(channelId: string, now: Date) {
	return withDocumentTransition(channelId, () => archiveChannelLocked(channelId, now)).finally(
		() => {
			planStateWake?.forget(channelId);
		},
	);
}

async function restoreChannelLocked(channelId: string, now: Date) {
	if (deletingChannels.has(channelId)) {
		throw new StorageError("missing", `channel ${channelId} is being deleted`);
	}
	channelEpochs.mark(channelId);
	let result = await withDocumentLock(channelId, async () => {
		let active = Rooms.get(channelId)?.plan;
		let runRestore = async () => {
			try {
				let restored = await storage.channels.restore({ id: channelId, now });
				if (active) await Service.syncEpoch(active, now, restored.epoch);
				return restored;
			} catch (err) {
				if (active) {
					await Service.syncEpoch(active, now).catch(syncErr =>
						console.warn(
							`chopin: could not reconcile epoch after restore failure for ${channelId} -`,
							syncErr,
						)
					);
				}
				throw err;
			}
		};
		return active && !Service.discarded(active)
			? await Service.exclusive(active, runRestore)
			: await runRestore();
	});
	// Messages may wait in line for the Planner again.
	let reopened = Rooms.get(channelId)?.plan;
	if (reopened) Chat.reopenLine(reopened.chat);
	let recovery = await researchService?.recoverPendingPlannerInline(
		placeResearchReference,
		channelId,
	);
	scheduleResearchRecovery(recovery?.deferred ?? 0);
	summaryCoordinator?.resume(channelId);
	let current = Rooms.get(channelId);
	if (current?.plan) {
		let opened = current.plan;
		await withDocumentLock(
			channelId,
			() => Service.exclusive(opened, () => Service.activateTitles(opened)),
		);
		result.channel = await storage.channels.get(channelId) ?? result.channel;
		await conversationRuntime.attach(current, current.plan, false, !result.channel.parentChannelId);
	}
	announceChannel(result.channel);
	void Service.announceCatalogueUnanswered(server, storage, result.channel);
	if (summaryCoordinator) void summaryCoordinator.ensure(channelId).catch(() => {});
	return result;
}

function restoreChannel(channelId: string, now: Date) {
	return withDocumentTransition(channelId, () => restoreChannelLocked(channelId, now));
}

/** Why a document can't be deleted while a build holds it; its card offers Stop. */
const DELETE_WHILE_BUILDING =
	"This document is being built. Stop the build, then delete the document.";

/**
 * A build or an implementation run claimed by a coding agent holds the document: deleting it is
 * refused rather than the run stopped, since it may be pushing a branch or opening a pull request.
 */
async function buildingAny(ids: string[]): Promise<string | undefined> {
	for (let id of ids) {
		let active = Rooms.get(id)?.plan;
		let state = active
			? { claiming: active.claiming, execution: active.execution, builds: active.builds }
			: (await Service.loadStored(storage, id, new Date()))?.sidecar as
				| { claiming?: boolean; execution?: unknown; builds?: Array<{ state: string }> }
				| null
				| undefined;
		if (
			state?.claiming || state?.execution
			|| state?.builds?.some(build => ["queued", "starting", "running"].includes(build.state))
		) return DELETE_WHILE_BUILDING;
	}
	return undefined;
}

/** The children of a document anything may work on: those listed, and those open in a room. */
async function deletableChildren(document: ChannelRecord): Promise<string[]> {
	let ids = new Set((await storage.channels.children(document.id, 100)).map(child => child.id));
	for (let room of Rooms.all()) if (room.parentChannelId === document.id) ids.add(room.id);
	return [...ids];
}

/**
 * Everything working on a document being deleted stops, before the commit: editing in its room,
 * its Planner with its AI launches and a remote Planner's hold, its jobs (research requests' work
 * among them) and its investigations and prototypes on machines.
 */
async function stopForDeletion(channelId: string): Promise<void> {
	channelEpochs.mark(channelId);
	let room = Rooms.get(channelId);
	for (let ws of room?.members.values() ?? []) {
		ws.data.canEdit = false;
		room?.plan?.chat.typists?.retire(ws.data.client);
	}
	await summaryCoordinator?.suspend(channelId);
	await jobRunner?.cancelChannel(channelId);
	ownerBindings?.revokeChannel(channelId);
	await withDocumentLock(channelId, async () => {
		let activeRoom = Rooms.get(channelId);
		let active = activeRoom?.plan;
		if (activeRoom) activeRoom.plan = undefined;
		if (active) {
			let stopped = conversationRuntime.stop(active);
			// What waits in line goes with the document, and nothing starts for it.
			await Chat.letGoQueued(
				{ chat: active.chat, plan: active, server, room: channelId },
				"deleted",
			);
			await Chat.resetAgent(
				active.chat,
				undefined,
				undefined,
				chopinWords("Stopped because this document is being deleted."),
			);
			await stopped;
			await conversationRuntime.interrupt(active);
			// Edits already admitted are written, so a delete that fails loses none.
			await Service.drain(active);
			await Service.close(active);
		}
	});
	// A remote Planner's link and hold end, and with them its sessions' AI launches.
	await plannerAttachments?.documentEnded(channelId);
	for (let investigation of await experiments?.service.store.list(channelId) ?? []) {
		if (!["queued", "running", "publishing"].includes(investigation.state)) continue;
		await experiments?.service.stop(investigation.id, "cancelled", "Its document was deleted.")
			.catch(err =>
				console.error("chopin: could not stop a deleted document's investigation -", err)
			);
	}
}

/** A delete that did not commit: the documents are served again, as after a failed archive. */
async function resumeAfterDeletion(ids: string[]): Promise<void> {
	for (let channelId of ids) {
		summaryCoordinator?.resume(channelId);
		jobRunner?.unblockChannel(channelId);
		let room = Rooms.get(channelId);
		let channel: ChannelRecord | undefined;
		try {
			channel = await storage.channels.get(channelId);
		} catch {
			for (let ws of room?.members.values() ?? []) {
				ws.close(SERVICE_RESTART, "document state is temporarily unavailable");
			}
			continue;
		}
		if (!channel) continue;
		if (room?.members.size) {
			try {
				await plan(room, server);
			} catch {
				for (let ws of room.members.values()) ws.close(SERVICE_RESTART, "document reload required");
			}
		}
		announceChannel(channel);
		if (room?.members.size) {
			// Restore Planner presence and initial Planner/runner status for sockets that joined while
			// the aborted delete was in flight and skipped open validation.
			runnersSaid.delete(channelId);
			void experiments?.plannerSeen(channelId, channel).catch(err =>
				console.error("chopin: could not mark a recovered document in use -", err)
			);
			announcePlanner(channelId);
		}
	}
}

/** After the commit: every socket on the documents hears who deleted them, and every sidebar. */
function announceDeleted(deleted: ChannelRecord[], by: Deleter): void {
	for (let channel of deleted) {
		channelEpochs.forget(channel.id);
		let room = Rooms.get(channel.id);
		for (let ws of room?.members.values() ?? []) {
			tell(ws, { kind: "session:deleted", ts: 0, channelId: channel.id, by: by.login });
			ws.close(4404, "document deleted");
		}
		if (room) Rooms.forget(room);
		planStateWake?.forget(channel.id);
		summaryCoordinator?.resume(channel.id);
		jobRunner?.unblockChannel(channel.id);
		void Service.announceDeletedUnanswered(server, storage, channel);
		announceCatalogue(channel);
	}
	experiments?.documentsDeleted(deleted, by.login);
}

let documentDeletion = new DocumentDeletion({
	storage,
	lease: heldLease,
	deleting: deletingChannels,
	transition: withDocumentTransition,
	children: deletableChildren,
	running: buildingAny,
	stop: stopForDeletion,
	resume: resumeAfterDeletion,
	deleted: announceDeleted,
	clock: () => hostedAuth.clock().getTime(),
});

async function announceJobsChanged(channelId: string): Promise<void> {
	if (cutting) return;
	let page = await jobService.list(channelId, 1);
	if (!page) return;
	broadcast(server, channelId, { kind: "job:changed", ts: 0, revision: page.revision });
	let opened = Rooms.get(channelId)?.plan;
	if (opened) conversationRuntime.refreshBriefs(opened);
}

function announceResearchChanged(channelId: string, workspaceId: string, revision: number): void {
	if (cutting) return;
	broadcast(server, channelId, {
		kind: "research:changed",
		ts: 0,
		workspaceId,
		revision,
	});
}

function announceResearchTerminal(channelId: string, id: string, text: string): Promise<void> {
	return withDocumentLock(channelId, async () => {
		let channel = await storage.channels.get(channelId);
		if (!channel) {
			console.info(`chopin: dropped research notice ${id} for missing document ${channelId}`);
			return;
		}
		if (channel.archivedAt) {
			console.info(`chopin: dropped research notice ${id} for archived document ${channelId}`);
			return;
		}
		let post = async (plan: Service.Plan) => {
			let existing = plan.chat.entries.find(entry => entry.id === id);
			await Chat.noticeOnce(
				{ chat: plan.chat, plan, server, room: channelId },
				id,
				existing?.text ?? text,
			);
		};
		try {
			let active = Rooms.get(channelId)?.plan;
			if (active) {
				await post(active);
				return;
			}
			let detached = await Service.open(channelId, documentBackend(), server);
			try {
				await post(detached);
			} finally {
				await Service.close(detached);
			}
		} catch (err) {
			if (err instanceof ChannelArchived) {
				console.info(`chopin: dropped research notice ${id} for archived document ${channelId}`);
				return;
			}
			if (err instanceof ChannelMissing) {
				console.info(`chopin: dropped research notice ${id} for missing document ${channelId}`);
				return;
			}
			throw err;
		}
	});
}

type NoticeOutcome = "posted" | "archived" | "missing" | "cutting";

/**
 * A build's line in Chat, after the change it reports was persisted. It waits for the document lock
 * the report may still hold, then posts on the open room, or on the document opened for it.
 * Archived or missing documents drop the notice cleanly with a log line instead of persisting.
 */
function announceBuildNotice(
	channelId: string,
	notice: { id: string; text: string; retryAt?: number },
): Promise<NoticeOutcome> {
	if (cutting) return Promise.resolve("cutting");
	return withDocumentLock(channelId, async (): Promise<NoticeOutcome> => {
		let channel = await storage.channels.get(channelId);
		if (!channel) {
			console.info(`chopin: dropped notice ${notice.id} for missing document ${channelId}`);
			return "missing";
		}
		if (channel.archivedAt) {
			console.info(`chopin: dropped notice ${notice.id} for archived document ${channelId}`);
			return "archived";
		}
		let post = (plan: Service.Plan) =>
			Chat.noticeOnce(
				{ chat: plan.chat, plan, server, room: channelId },
				notice.id,
				notice.retryAt === undefined
					? notice.text
					: { text: notice.text, retryAt: notice.retryAt },
			);
		try {
			let active = Rooms.get(channelId)?.plan;
			if (active) {
				await post(active);
				return "posted";
			}
			let detached = await Service.open(channelId, documentBackend(), server);
			try {
				await post(detached);
			} finally {
				await Service.close(detached);
			}
			return "posted";
		} catch (err) {
			if (err instanceof ChannelArchived) {
				console.info(`chopin: dropped notice ${notice.id} for archived document ${channelId}`);
				return "archived";
			}
			if (err instanceof ChannelMissing) {
				console.info(`chopin: dropped notice ${notice.id} for missing document ${channelId}`);
				return "missing";
			}
			throw err;
		}
	});
}

/** A member's draft or ready mark, as a line in the document's Chat. */
function announcePlanStateMark(channelId: string, state: PlanState, about: PlanStateMarked): void {
	announceBuildNotice(channelId, planStateNotice(channelId, state, about)).catch(err =>
		console.error(`[plan-state] could not post a mark in ${channelId}'s Chat:`, err)
	);
}

/** A document's plan state and revision for its stale-ready wake, or nothing if it can't build. */
async function readPlanStateForWake(
	channelId: string,
): Promise<{ state?: PlanState; revision: number } | undefined> {
	let channel = await storage.channels.get(channelId);
	if (!channel || channel.archivedAt || channel.parentChannelId) return undefined;
	let opened = Rooms.get(channelId)?.plan;
	if (opened) {
		return { ...(opened.planState ? { state: opened.planState } : {}), revision: opened.revision };
	}
	return storedPlanState(
		(await Service.loadStored(storage, channelId, hostedAuth.clock()))?.sidecar,
	);
}

/** Run `action` on a document's live plan, or open it detached for the duration. */
function withDecisionPlan(channelId: string, action: (plan: Service.Plan) => Promise<void>) {
	return withDocumentLock(channelId, async () => {
		let active = Rooms.get(channelId)?.plan;
		if (active) return action(active);
		let detached = await Service.open(channelId, documentBackend(), server);
		try {
			await action(detached);
		} finally {
			await Service.close(detached);
		}
	});
}

function decisionNotice(
	plan: Service.Plan,
	roomId: string,
	id: string,
	text: string,
	label: string,
) {
	return Chat.notice(
		{ chat: plan.chat, plan, server, room: roomId },
		{ text, decision: { questionnaireId: id, kind: "activity", label } },
	).then(() => {});
}

const exploreDeps: Explore.ExploreDeps = {
	research: (roomId, ref) =>
		researchService?.request(roomId, ref).catch(() => undefined)
			?? Promise.resolve(undefined),
	async spike(roomId, ref) {
		let value = await experiments?.service.store.get(ref).catch(() => undefined);
		return value?.documentId === roomId ? spikeSnapshot(value) : undefined;
	},
	async stop(roomId, finding) {
		if (finding.kind === "research") {
			await researchService?.cancelRequest({ channelId: roomId, workspaceId: finding.ref });
		} else if (finding.kind === "spike") {
			await experiments?.service.stop(finding.ref, "cancelled");
		}
	},
	demo: id => demoRoster(config.auth).get(id) !== undefined,
	notice: decisionNotice,
};

/** The child document a decision opens as, created once under its deterministic id. */
async function createQuestionPage(
	input: { roomId: string; recordId: string; title: string; by: string },
): Promise<string> {
	let parent = await storage.channels.get(input.roomId);
	if (!parent || parent.parentChannelId || parent.archivedAt) {
		throw new Error("Only an open top-level document's decisions can open as pages");
	}
	let id = deterministicChannelId(parent.repositoryId, `question:${input.recordId}`);
	let existing = await storage.channels.get(id);
	if (existing) {
		if (existing.parentChannelId !== parent.id) throw new Error("cannot open page");
		return id;
	}
	let title = displayTitle(input.title);
	let created = await storage.channels.create({
		id,
		repositoryId: parent.repositoryId,
		repositoryOwner: parent.repositoryOwner,
		repositoryName: parent.repositoryName,
		parentChannelId: parent.id,
		title,
		initial: await Service.initial("", undefined, title, { recordId: input.recordId }),
		createdBy: input.by,
		now: new Date(),
	}).catch(async error => {
		// A concurrent open created it first.
		if (await storage.channels.get(id)) return undefined;
		throw error;
	});
	if (created) announceChannel(created);
	return id;
}

/** A research request reached ready or failed: settle the findings that follow it. */
function researchSettled(channelId: string, request: ResearchRequestView): Promise<void> {
	return withDecisionPlan(channelId, async plan => {
		if (![...plan.records.values()].some(record => record.findings?.length)) return;
		await Explore.settleResearch(plan, server, channelId, request, decisionNotice);
	});
}

/** Whether a decision's research finding follows `workspaceId`, whatever its status. */
async function researchFollowed(channelId: string, workspaceId: string): Promise<boolean> {
	let followed = false;
	await withDecisionPlan(channelId, async plan => {
		followed = [...plan.records.values()].some(record =>
			record.findings?.some(finding => finding.kind === "research" && finding.ref === workspaceId)
		);
	});
	return followed;
}

/** An investigation as its finding follows it. */
function spikeSnapshot(
	value: NonNullable<
		Awaited<ReturnType<NonNullable<typeof experiments>["service"]["store"]["get"]>>
	>,
): Explore.SpikeSnapshot {
	let summary = value.result ? investigationFinding(value.brief, value.result.report) : {};
	return {
		id: value.id,
		state: value.state,
		...summary,
		...(value.input?.source.branch ? { branch: value.input.source.branch } : {}),
		...(value.childId ? { childId: value.childId } : {}),
	};
}

/**
 * An investigation changed: settle the spike findings that follow a finished one. A document that
 * is not open is loaded only when its stored records show a running spike finding.
 */
async function spikesChanged(documentId: string): Promise<void> {
	let live = Rooms.get(documentId)?.plan;
	let running: Set<string>;
	if (live) {
		running = new Set();
		for (let record of live.records.values()) {
			for (let finding of record.findings ?? []) {
				if (finding.kind === "spike" && finding.status === "running") running.add(finding.ref);
			}
		}
	} else {
		let stored = await Service.loadStored(storage, documentId, new Date());
		running = runningFindingRefs(stored?.sidecar as { questions?: unknown } | undefined, "spike");
	}
	if (running.size === 0) return;
	let finished = (await experiments?.service.store.list(documentId) ?? []).filter(value =>
		running.has(value.id)
		&& ["completed", "failed", "cancelled", "interrupted"].includes(value.state)
	);
	if (finished.length === 0) return;
	await withDecisionPlan(documentId, async plan => {
		for (let value of finished) {
			await Explore.settleSpike(plan, server, documentId, spikeSnapshot(value), decisionNotice);
		}
	});
}

/** Open a document for implementation work, under its transition and document locks. */
function withImplementationPlan<T>(id: string, action: (plan: Service.Plan) => Promise<T>) {
	return withDocumentTransition(id, async () => {
		if (deletingChannels.has(id)) throw new Error("document is unavailable");
		await Rooms.get(id)?.closing;
		let held = Rooms.hold(id);
		try {
			let opened = await plan(held.room, server);
			return await withDocumentLock(id, () => action(opened));
		} finally {
			held.release();
			evict(held.room);
		}
	});
}

export type VersionRestore =
	| { kind: "restored"; revision: number }
	| { kind: "locked" }
	| { kind: "invalid"; message: string };

/**
 * Restores an earlier version's prose as a new edit by `author`, keeping today's decision,
 * questionnaire and research projections, which their records own. Runs in the document's queue
 * like any server edit, so it persists before it is published.
 */
function restoreDocumentVersion(
	channelId: string,
	earlier: string,
	author: string,
): Promise<VersionRestore> {
	return withImplementationPlan(channelId, async opened => {
		await Service.drain(opened);
		return Service.exclusive(opened, async (): Promise<VersionRestore> => {
			if (Service.implementationActive(opened)) return { kind: "locked" };
			let merged = Edit.restoration(Service.source(opened), earlier);
			let outcome = await Service.rewrite(opened, merged, undefined, author);
			if (!outcome.ok) {
				return {
					kind: "invalid",
					message: outcome.reason === "invalid" ? outcome.message : "The document changed.",
				};
			}
			Service.changes(opened, server, channelId, outcome.changes, { cursor: false });
			Service.anchors(opened, server, channelId);
			return { kind: "restored", revision: opened.revision };
		});
	});
}

async function currentDocumentTarget(
	channelId: string,
): Promise<Service.DocumentTarget | undefined> {
	let active = Rooms.get(channelId);
	if (active?.opening) await active.opening.catch(() => undefined);
	if (active?.plan) return Service.readCurrentDocument(active.plan);
	let stored = await Service.loadStored(storage, channelId, new Date());
	if (!stored) return undefined;
	let projected = await Service.readStored(stored);
	active = Rooms.get(channelId);
	if (active?.opening) await active.opening.catch(() => undefined);
	if (active?.plan) return Service.readCurrentDocument(active.plan);
	return {
		channelId,
		revision: projected.revision,
		source: projected.source,
		sourceHash: Service.sourceHash(projected.source),
	};
}

async function commitCurrentSummary(
	channelId: string,
	expected: DocumentSummaryInput,
	commit: () => Promise<void>,
): Promise<boolean> {
	return withDocumentLock(channelId, async () => {
		let active = Rooms.get(channelId);
		if (active?.plan) {
			let plan = active.plan;
			return Service.exclusive(plan, async () => {
				let source = Service.source(plan);
				if (
					plan.revision !== expected.revision
					|| Service.sourceHash(source) !== expected.sourceHash
				) return false;
				await commit();
				return true;
			});
		}
		let stored = await Service.loadStored(storage, channelId, new Date());
		if (!stored) return false;
		let projected = await Service.readStored(stored);
		if (
			projected.revision !== expected.revision
			|| Service.sourceHash(projected.source) !== expected.sourceHash
		) return false;
		await commit();
		return true;
	});
}

/** Agent links attached with a token Chopin issued, each resting on its grant. */
const grantedLinks = new GrantedLinks();

async function sessionRevoked(sessionId: string, ended?: SessionEnd): Promise<void> {
	// First, so nothing the rest of the revocation announces reaches the ended login.
	sessionSockets.revoke(sessionId);
	// A link on a grant this login approved, or on any grant of a person whose grants all ended,
	// reads its grant again now.
	grantedLinks.ended(sessionId, ended?.because ? ended.userId : undefined);
	// GitHub refused their authorization, Chopin no longer admits them, or they were signed out
	// everywhere: what was minted on their word for work on machines ends with it, and so do the
	// Planners their sign-ins hold on machines, as a browser's sign-out alone does not.
	if (ended?.because) experiments?.userEnded(ended.userId, ended.before);
	let jobs = jobRunner?.ownerRevoked(sessionId);
	ownerBindings?.revokeSession(sessionId);
	await Promise.all([
		resetOpenAgents(() => true, sessionId),
		jobs,
		plannerAttachments?.sessionRevoked(sessionId),
		ended?.because ? machinePlanners?.signInEnded(sessionId) : undefined,
	]);
}

/**
 * A browser signed out of a login while documents' Planner turns (`works`) rested on it: the login
 * is kept for them alone, until they end and save. Its browser's sockets close, and everything else
 * resting on it ends now, as a sign-out ends it.
 */
async function sessionSignedOut(sessionId: string, works: readonly string[]): Promise<void> {
	let resting = new Set(works.map(workDocument).filter(channelId => channelId !== undefined));
	// A turn kept for the work resting here runs on, though its person's browser leaves its room
	// now: the room stays open until that turn ends, rather than close as no one's.
	for (let channelId of resting) {
		let room = Rooms.get(channelId);
		let chat = room?.plan?.chat;
		if (!room || !chat) continue;
		Chat.holdRunningTurn(chat, () => {
			let held = Rooms.hold(room.id);
			return () => {
				held.release();
				evict(held.room);
			};
		});
	}
	sessionSockets.revoke(sessionId);
	// The sign-out's write ended the apps this login approved: a link on one reads its grant again.
	grantedLinks.ended(sessionId);
	let jobs = jobRunner?.ownerRevoked(sessionId, resting);
	ownerBindings?.revokeSession(sessionId, resting);
	await Promise.all([
		resetOpenAgents(room => !resting.has(room.id), sessionId),
		jobs,
		plannerAttachments?.sessionRevoked(sessionId, resting),
	]);
}

/** Whether the turn a rest on a login was written for still runs (`plannerWorkRunning`). */
function workRunning(rest: LoginRest): boolean {
	return plannerWorkRunning(
		plannerAttachments,
		(channelId, turn) => !!experiments?.runnerUnsaved(channelId, turn),
		rest,
	);
}

/** Removes the rests of turns no longer running, one sweep at a time (`Sessions.sweep`). */
function sweepRests(): void {
	if (sweepingRests) return;
	sweepingRests = hostedAuth.sessions.sweep().catch(error => {
		console.error("chopin: could not remove work that stopped resting on its login -", error);
	}).finally(() => {
		sweepingRests = undefined;
	});
}

async function credentialsWillRotate(sessionId: string, revision: number): Promise<void> {
	let jobs = jobRunner?.credentialsWillRotate(sessionId, revision);
	ownerBindings?.revokeCredential(sessionId, revision);
	await Promise.all([
		resetOpenAgents(
			() => true,
			sessionId,
			revision,
			chopinWords(
				`GitHub credentials refreshed, so ${PLANNER_NAME}'s session was restarted. Ask it to continue.`,
			),
		),
		jobs,
	]);
}

async function channelOwnerReset(channelId: string): Promise<void> {
	Rooms.get(channelId)?.plan?.chat.initiative?.cancel();
	let jobs = jobRunner?.channelOwnerReset(channelId);
	ownerBindings?.revokeChannel(channelId);
	plannerAttachments?.ownerReset(channelId);
	await Promise.all([resetOpenAgents(room => room.id === channelId), jobs]);
}

githubApp = config.auth.app ? new GitHubAppClient(config.auth.app) : undefined;
let hostedAuth = registerAuthRoutes(router, {
	config: config.auth,
	storage,
	hold: credentialHold,
	...(githubApp ? { app: githubApp } : {}),
	agent: config.agent,
	onSessionRevoked: sessionRevoked,
	onSignedOut: sessionSignedOut,
	workRunning,
	// What was minted on their word ends at once, whether or not a login of theirs was left, and a
	// link on any of their apps, which that write ended, reads its grant again.
	onSignedOutEverywhere: async userId => {
		grantedLinks.ended(undefined, userId);
		experiments?.userEnded(userId);
	},
	// Its delete also ended the apps it approved: a link on one of them reads its grant again now,
	// and finds it ended.
	onDeleted: (sessionId, ended) =>
		grantedLinks.ended(sessionId, ended?.because ? ended.userId : undefined),
	// The AI launch a rest's session holds now on its document's link: its turn's, renewed or not.
	launchCurrent: (rest, launchId) => {
		let channelId = workDocument(rest.work);
		return channelId !== undefined
			&& attachedLink(channelId)?.sessionLaunch(rest.turn.session) === launchId;
	},
	onCredentialsWillRotate: credentialsWillRotate,
	lease: heldLease,
	writer: () => writerLease.holds(),
	onMachineRevoked: async id => {
		try {
			await machineStores?.disable(id);
		} finally {
			await repositoryStores?.machineEnded(id);
		}
	},
	onGitHubRevoked: (userId, before) => experiments?.userEnded(userId, before),
	onBaseChanged: async (repository, push) => experiments?.recordBasePush(repository, push),
	// Background work that waited for its payer to sign in goes on.
	onSignedIn: userId => {
		let channels = signedOutWork.get(userId);
		signedOutWork.delete(userId);
		for (let channelId of channels ?? []) {
			void ownerAvailable(channelId).catch(err =>
				console.error("chopin: could not wake a document's waiting work -", err)
			);
		}
	},
});
// A paired machine's Planner backend attaches with a credential from the connector routes.
machinePlanners = config.agent && config.harness === "remote"
	? new MachinePlanners({ ...hostedAuth, machineMay, lease: heldLease })
	: undefined;
experiments = registerExperimentRoutes(router, hostedAuth, {
	ai: () => aiCredentials,
	...(machineStores ? { machineStores } : {}),
	...(repositoryStores ? { repositoryStores } : {}),
	...(snapshotStore ? { snapshotStore } : {}),
	...(snapshotKeys ? { snapshotKeys } : {}),
	...(config.auth.app ? { app: new GitHubAppClient(config.auth.app) } : {}),
	planners: machinePlanners,
	attachments: () => plannerAttachments,
	documentFocused: id =>
		Rooms.all().some(room =>
			(room.id === id || room.parentChannelId === id)
			&& Array.from(room.members.values()).some(member => inView(member.data.focusedAt, viewNow()))
		),
	plannerStatus: announcePlanner,
	runnerChanged: announceRunner,
	// What a closing runner's Planner held for its save word runs there once no save is coming: what
	// waited for that Planner wakes as when it attaches (its line, then a Build handed to it, a Build
	// press kept for it, kept comments, and what waits for its owner).
	resumeTurns: channelId => {
		void ownerAvailable(channelId).catch(err =>
			console.error("chopin: could not wake work for a Planner kept on a closing runner -", err)
		);
		void resumeComments(channelId).catch(err =>
			console.error("chopin: could not send a document's kept comments again -", err)
		);
		void resumeLine(channelId).then(() => handBuildToPlanner(buildHandoffDeps(), channelId)).catch(
			err => console.error("chopin: could not start a document's waiting messages -", err),
		);
		void buildHoldService?.run(channelId);
	},
	operatorNotice: (id, notice) =>
		announceBuildNotice(id, notice).then(outcome => outcome === "posted" ? "posted" : "skipped"),
	snapshotNotice: async (id, notice) => {
		if (cutting) return false;
		let outcome = await announceBuildNotice(id, notice);
		return outcome === "archived" || outcome === "missing" || !cutting;
	},
	plannerInstruction: async (channelId, { id, userId, handle, text }) => {
		await pendingSystemInstructions.keep(
			{ channelId, id, instruction: { userId, handle, text } },
			true,
			true,
		);
		void pendingSystemInstructions.resume(channelId).catch(error =>
			console.error("chopin: could not hand an automatic instruction to the Planner -", error)
		);
	},
	plannerNotice: (id, text, noticeId) =>
		cutting
			? Promise.resolve(false)
			: announceBuildNotice(id, {
				id: noticeId ?? `planner-lost:${id}:${crypto.randomUUID()}`,
				text,
			}).then(outcome => outcome === "archived" || outcome === "missing" || !cutting).catch(
				error => {
					console.error("chopin: could not say what a lost machine took with a Planner -", error);
					return false;
				},
			),
	implementations: () => implementations,
	connectorVersion: config.connectorVersion,
	caps: config.caps,
	poolDefaultNeeds: config.poolDefaultNeeds,
	poolRunnerReleaseMs: config.poolRunnerReleaseMs,
	poolConnectionsMax: config.poolConnectionsMax,
	lease() {
		if (!writerLease.held) throw new Error("storage writer lease is unavailable");
		return writerLease.held;
	},
	context: currentDocumentTarget,
	async documentBaseBranch(id) {
		let live = Rooms.get(id)?.plan?.creation?.origin?.baseBranch;
		if (live) return live;
		let stored = await Service.loadStored(storage, id, new Date());
		return stored ? (await Service.readStored(stored)).creation?.origin?.baseBranch : undefined;
	},
	place: (id, experiment, view, decision, remove) =>
		withDocumentTransition(id, async () => {
			await Rooms.get(id)?.closing;
			await Rooms.get(id)?.opening;
			return withDocumentLock(id, async () => {
				let active = Rooms.get(id)?.plan;
				if (active) {
					return Service.placeExperimentReference(active, experiment, view, decision, remove);
				}
				let detached = await Service.open(id, documentBackend(), server);
				try {
					await Service.placeExperimentReference(detached, experiment, view, decision, remove);
				} finally {
					await Service.close(detached);
				}
			});
		}),
	changed(documentId) {
		if (server && !cutting) {
			broadcast(server, documentId, { kind: "experiment:changed", ts: 0, documentId });
		}
		void reviewCompletedInvestigations(documentId);
		void spikesChanged(documentId)
			.catch(err => console.error("chopin: could not settle spike findings -", err));
	},
	async canMutate(id) {
		let active = Rooms.get(id)?.plan;
		if (active) return !Service.implementationActive(active);
		let stored = await Service.loadStored(storage, id, new Date());
		let sidecar = stored?.sidecar as
			| { execution?: unknown; builds?: Array<{ state: string; kind?: string }> }
			| undefined;
		return !sidecar?.execution && !sidecar?.builds?.some(locksEditing);
	},
});
ownerBindings = new ActiveOwnerBindings(hostedAuth);
if (config.agent && config.harness === "remote") {
	plannerAttachments = new PlannerAttachments(hostedAuth, config.plannerAttachGraceMs, {
		// Under `AUTH_MODE=local`, which is never handed over, holds stay in memory.
		...(config.auth.local ? {} : {
			store: {
				put: hold => storage.plannerHolds.put(heldLease(), hold),
				putMany: holds => storage.plannerHolds.putMany(heldLease(), holds),
				delete: async channelId => {
					await storage.plannerHolds.delete(heldLease(), channelId);
				},
			},
		}),
		endAi: launchId => plannerAi?.end(launchId),
		aiHeld: (launchId, holding) => plannerAi?.held?.(launchId, holding),
		machineMay,
		// A question a rebuilt hold's client asks keeps its document open until it is answered.
		openDocument: async channelId => {
			if (deletingChannels.has(channelId) || archivingChannels.has(channelId)) {
				throw new Error("document is unavailable");
			}
			await Rooms.get(channelId)?.closing;
			let held = Rooms.hold(channelId);
			let release = () => {
				held.release();
				evict(held.room);
			};
			try {
				await plan(held.room, server);
			} catch (err) {
				release();
				throw err;
			}
			return release;
		},
	});
	hostedAuth.machines.onEnded(machineId => {
		void plannerAttachments?.machineEnded(machineId).catch(err =>
			console.error("chopin: could not end a machine's Planner hold -", err)
		);
	});
	plannerAttachments.onChange((channelId, planner) => {
		// A machine chosen for the document may start its Planner, or stop waiting to.
		experiments?.plannerChanged(channelId);
		announcePlanner(channelId);
		// A client that attaches or leaves brings or takes its models.
		announceModel(channelId);
		// Settlements that waited for a Planner can run now, and so can the messages waiting in line.
		if (planner.state === "attached") {
			// Background jobs that found its machine away run now, and only now.
			let opened = Rooms.get(channelId)?.plan;
			if (opened) conversationRuntime.machineAttached(opened);
			void ownerAvailable(channelId).catch(err =>
				console.error("chopin: could not wake work after a Planner attached -", err)
			);
		}
		if (planner.state === "attached") {
			void resumeComments(channelId).catch(err =>
				console.error("chopin: could not send a document's kept comments again -", err)
			);
		}
		if (planner.state === "attached" || planner.state === "none") {
			void resumeLine(channelId).then(async () => {
				if (planner.state === "attached") await handBuildToPlanner(buildHandoffDeps(), channelId);
			}).catch(err => console.error("chopin: could not resume waiting Planner work -", err));
		}
		// A Build press kept for this Planner drafts and builds now; one whose Planner left asks for
		// its runner again.
		if (planner.state === "attached" || planner.state === "none") {
			void buildHoldService?.run(channelId);
		}
	});
}
let definitions: JobDefinition[] = [];
if (config.backgroundJobs) {
	definitions.push(researchBriefDefinition({ config }));
	definitions.push(documentSummaryDefinition({
		config,
		current: currentDocumentTarget,
		refresh: target => summaryCoordinator?.enqueueNow(target) ?? Promise.resolve(),
		commitCurrent: commitCurrentSummary,
	}));
}
if (config.backgroundJobs && config.agent) {
	definitions.push(researchAnswerDefinition({ config }));
	definitions.push(versionSummaryDefinition({ config, versions: storage.versions }));
}
if (config.webResearch) {
	definitions.push(researchEvidenceDefinition({ config }));
}
let jobRegistry = new JobRegistry(definitions);
let jobService = new JobService({
	storage,
	registry: jobRegistry,
	lease() {
		if (!writerLease.held) throw new Error("storage writer lease is unavailable");
		return writerLease.held;
	},
	onChange: job => {
		jobRunner?.notify(job);
		if (job.state === "completed") {
			void descriptionProjector?.jobChanged(job).catch(err => {
				console.error("chopin: document description reconciliation failed -", err);
			});
		}
		// A failed job ends a request too; only completion used to reach the research service.
		if (researchJobSettles(job)) {
			void researchService?.jobChanged(job).catch(err => {
				console.error("chopin: research workspace reconciliation failed -", err);
			});
		}
	},
	publish: announceJobsChanged,
});
// Where each person's work runs on their own AI accounts, History's summaries are written on the
// accounts of whoever opened History and asked first; one with none is told so.
let historySummaries = new HistorySummaries({
	jobs: jobService,
	perPerson: channelId =>
		(config.harness === "copilot-sdk" || !!aiCredentials)
		&& plannerRunsPerPerson(config.harness, channelId),
	// Under the Copilot SDK they are written on the viewer's own Copilot, through their GitHub
	// sign-in, which AI accounts don't change.
	unpaid: async userId => {
		if (config.harness === "copilot-sdk") {
			return await copilotless(userId)
				? "unavailable"
				: undefined;
		}
		let refusal = aiCredentials && await aiAccountRefusal(aiCredentials, userId);
		return refusal?.code === "no-ai-account" ? "no-ai-account" : undefined;
	},
	wake: () => jobRunner?.wake(),
});
if (config.agent && config.backgroundJobs) researchBriefJobs = jobService;
if (config.backgroundJobs) {
	descriptionProjector = new DocumentDescriptionProjector({
		storage,
		lease() {
			if (!writerLease.held) throw new Error("storage writer lease is unavailable");
			return writerLease.held;
		},
		publish: announceChannel,
	});
}
researchService = new ResearchWorkspaceService({
	storage,
	jobs: jobService,
	lease() {
		if (!writerLease.held) throw new Error("storage writer lease is unavailable");
		return writerLease.held;
	},
	current: currentDocumentTarget,
	publish: announceResearchChanged,
	terminalNotice: announceResearchTerminal,
	settled: researchSettled,
	followedByDecision: researchFollowed,
});
referenceService = new ReferenceService({
	storage,
	current: currentDocumentTarget,
	research: researchService,
	id: ulid,
});
async function reviewCompletedInvestigations(channelId: string): Promise<void> {
	if (!config.agent || !experiments || draining) return;
	try {
		await readinessReviews.evidence(channelId);
	} catch (err) {
		console.error("chopin: investigation evidence review failed -", err);
	}
}

planStateWake = new StaleReadyWake({
	read: readPlanStateForWake,
	busy: id => plannerStateOf(id) === "working",
	start: async (id, compose) => {
		if (plannerAttachments && !await plannerReady(id)) return false;
		return serverInstruction(id, compose);
	},
	changed: id => {
		let opened = Rooms.get(id)?.plan;
		if (opened) announceImplementation(opened);
	},
	error: err => console.error("chopin: could not ask a Planner to check its plan -", err),
});
if (config.agent && config.backgroundJobs) {
	summaryCoordinator = new DocumentSummaryCoordinator({
		service: jobService,
		current: currentDocumentTarget,
		completed: job => descriptionProjector?.jobChanged(job) ?? Promise.resolve(),
		error: err => console.error("chopin: document description scheduling failed -", err),
	});
}
jobRunner = new JobRunner({
	storage,
	service: jobService,
	registry: jobRegistry,
	lease() {
		if (!writerLease.held) throw new Error("storage writer lease is unavailable");
		return writerLease.held;
	},
	resolveActivePlanner: async job => {
		// A remote document's workers run in its attached Planner client; without one, work waits.
		if (plannerAttachments && !plannerAttachments.attached(job.channelId)) return undefined;
		let binding = await ownerBindings!.resolve(job.channelId);
		if (!binding) return undefined;
		let payer = await workerPayer(job);
		let perPerson = plannerRunsPerPerson(config.harness, job.channelId);
		// A worker runs a model of its payer's own accounts, named outright: a remote machine's own
		// person's are its catalog, which a worker of theirs may leave to its default.
		let holder = modelChoices.holder?.(job.channelId);
		let models = !perPerson || !payer || holder === undefined
			? undefined
			: payer.userId === holder
			? { own: await modelChoices.catalog(job.channelId), linkOwn: true as const }
			: {
				own: await modelChoices.accounts?.(payer.userId, TURN_LIST_WAIT_MS),
				...(config.harness === "copilot-sdk" ? { copilot: true as const } : {}),
			};
		let credential = await workerCredential(
			binding,
			payer,
			perPerson,
			hostedAuth.sessions,
			models,
		);
		// Where work runs on the accounts of whoever caused it, work nobody can be named for waits,
		// leaving what it would have written as it was, rather than run on someone else's; under the
		// Copilot SDK, whose models run on its payer's own GitHub sign-in, so does work whose payer
		// isn't signed in.
		let waits = perPerson
			&& (!payer || (config.harness === "copilot-sdk" && !credential.token));
		if (waits) {
			binding.release();
			if (payer) waitForSignIn(payer.userId, job.channelId);
			if (!unpaidJobs.has(job.id)) {
				unpaidJobs.add(job.id);
				for (let oldest of unpaidJobs) {
					if (unpaidJobs.size <= 1_000) break;
					unpaidJobs.delete(oldest);
				}
				console.info(
					`chopin: ${job.type} job ${job.id} of document ${job.channelId} waits: `
						+ (payer
							? `@${payer.handle}, on whose GitHub sign-in it runs, isn't signed in`
							: "nobody whose AI accounts it would run on can be named")
						+ ", so what it writes stays as it was",
				);
			}
			return undefined;
		}
		return {
			credential,
			ownerKey: binding.ownerSessionId,
			binding: {
				kind: "active-planner",
				ownerSessionId: binding.ownerSessionId,
				ownerGeneration: binding.ownerGeneration,
				credentialRevision: binding.credentialRevision,
				repositoryId: binding.repository.id,
			},
			signal: binding.signal,
			active: binding.revalidate,
			release: binding.release,
		};
	},
	enabled: config.agent && config.backgroundJobs,
	globalConcurrency: 2,
	ownerConcurrency: 1,
	changed: announceJobsChanged,
	attemptProgress(job, diagnostic) {
		console.info(
			`chopin: background job ${job.type} ${job.id} attempt ${job.attempts} progress ${
				JSON.stringify(diagnostic)
			}`,
		);
	},
	attemptFailed(job, err, latestDiagnostic) {
		let reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
		let detail = err instanceof JobExecutionError && err.diagnostic
			? err.diagnostic
			: latestDiagnostic;
		let diagnostic = detail
			? ` diagnostic=${JSON.stringify(detail)}`
			: "";
		console.warn(
			`chopin: background job ${job.type} ${job.id} attempt ${job.attempts} failed - ${reason}${diagnostic}`,
		);
	},
	fatal: err => console.error("chopin: background job runner failed -", err),
});
buildHoldService = plannerAttachments && config.agent
	? buildHolds({
		store: storage.buildHolds,
		lease: heldLease,
		now: () => hostedAuth.clock(),
		storedNow: async () =>
			hostedAuth.storage.now ? await hostedAuth.storage.now() : hostedAuth.clock(),
		signedOutEverywhere: (userId, asked, generation) =>
			signedOutSince(storage, userId, asked, generation),
		signOutGeneration: userId => signOutGeneration(storage, userId),
		attached: plannerReady,
		// Asked again only for a press kept through a restart: the press's own cause.
		ask: (channelId, userId) =>
			experiments?.plannerAsked(channelId, "build", userId) ?? Promise.resolve(),
		writes: hold => memberWrites(hold.repository, hold.userId, undefined, hold.handle),
		// The very login a kept agent request was asked under: signed out, it never comes back. One
		// storage keeps signed in that this process hasn't opened yet can't be told about, and waits.
		sessionLive: sessionId => hostedAuth.sessions.standing(sessionId),
		channel: channelId => storage.channels.get(channelId),
		start: input => implementations!.startPlanBuild(input),
		built: hold =>
			withImplementationPlan(
				hold.channelId,
				async plan => builtAfter(plan.builds, hold.afterBuild),
			),
		forget: hold =>
			withImplementationPlan(hold.channelId, plan =>
				Service.exclusive(plan, async () => {
					if (builtAfter(plan.builds, hold.afterBuild)) return "built" as const;
					if (plan.buildRequested?.by === hold.userId) requestBuild(plan, undefined);
					return "forgotten" as const;
				})),
		busy: channelId => Rooms.get(channelId)?.plan?.chat.running,
		stopDraft: (channelId, draftId, cause) => {
			let opened = Rooms.get(channelId)?.plan;
			if (opened) Chat.stopDraft({ chat: opened.chat }, draftId, cause);
		},
		// Only while nothing else asks for the Planner: a message or a thread's reply waiting in
		// line, or a saved answer waiting for it, keeps the request.
		withdraw: async channelId => {
			if (plannerAttachments?.attached(channelId)) return;
			if ((await storage.chatQueue.list(channelId)).length > 0) return;
			if ((await storage.decisionAnswers.pending(channelId)).length > 0) return;
			experiments?.forgetPlannerRequest(channelId);
		},
		notice: (channelId, text) =>
			announceBuildNotice(channelId, {
				id: `build-held:${channelId}:${crypto.randomUUID()}`,
				text,
			}).then(() => {}),
		changed: channelId => {
			let opened = Rooms.get(channelId)?.plan;
			if (opened) announceImplementation(opened);
		},
	})
	: undefined;
implementations = registerImplementationRoutes(router, hostedAuth, {
	resumeMs: config.buildResumeMs,
	...(buildHoldService ? { holds: buildHoldService } : {}),
	connections: experiments.connections,
	takers: experiments.takers,
	mayTake: experiments.mayTake,
	pool: experiments.pool,
	identity: experiments.identity,
	sourceFor: experiments.sourceFor,
	launchRead: experiments.launchRead,
	busy: async connectionId =>
		(await experiments!.service.store.active()).some(item =>
			item.connectionId === connectionId && ["running", "publishing"].includes(item.state)
		),
	withPlan: withImplementationPlan,
	refusedNotice: (id, text) =>
		announceBuildNotice(id, { id: `build-refused:${id}:${crypto.randomUUID()}`, text }).then(
			() => {},
		),
	planStateChecking: (id, revision) => !!planStateWake?.checking(id, revision),
	planStateMarked: announcePlanStateMark,
	draftBuild: async ({ channel, repository, user, session, planRevision }) => {
		let openedChat: { context: Chat.Room; release: () => void };
		try {
			openedChat = await openRootChat(channel.id, session?.session.id, repository, {
				userId: user.id,
				handle: user.login,
			});
		} catch {
			return { kind: "planner-unavailable", message: "The document is unavailable." };
		}
		let { context, release } = openedChat;
		let opened = context.plan;
		let refusal = draftRefusal(opened);
		if (refusal) {
			release();
			return { kind: "planner-unavailable", message: refusal };
		}
		let done = Promise.withResolvers<string | undefined>();
		let result = await afterPlannerRequest(async requested => {
			await plannerStarting(channel.id, "build", user.id, requested);
			let { text, said } = draftInstruction(opened, user.login, true);
			return Chat.draftTasks(
				context,
				user.login,
				planRevision,
				text,
				said,
				failure => done.resolve(failure),
				user.id,
			);
		});
		if (!result.ok) {
			release();
			if (result.code === "planner-not-attached") {
				return { kind: "planner-not-attached", message: result.reason };
			}
			if (result.reason === Chat.BUSY_DRAFT) {
				return { kind: "planner-busy", message: result.reason };
			}
			return { kind: "planner-unavailable", message: result.reason };
		}
		requestBuild(opened, user.id);
		if (result.state === "ended") done.resolve(undefined);
		return {
			kind: "drafting",
			planRevision: result.draft.planRevision,
			draftId: result.draft.id,
			...(result.existing ? { joined: true } : {}),
			ended: done.promise,
			release,
		};
	},
});
registerMcpRoutes(router, hostedAuth, {
	lease() {
		if (!writerLease.held) throw new Error("storage writer lease is unavailable");
		return writerLease.held;
	},
}, {
	// A child's instruction runs on its root's Chat with the child as focus.
	invokePlanner: invokeDocumentPlanner,
	plannerNotAttached,
	...(experiments ? { launchCaller: experiments.mcpCaller } : {}),
	archiveChannel,
	isChannelDeleting: channelId => deletingChannels.has(channelId),
	onChannelRenamed: announceChannel,
	...(experiments ? { setNeeds: experiments.setNeeds } : {}),
	onChannelCreated: announceCatalogue,
	onDocumentPersisted: documentPersisted,
	onDecisionCommitted: opened => conversationRuntime.wake(opened),
	onPlannerAnswer: (channelId, id, generation, userId) =>
		handOffAnswer(channelId, id, generation, undefined, userId),
	decisionAnswers: mcpDecisionAnswers,
	...(buildHoldService ? { heldBuild: (id: string) => buildHoldService!.view(id) } : {}),
	// A request whose session sleeps is kept until it runs, as a Build plan click is.
	startBuild: input =>
		buildHoldService
			? buildHoldService.startOrKeep(input, {
				read: () =>
					withImplementationPlan(input.channel.id, async plan => ({
						revision: plan.revision,
						...(plan.builds.length ? { lastBuild: plan.builds.at(-1)!.id } : {}),
					})),
				refusal: async () =>
					plannerNotAttached(
						input.channel.id,
						new URL(await documentUrl(input.channel, storage.channels), hostedAuth.config.origin)
							.href,
						`${input.repository.owner}/${input.repository.name}`,
					),
			})
			: implementations!.startPlanBuild(input),
	buildWaiting: async id => implementations?.waiting(id),
	plannerState: plannerStateOf,
	planStateMarked: announcePlanStateMark,
	modelChoice: (from, userId) => plannerDocuments().modelChoice(from, userId),
	restoreChannel,
	serializeDocument: (channelId, action) =>
		withDocumentTransition(channelId, () => withDocumentLock(channelId, action)),
});
registerChannelRoutes(router, hostedAuth, {
	onAgentReset: channelOwnerReset,
	onChannelArchived: archiveChannel,
	onChannelDeleted: (id, by) => documentDeletion.delete(id, by),
	deletedChannel: id => documentDeletion.recent(id)?.channel,
	onChannelCreated: announceCatalogue,
	...(experiments
		? { fork: { refusal: experiments.forkRefusal, start: experiments.startFork } }
		: {}),
	renameChannel: (id, title) =>
		withImplementationPlan(
			id,
			opened => Service.exclusive(opened, () => Service.rename(opened, title)),
		),
	// Layout is channel metadata, not document content: no plan lock, and readers hear it at once.
	setFullWidth: async (id, fullWidth) => {
		let result = await storage.channels.setFullWidth({ id, fullWidth, now: hostedAuth.clock() });
		if (result.changed) announceChannel(result.channel);
		return result;
	},
	onChannelRestored: restoreChannel,
	onVersionRestore: restoreDocumentVersion,
	onVersionSummaries: config.backgroundJobs && config.agent
		? (channelId, versions, by) => historySummaries.ask(channelId, versions, by)
		: undefined,
	references: hostedAuth.github instanceof GitHubClient
		? new GitHubReferences(hostedAuth.github)
		: undefined,
});
registerMentionRoutes(router, hostedAuth, {
	current: currentDocumentTarget,
	research: async channelId =>
		(await storage.research.list(channelId, 100, true)).map(({ id, title }) => ({ id, title })),
	files: repositoryFiles,
	people: repositoryPeople,
});
registerResearchWorkspaceRoutes(router, hostedAuth, {
	service: researchService,
	async ensureOwner(channel, session, repository) {
		await Chat.resolveOwner(
			hostedAuth,
			{
				id: channel.repositoryId,
				owner: channel.repositoryOwner,
				name: channel.repositoryName,
				defaultBranch: repository.defaultBranch,
			},
			channel.id,
			plannerAttachments ? undefined : session.session.id,
		);
		await ownerAvailable(channel.id);
	},
});
registerNavigationRoutes(router, hostedAuth, { storage });
/** The documents inbox answers keep loaded for the work they started. */
const inboxHolds = new InboxHolds();
/** Stored documents kept restored briefly for the inbox's card reads. */
const storedCards = new Questions.StoredCards();
/** How the inbox reads a card: from its document's live room, else from storage. */
const cardReading: Questions.CardReading = {
	live: id => Rooms.get(id)?.plan,
	revision: async id => (await storage.channels.get(id))?.revision,
	load: id => Service.loadStored(storage, id, hostedAuth.clock()),
	stored: storedCards,
};
registerDecisionInboxRoutes(router, hostedAuth, {
	readCard: (channelId, cardId) => Questions.readOpenCard(cardReading, channelId, cardId),
	readPast: (channelId, cardId) => Questions.readSettledCard(cardReading, channelId, cardId),
	answer: input =>
		answerFromInbox({
			channels: storage.channels,
			unavailable: id => deletingChannels.has(id) || archivingChannels.has(id),
			withPlan: withImplementationPlan,
			saver: (opened, answer) =>
				conversation(Rooms.get(opened.id)!, answer.sessionId, answer.repository, {
					userId: answer.userId,
					handle: answer.resolver,
				}),
			remember: (opened, trigger, context) =>
				conversationRuntime.contexts.remember(opened, trigger, context),
			wake: opened => conversationRuntime.wake(opened),
			handOff: (channelId, id, generation, saver) =>
				handOffAnswer(channelId, id, generation, saver),
			canRun: opened =>
				!!config.agent && (!plannerAttachments || plannerAttachments.attached(opened.id)),
			keep: opened => {
				let held = Rooms.hold(opened.id);
				return {
					loaded: () => Rooms.get(opened.id) === held.room && held.room.plan === opened,
					release: () => {
						held.release();
						evict(held.room);
					},
				};
			},
			holds: inboxHolds,
			conversationPlan: !!config.conversationPlan,
		}, input),
});
/**
 * The log line of one catalog launch: its document and machine, what came of it and how long it
 * took, by step. Ids and durations only, never anything of a credential.
 */
function catalogLaunchLine(
	input: { channelId: string; machineId?: string },
	outcome: string,
	ms: number,
	steps: LaunchSteps,
): string {
	return `chopin: catalog launch for document ${input.channelId}`
		+ `${input.machineId ? ` on machine ${input.machineId}` : ""} ${outcome} in ${
			Math.round(ms)
		} ms`
		+ ` (document ${Math.round(steps.document)} ms, accounts ${Math.round(steps.accounts)} ms,`
		+ ` GitHub token ${Math.round(steps.signIn)} ms, Copilot access ${Math.round(steps.copilot)} ms`
		+ ` ${steps.copilotAsked ? "asked" : "held"}, stored ${Math.round(steps.stored)} ms,`
		+ ` checked ${Math.round(steps.checked)} ms, ${steps.attempts} attempt${
			steps.attempts === 1 ? "" : "s"
		})`;
}

/**
 * Whether `userId` has no Copilot their own GitHub sign-in reaches: none in this process, or Copilot
 * refusing the account. Copilot that can't be asked now says nothing of it.
 */
async function copilotless(userId: string): Promise<boolean> {
	let login = await hostedAuth.sessions.forUser(userId);
	return !login || await copilotRefuses(login.access.token);
}

let copilotRefuses = heldCopilotRefusals(copilotTokenCheck());

/**
 * The documents whose background work waits for each person to sign in again (under the Copilot SDK,
 * whose models run on their payer's own GitHub sign-in), woken once they do (`onSignedIn`).
 */
let signedOutWork = new Map<string, Set<string>>();

function waitForSignIn(userId: string, channelId: string): void {
	let channels = signedOutWork.get(userId) ?? new Set();
	channels.add(channelId);
	signedOutWork.delete(userId);
	signedOutWork.set(userId, channels);
	for (let oldest of signedOutWork.keys()) {
		if (signedOutWork.size <= 1_000) break;
		signedOutWork.delete(oldest);
	}
}

/** Whose AI accounts a background job's worker runs on under the remote harness (`jobPayer`). */
function workerPayer(job: { id: string; channelId: string; type: string; input: JsonValue }) {
	return jobPayer(job, storage);
}

/** The jobs whose work nobody could be named for, said once each in the log. */
let unpaidJobs = new Set<string>();

/** The AI launches a Planner session of this process holds now: those its owner still owns. */
let heldPlannerLaunches = new Set<string>();
let connectedAi = new AiCredentials({
	storage,
	machineMay,
	hold: credentialHold,
	key: config.auth.encryptionKey,
	...(config.auth.credentialVault ? { vault: config.auth.credentialVault } : {}),
	origin: config.auth.origin,
	clock: hostedAuth.clock,
	githubToken: githubSignIn(hostedAuth),
	copilotToken: copilotTokenCheck({ clock: () => hostedAuth.clock().getTime() }),
	writer: () => writerLease.holds(),
	lease: heldLease,
	// A run's launch lasts while Chopin still has the run; a session's while a session of this
	// process holds it, a restart's hold included once it is rebuilt; a link's catalog launch while
	// that link is attached to this process.
	ownerLive: async ({ launchId, owner, channelId }) => {
		if (owner?.startsWith("run:")) {
			return await experiments?.ownerRunLive(owner, channelId) ?? false;
		}
		if (owner?.startsWith("session:") || catalogOnly(owner)) {
			return heldPlannerLaunches.has(launchId);
		}
		return true;
	},
});
aiCredentials = connectedAi;
if (config.agent && config.harness === "remote") {
	let lists = accountModels({
		sources: userId => connectedAi.modelSources(userId),
		catalog: () => modelCatalogs.read(),
		changed: announceModels,
	});
	accountLists = lists;
	connectedAi.onChanged(userId => {
		accountsChangedAt.set(userId, Date.now());
		keptModels.changed(userId);
		lists.forget(userId);
	});
}
plannerAi = {
	launch: ({ sessionId, accounts, ...input }) =>
		handOut(connectedAi, {
			...input,
			owner: `session:${sessionId}`,
			expiresAt: new Date(hostedAuth.clock().getTime() + PLANNER_AI_LAUNCH_MS),
		}, { accounts }),
	// Each catalog launch says in the log how long it took and which step took it.
	catalog: async ({ linkId, accounts, ...input }) => {
		let steps = launchSteps();
		let started = performance.now();
		let outcome = "handed out";
		try {
			return await handOut(connectedAi, {
				...input,
				owner: `${CATALOG_OWNER}${linkId}`,
				expiresAt: new Date(hostedAuth.clock().getTime() + PLANNER_AI_LAUNCH_MS),
			}, { steps, accounts });
		} catch (error) {
			outcome = error instanceof AiLaunchRefused ? `refused (${error.code})` : "failed";
			throw error;
		} finally {
			console.info(catalogLaunchLine(input, outcome, performance.now() - started, steps));
		}
	},
	end: launchId => endLaunch(connectedAi, launchId),
	onChanged: listener => connectedAi.onChanged(listener),
	onStaleCatalog: listener => connectedAi.onStaleCatalog(listener),
	held: (launchId, holding) => {
		if (holding) heldPlannerLaunches.add(launchId);
		else heldPlannerLaunches.delete(launchId);
	},
	person: userId => connectedAi.personId(userId),
};
registerIssuers(hostedAuth.machines, launchIssuers(connectedAi, repositoryStores));
let recordedAi = new AiUsage({
	storage,
	lease: () => writerLease.held,
	clock: hostedAuth.clock,
});
aiUsage = recordedAi;
registerAiRoutes(router, hostedAuth, {
	credentials: connectedAi,
	proxy: aiProxy({ credentials: connectedAi, usage: recordedAi, catalog: modelCatalogs }),
	usage: recordedAi,
});
registerImageRoutes(router, hostedAuth);
registerAttachmentRoutes(router, hostedAuth, { limits: chatAttachmentLimits });
registerTranscriptionRoutes(
	router,
	hostedAuth,
	config.transcription
		? {
			maxBytes: config.transcription.maxBytes,
			transcribe: openaiTranscriber({
				model: config.transcription.model,
				apiKey: process.env.OPENAI_API_KEY!,
			}),
		}
		: undefined,
);
registerConnectorScript(router, {
	bundle: join(import.meta.dir, "../../connector/dist/connector.js"),
	source: join(import.meta.dir, "../../connector/src/main.ts"),
});
registerHealthRoutes(router, readiness, () => credentialHold.status());

try {
	await untilReachable(() => storage.health(), { where: databaseHost(config.storage.url) });
	// Base keys kept without the deployment ID they are bound to, as after a partial restore: never
	// started.
	if (snapshotKeys) await checkSnapshotDeployment(storage.machines);
} catch (err) {
	await storage.close().catch(() => {});
	let reason = err instanceof Error ? err.message : String(err);
	console.error(`chopin: storage could not start - ${reason}`);
	process.exit(1);
}

/** Where the time went from taking the lease to being ready, for the hand-over budget. */
let startup: Record<string, number> = {};
let timed = async <T>(name: string, step: () => Promise<T>): Promise<T> => {
	let started = performance.now();
	try {
		return await step();
	} finally {
		startup[name] = Math.round(performance.now() - started);
	}
};

let listening: Server<SocketData> | undefined;
/** Until this process takes the writer lease, when it next unwraps stored credentials' keys. */
let warming: ReturnType<typeof setTimeout> | undefined;
/**
 * Unwraps, in standby, the data keys of the sign-ins and AI credentials this process opens as it
 * takes over, where Key Vault sealed them, so the handover waits on no Key Vault; again before
 * they expire, while the wait goes on.
 */
function warmCredentials(): void {
	let started = performance.now();
	let over = () => !!writerLease.held || !!leaseWait?.signal.aborted;
	void hostedAuth.sessions.warm(over)
		.then(people => aiCredentials?.warm(people, over))
		.then(() =>
			console.info(
				`chopin: unwrapped the keys of stored credentials in standby (${
					Math.round(performance.now() - started)
				} ms)`,
			)
		)
		.catch(err =>
			console.warn(
				"chopin: could not unwrap the keys of stored credentials in standby -",
				err instanceof Error ? err.message : String(err),
			)
		)
		.finally(() => {
			if (writerLease.held || leaseWait?.signal.aborted) return;
			warming = setTimeout(warmCredentials, UNWRAPPED_FOR_MS / 2);
		});
}
if (config.handover.wait) {
	// Before the wait, so a stop that arrives in standby leaves at once with nothing to release.
	process.on("SIGINT", signal);
	process.on("SIGTERM", signal);
	requests.hold();
	server = listening = listen();
	console.log(
		`chopin: standby on ${config.host}:${config.port}, waiting for the writer lease`,
	);
	// Sealing under Key Vault off, there is nothing to unwrap, and Key Vault is asked nothing.
	if (config.auth.credentialVault) warmCredentials();
	standbyWarmup = new StandbyWarmup(storage);
	standbyWarmup.start();
}

let acquiredAt = 0;
let waitedForLease = false;
let resetLease!: Lease;
try {
	let owner = crypto.randomUUID();
	let acquired: Lease | undefined;
	if (config.handover.wait) {
		leaseWait = new AbortController();
		acquired = await acquireWhenFree(storage.leases, {
			name: "chopin:writer",
			owner,
			ttlMs: LEASE_TTL_MS,
			pollMs: LEASE_POLL_MS,
			signal: leaseWait.signal,
			waiting: holder => {
				waitedForLease = true;
				console.log(
					`chopin: the writer lease is held until ${holder.expiresAt.toISOString()}; waiting for its release`,
				);
			},
			failed: err =>
				console.warn(
					`chopin: could not read the writer lease; trying again - ${leaseReadFailure(err)}`,
				),
			watchFailed: err =>
				console.warn(
					`chopin: lease release listener unavailable; falling back to polling every ${LEASE_POLL_MS} ms - ${
						leaseReadFailure(err)
					}`,
				),
		});
		if (!acquired && draining) {
			// A stop arrived in standby: its drain ends the process, with nothing here to undo.
			await draining.catch(() => {});
			await new Promise<never>(() => {});
		}
	} else {
		// A server that stopped without warning keeps the lease until it expires, as nothing renews
		// it: one started by hand right after waits that out, and only a running writer refuses it.
		// While the database can't be reached at all, the start waits for it (`untilReachable`), as for
		// the health check: a restart during a database failover then serves once it is back.
		acquired = await untilReachable(() =>
			outlastStoppedHolder(storage.leases, {
				name: "chopin:writer",
				owner,
				ttlMs: LEASE_TTL_MS,
				pollMs: LEASE_POLL_MS,
				graceMs: LEASE_GRACE_MS,
				waiting: (left, holder) =>
					console.log(
						`chopin: waiting up to ${
							Math.ceil(left / 1000)
						}s for the previous server's writer lease to expire (held until ${holder.expiresAt.toISOString()}); `
							+ `if a running server still renews it, this one exits ${
								LEASE_GRACE_MS / 1000
							} seconds after that`,
					),
				failed: err =>
					console.warn(
						`chopin: could not read the writer lease; trying again - ${leaseReadFailure(err)}`,
					),
			}), { where: databaseHost(config.storage.url) }).catch(err => {
				console.warn(`chopin: could not read the writer lease - ${leaseReadFailure(err)}`);
				return undefined;
			});
	}
	if (warming) clearTimeout(warming);
	if (!acquired) {
		standbyWarmup?.stop();
		let found = await storage.leases.peek("chopin:writer").catch(() => undefined);
		throw new Error(writerRefusal(found, LEASE_TTL_MS));
	}
	standbyWarmup?.takeover();
	acquiredAt = performance.now();
	readiness.acquired();
	writerLease.hold(acquired);
	if (!config.handover.wait) {
		// A stop that arrives while startup still runs must release the lease, or the next start finds it held.
		process.on("SIGINT", signal);
		process.on("SIGTERM", signal);
	}
	let resetting = timed(
		"reset",
		() => storage.sessions.reset(new Date(), acquired!, LEASE_TTL_MS),
	).then(reset => {
		writerLease.held = reset.lease;
		return reset;
	});
	resettingLease = resetting;
	let reset = await resetting;
	resetLease = reset.lease;
} catch (err) {
	await shutdownHarnesses();
	standbyWarmup?.stop();
	if (writerLease.held) await storage.leases.release(writerLease.held).catch(() => {});
	if (listening) await listening.stop(true).catch(() => {});
	await storage.close().catch(() => {});
	let reason = err instanceof Error ? err.message : String(err);
	console.error(`chopin: storage writer lease could not start - ${reason}`);
	process.exit(1);
}
writerLease.start();
sessionCleanup = setInterval(cleanSessions, SESSION_CLEANUP_MS);
refusalRecheck = setInterval(() => {
	recheckingRefusals ??= hostedAuth.sessions.recheckRefusals().catch(err => {
		console.error(
			"chopin: could not read again which people GitHub refused -",
			err instanceof Error ? err.message : String(err),
		);
	}).finally(() => {
		recheckingRefusals = undefined;
	});
}, REFUSAL_RECHECK_MS);
// Apart from the clean-up above, so a slow GitHub holds up nothing else.
pendingSweep = setInterval(() => {
	settlingPending ??= hostedAuth.sessions.settlePending().catch(err => {
		console.error("chopin: could not ask GitHub again about pending refusals -", err);
	}).finally(() => {
		settlingPending = undefined;
	});
}, PENDING_SWEEP_MS);
machineWaitSweep = setInterval(() => {
	for (let room of Rooms.all()) {
		let opened = room.plan;
		if (!opened || opened.chat.closed || opened.parentChannelId) continue;
		let at = Date.now();
		let chats = [opened.chat, ...opened.chat.childChats?.values() ?? []];
		if (!chats.some(chat => chat.entries.some(entry => Chat.machineWaitOver(entry, at)))) continue;
		void checkMachineWait(room.id).catch(err =>
			console.error("chopin: could not end messages that waited an hour for their machine -", err)
		);
	}
}, MACHINE_WAIT_SWEEP_MS);
/**
 * An AI connection's row, keyed by its person and provider: moved only while its `column` still
 * holds the value the job read, and only its values under a form being retired.
 */
let movesAi = async (
	{ column, key, bytes }: { column: SealedColumn; key: string; bytes: Uint8Array },
	retiring: readonly CredentialForm[],
) => {
	let [userId, provider] = key.split("\n");
	let listed = {
		column: column === "ai_credentials.tokens" ? "tokens" as const : "ciphertext" as const,
		bytes,
	};
	return userId && provider && isAiProvider(provider)
		? await connectedAi.moveStored(userId, provider, listed, retiring)
		: "unopenable" as const;
};
/**
 * Moves stored credentials off the forms an operator is retiring (`bun run credentials retire`), as
 * the writer, every ten minutes: each store opens its own values for their records. A form new
 * values are sealed under is read from one seal made ready, which is all a sealer of any kind needs.
 */
let credentialMoves = new CredentialMoves({
	storage,
	movers: {
		"ai_credentials.ciphertext": movesAi,
		"ai_credentials.tokens": movesAi,
		"web_sessions.credential_ciphertext": value => hostedAuth.sessions.moveStored(value),
		"web_sessions.held_ciphertext": value => hostedAuth.sessions.moveStored(value),
		"revocations_owed.ciphertext": value => hostedAuth.sessions.moveStored(value),
		...(repositoryStores
			? {
				"repository_logins.ciphertext": value => repositoryStores!.moveStored(value),
			}
			: {}),
	},
	target: async () =>
		(await new CredentialSealer(
			config.auth.encryptionKey,
			"chopin:credential-form:v1",
			config.auth.credentialVault,
		).prepare()).form,
	writer: () => writerLease.holds() && !draining,
});
credentialMoveSweep = setInterval(() => {
	if (!writerLease.holds() || draining) return;
	movingCredentials ??= credentialMoves.pass().catch(err => {
		console.error(
			"chopin: could not move stored credentials off the forms being retired -",
			err instanceof Error ? err.message : String(err),
		);
	}).finally(() => {
		movingCredentials = undefined;
	});
}, CREDENTIAL_MOVE_EVERY_MS);

try {
	// Independent pre-ready steps overlap while keeping every security and ownership dependency
	// intact: all four branches join strictly before readiness and request release, and `holds`
	// waits for `logins` before rebuilding Planner holds so session callbacks observe every login.
	let childrenStep = timed("children", async () => {
		// Before any room opens, so no child Conversation is ever loaded or served.
		let children = await storage.collaboration.dropChildConversations(resetLease);
		if (children.cleared.length) {
			for (let id of children.cleared) standbyWarmup?.evict(id);
			console.info(`chopin: cleared ${children.cleared.length} child conversation(s)`);
		}
		if (children.kept.length) {
			console.warn(
				`chopin: kept ${children.kept.length} child conversation(s) cited by decisions: ${
					children.kept.join(", ")
				}`,
			);
		}
	});
	// Before anything is served or attaches, with the lease renewing meanwhile: every login storage
	// keeps sealed works again for its person's Planners and background work, whether or not their
	// browser is open, once their admission is checked again, and each is told in the log. A browser
	// request still needs its own cookie.
	let loginsStep = timed("logins", () =>
		hostedAuth.sessions.restoreSealed().catch(error => {
			console.error(
				"chopin: could not restore stored sign-ins; each comes back as its browser calls -",
				error,
			);
			return 0;
		}));
	// Before anything attaches or is served, so a client that returns finds its hold.
	let holdsStep = plannerAttachments && !config.auth.local
		? timed("holds", async () => {
			let rows = await storage.plannerHolds.list();
			let heldMachineRows = rows.filter(row => row.machineId);
			let heldChannels = await restoreHeldChannels({
				logins: loginsStep,
				channels: () =>
					heldMachineRows.length > 0
						? storage.channels.getMany(heldMachineRows.map(row => row.channelId))
						: Promise.resolve(new Map<string, ChannelRecord>()),
				restore: () => plannerAttachments!.restore(rows),
			});
			// A document already open has had its chance to ask the rebuilt holds' questions again.
			for (let row of rows) {
				let opened = Rooms.get(row.channelId)?.plan;
				if (opened) {
					plannerAttachments!.rejoinInputs(row.channelId, plannerQuestions(opened, server));
				}
			}
			// Which documents are in use lived in the process that has gone, and a machine is asked to
			// run only the Planners of documents in use: one told it runs none stops its backend. Read
			// their channels in one batch so startup holds never stall behind N channel reads.
			await Promise.all(
				heldMachineRows.map(row =>
					experiments!.plannerSeen(row.channelId, heldChannels.get(row.channelId))
				),
			);
		})
		: Promise.resolve();
	let experimentsStep = timed("experiments", () => experiments!.restoreInvestigations());
	let settledStartup = await Promise.allSettled([
		childrenStep,
		loginsStep,
		holdsStep,
		experimentsStep,
	]);
	let startupFailure = settledStartup.find(result => result.status === "rejected");
	if (startupFailure && startupFailure.status === "rejected") throw startupFailure.reason;
	// Until the builds an earlier process left are found, nothing starts on any machine: what is
	// asked for meanwhile waits in line, and those found join it by when they were asked for.
	experiments!.connections.recovering();
	server = listening ??= listen();
	if (!draining) {
		stopExperimentSweeps = startExperimentSweeps(() => experiments!.sweep(), SWEEP_MS);
		// Only now, with every Planner hold and handed-over turn a restart brought back rebuilt, does
		// anything judge whether work resting on a login still runs, counted from this process's looks.
		restSweep = setInterval(sweepRests, REST_SWEEP_MS);
		restSweep.unref();
	}
	jobRunner.start();
	// Ready is decided here, once, from state the process already holds, so a check never
	// runs a query: the lease, a finished start, a transaction that completes and the client.
	await storage.health();
	// A build still waiting for a slot on its machine was never claimed, so nothing else brings it
	// back: found from here, off the readiness path, as a long scan must not hold a hand-over.
	if (implementations) void implementations.restore(() => storage.channels.building());
	else experiments!.connections.recovered();
	let index = join(CLIENT, "index.html");
	if (!config.devClient && !existsSync(index)) {
		console.error(`chopin: ${index} does not exist, so this process stays not ready`);
	} else {
		readiness.started();
		// Each allowed team is bound now, not at its first use, and entries no longer listed forgotten.
		void hostedAuth.teams?.sync();
		// Turns an earlier process handed over are held open first, so nothing waiting in their
		// Chats' lines starts beside them; then the messages an earlier process kept waiting in line,
		// through a restart or a hand-over.
		void adoptHandedTurns().catch(err =>
			console.error("chopin: could not hold open the turns an earlier process handed over -", err)
		).then(() => resumeWaitingChats()).catch(err =>
			console.error("chopin: could not start the messages an earlier process kept waiting -", err)
		).then(() => buildHoldService?.resume()).catch(err =>
			console.error("chopin: could not resume the Build presses an earlier process kept -", err)
		);
		// Holds are rebuilt and runs recovered: an AI launch an earlier process left with no run or
		// session, its end lost with it, ends now, and with each sweep from here on.
		aiRetiring = true;
		void connectedAi.retire().catch(err =>
			console.error("chopin: could not end the AI launches nothing owns -", err)
		);
		// Defer speculative account-model warming off the immediate handover reconnect burst so
		// reconnect opens and edits get the database pool first; explicit composer reads still run.
		if (waitedForLease && !draining) {
			accountWarm.defer(HANDOVER_MAINTENANCE_DELAY_MS, HANDOVER_ACCOUNT_WARM_STEP_MS);
		}
		let held = requests.release();
		console.log(
			`chopin: ready ${
				Math.round(performance.now() - acquiredAt)
			} ms after taking the writer lease (${
				Object.entries(startup).map(([name, ms]) => `${name} ${ms} ms`).join(", ")
			})${
				held.held
					? `; held ${held.held} request(s) while waiting, longest ${held.longestMs} ms, ${held.expired} answered 503`
					: ""
			}`,
		);
		// Non-urgent maintenance sweeps stay off the handover reconnect burst for a few seconds when
		// taking over from a live writer so they never starve client opens and edits on the DB pool.
		let runStartupMaintenance = () => {
			if (draining || !writerLease.holds()) return;
			cleanSessions();
			// Off the readiness path: a message an earlier release held is left as an ordinary one.
			void retireHeldMessages().catch(err =>
				console.error("chopin: could not close the messages an earlier release held -", err)
			);
			void retireAiRequests().catch(err =>
				console.error("chopin: could not mark an earlier release's unfinished AI requests -", err)
			);
			void fillOpenCardSummaries().catch(err =>
				console.error("chopin: could not fill open decision summaries -", err)
			);
			void fillDecisionHistory().catch(err =>
				console.error("chopin: could not fill settled decisions for search -", err)
			);
			// After readiness, because it grows with the work a document left unfinished and a
			// proxy must not wait for that. A failure stops the process, as it did before readiness,
			// unless the database could not be reached.
			recoverResearch();
		};
		if (waitedForLease) {
			maintenanceTimer = setTimeout(() => {
				maintenanceTimer = undefined;
				runStartupMaintenance();
			}, HANDOVER_MAINTENANCE_DELAY_MS);
			maintenanceTimer.unref();
		} else {
			runStartupMaintenance();
		}
	}
} catch (err) {
	let expiring = experiments?.connections.stopExpiring();
	let sweeping = stopExperimentSweeps?.(expiring) ?? expiring;
	if (listening) await listening.stop(true).catch(() => {});
	if (researchRecoveryTimer) clearTimeout(researchRecoveryTimer);
	if (maintenanceTimer) clearTimeout(maintenanceTimer);
	if (sessionCleanup) clearInterval(sessionCleanup);
	if (refusalRecheck) clearInterval(refusalRecheck);
	if (pendingSweep) clearInterval(pendingSweep);
	if (machineWaitSweep) clearInterval(machineWaitSweep);
	if (restSweep) clearInterval(restSweep);
	await sweeping;
	let stoppingLease = writerLease.stop();
	await cleaningSessions;
	await stoppingLease;
	summaryCoordinator?.close();
	planStateWake?.close();
	let stoppingJobs = jobRunner.shutdown();
	ownerBindings.revokeAll();
	await stoppingJobs.catch(() => {});
	await shutdownHarnesses();
	standbyWarmup?.stop();
	if (writerLease.held) await storage.leases.release(writerLease.held).catch(() => {});
	await storage.close().catch(() => {});
	throw err;
}

console.log(describe(config));
// Once, off the readiness path: whether Azure hands Chopin a key and a credential it signs works.
if (snapshotStore) {
	void snapshotStore.check().then(({ ready, line }) => {
		if (line) (ready ? console.info : console.error)(line);
	});
}
