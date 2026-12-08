import { ulid } from "@chopin/dialect";
import { digestPrefix, inventoryTime, type PoolWorkRow, sessionsPrefix } from "../pool-work";
import { finalizeTitleReceipt } from "../title";
import {
	ChannelArchived,
	ChannelEpochChanged,
	ChannelMissing,
	conflict,
	missing,
	unavailable,
	WriterLeaseLost,
} from "../errors";
import { documentSlug, documentSlugCandidate } from "../../channels/slug";
import { sidecarUnansweredDecisions } from "../../questions/unanswered";
import { childSidecarWithoutConversation } from "../child-conversation";
import { MemoryBackgroundJobStore } from "./jobs";
import { MemoryExperimentStore } from "./experiments";
import { MemoryChatAttachmentStore } from "./chat-attachments";
import { MemoryImageStore } from "./images";
import { MemoryDecisionAnswerStore } from "./decision-answers";
import { MemoryDecisionInboxStore } from "./decision-inbox";
import { MemoryDocumentVersionStore } from "./versions";
import { MemoryMachineStore } from "./machines";
import { MemoryPoolStore } from "./pool";
import { MemoryDeferredTurnStore } from "./deferred-turns";
import { MemoryMcpInvocationStore } from "./mcp-invocations";
import { MemorySystemInstructionStore } from "./system-instructions";
import { MemoryMcpSessionStore } from "./mcp-sessions";
import { MemoryPlannerCredentialStore } from "./planner-credentials";
import { MemoryMachineDatabaseStore } from "./machine-databases";
import { MemoryRepositoryLoginStore } from "./repository-logins";
import { MemoryCredentialFormStore } from "./credential-forms";
import { MemoryAiCredentialStore, MemoryAiPlaceholderStore } from "./ai-credentials";
import { MemoryAiUsageStore } from "./ai-usage";
import { MemoryAllowedTeamStore } from "./allowed-teams";
import { MemoryDocumentRefStore } from "./document-refs";
import { MemoryGitHubRefusalStore } from "./github-refusals";
import { MemoryOAuthStore } from "./oauth";
import { MemoryCopilotAnswerStore } from "./copilot-answers";
import { AiCutoffs } from "../ai-cutoffs";
import { REVOCATION_LOGINS } from "../port";
import { MemoryChatThreadStore } from "./chat-threads";
import { MemoryPlannerLinkHoldStore } from "./planner-holds";
import { MemoryPlannerCatalogStore } from "./planner-catalogs";
import { MemoryPlannerModelChoiceStore } from "./planner-model-choices";
import { MemoryResearchWorkspaceStore } from "./research";
import {
	changesOs,
	CHECKPOINT_RETAIN_UPDATES,
	fixedOsNeeds,
	researchProjectionAllowed,
	ResearchProjectionConflict,
	StandingEnded,
} from "../model";

import { SIGN_OUT_PENDING } from "../sign-out-pending";
import type {
	AddUserProject,
	AddUserProjectResult,
	AgentState,
	BuildHold,
	CatchUpResult,
	ChannelArchiveInput,
	ChannelArchiveResult,
	ChannelCursor,
	ChannelDecisionCount,
	ChannelDelete,
	ChannelNeedsInput,
	ChannelNeedsResult,
	ChannelPage,
	ChannelRecord,
	ChannelScanCursor,
	ChannelScanPage,
	ChannelSnapshot,
	ChannelUpdate,
	ChannelWidthInput,
	ChatQueueRow,
	CommitChannel,
	CommitResult,
	CreateChannel,
	FixChannelOsInput,
	JsonValue,
	Lease,
	LeasePeek,
	LoginRest,
	PreReadCursor,
	PublishChannelDescription,
	PublishChannelDescriptionResult,
	RecordNavigationVisit,
	RenameChannel,
	RenameResult,
	ReplaceChannel,
	RestTurn,
	SaveCheckpoint,
	StoredChannel,
	StoredEvent,
	StoredWebSession,
	TranscriptDelta,
	TranscriptEntryRow,
	UpdateAgentContext,
	UserNavigation,
	UserProject,
	UserRecord,
} from "../model";
import type {
	AiCredentialStore,
	AiPlaceholderStore,
	AiUsageStore,
	AllowedTeamStore,
	BackgroundJobStore,
	BuildHoldStore,
	ChannelStore,
	ChatAttachmentStore,
	ChatQueueStore,
	ChatThreadStore,
	CollaborationStore,
	CopilotAnswerStore,
	CredentialFormStore,
	DecisionAnswerStore,
	DecisionInboxStore,
	DeferredTurnStore,
	DocumentRefStore,
	DocumentVersionStore,
	GitHubRefusalStore,
	ImageStore,
	LeaseStore,
	MachineDatabaseStore,
	MachineStore,
	McpInvocationStore,
	McpSessionStore,
	NavigationStore,
	OAuthStore,
	OwedRevocation,
	PlannerCatalogStore,
	PlannerCredentialStore,
	PlannerLinkHoldStore,
	PlannerModelChoiceStore,
	PoolStore,
	RepositoryLoginStore,
	ResearchWorkspaceStore,
	RevocationOwedStore,
	SealedValue,
	SessionStore,
	StorageAdapter,
	UserStore,
} from "../port";

/**
 * Whether a sidecar holds threads storage keeps beside it, as the PostgreSQL rows do (`threadRows`):
 * threads each told apart by an id, and whole-number counters.
 */
function holdsThreads(sidecar: JsonValue | undefined): boolean {
	if (!sidecar || typeof sidecar !== "object" || Array.isArray(sidecar)) return false;
	let { threads, revision, documentSeq } = sidecar;
	if (!Array.isArray(threads) || !Number.isSafeInteger(revision)) return false;
	if (!Number.isSafeInteger(documentSeq)) return false;
	let ids = threads.map(thread => (thread as { id?: unknown } | null)?.id);
	return ids.every(id => typeof id === "string") && new Set(ids).size === ids.length;
}

function bytes(value: Uint8Array): Uint8Array {
	return new Uint8Array(value);
}

function json(value: JsonValue): JsonValue {
	return structuredClone(value);
}

function user(value: UserRecord): UserRecord {
	return { ...value, createdAt: new Date(value.createdAt), updatedAt: new Date(value.updatedAt) };
}

function session(value: StoredWebSession): StoredWebSession {
	return {
		...value,
		expiresAt: new Date(value.expiresAt),
		createdAt: new Date(value.createdAt),
		...(value.presented ? { presented: bytes(value.presented) } : {}),
		...(value.credentials
			? {
				credentials: {
					...value.credentials,
					secretHash: bytes(value.credentials.secretHash),
					ciphertext: bytes(value.credentials.ciphertext),
				},
			}
			: {}),
	};
}

/** A rest's key on its login: one per work and agent session. */
function restKey(work: string, turn: RestTurn): string {
	return `${work}\u0000${turn.session}`;
}

function project(value: UserProject): UserProject {
	return { ...value, addedAt: new Date(value.addedAt) };
}

function navigation(value: UserNavigation): UserNavigation {
	return { ...value, updatedAt: new Date(value.updatedAt) };
}

/** `value` needing `needs`, none where the list is empty. */
function withNeeds(value: ChannelRecord, needs: readonly string[]): ChannelRecord {
	let { needs: _, ...rest } = value;
	return needs.length ? { ...rest, needs: [...needs] } : rest;
}

function channel(value: ChannelRecord): ChannelRecord {
	let { archivedAt, description, ...record } = value;
	return {
		...record,
		createdAt: new Date(value.createdAt),
		updatedAt: new Date(value.updatedAt),
		...(archivedAt ? { archivedAt: new Date(archivedAt) } : {}),
		...(description
			? { description: { ...description, updatedAt: new Date(description.updatedAt) } }
			: {}),
	};
}

/** A copy of a checkpoint, its sidecar left out (`null`) where a lean load does not read it. */
function snapshot(value: ChannelSnapshot, withoutSidecar = false): ChannelSnapshot {
	return {
		...value,
		document: bytes(value.document),
		sidecar: withoutSidecar ? null : json(value.sidecar),
		createdAt: new Date(value.createdAt),
	};
}

function agent(value: AgentState): AgentState {
	return { ...value, updatedAt: new Date(value.updatedAt) };
}

function lease(value: Lease): Lease {
	return { ...value, expiresAt: new Date(value.expiresAt) };
}

type Operation = CommitResult;

/** A strict in-memory adapter used by domain tests, not a production fallback. */
export class MemoryStorage implements StorageAdapter {
	readonly driver = "memory";
	readonly experiments = new MemoryExperimentStore({
		exists: id => this.#channels.has(id),
		active: id => !this.#channels.get(id)?.archivedAt,
		fence: lease => this.#assertLease(lease),
		runnerHolds: (documentId, claim) =>
			this.#machines.runnerHolds(claim.machineId, documentId, claim.tokenHash),
		channel: id => this.#channels.get(id),
		createChannel: input =>
			this.#createChannel({
				...input,
				title: input.title,
			}),
	});

	#users = new Map<string, UserRecord>();
	#sessions = new Map<string, StoredWebSession>();
	#projects = new Map<string, UserProject[]>();
	#navigation = new Map<string, UserNavigation>();
	#channels = new Map<string, ChannelRecord>();
	/** When each document's Planner was last reset. */
	#plannerResets = new Map<string, Date>();
	#channelSlugs = new Map<string, Map<string, string>>();
	#snapshots = new Map<string, ChannelSnapshot>();
	#sequences = new Map<string, number>();
	#updates = new Map<string, ChannelUpdate[]>();
	#events = new Map<string, StoredEvent[]>();
	#sidecars = new Map<string, JsonValue>();
	#operations = new Map<string, Map<string, Operation>>();
	#agents = new Map<string, AgentState>();
	#leases = new Map<string, Lease>();
	#leaseWatchers = new Map<string, Set<() => void>>();
	/** How many times each document has been archived, which a restore never takes back. */
	#archiveGenerations = new Map<string, number>();
	readonly #images = new MemoryImageStore({
		channelExists: id => this.#channels.has(id),
		userExists: id => this.#users.has(id),
	});
	readonly images: ImageStore = this.#images;
	readonly #chatAttachments = new MemoryChatAttachmentStore({
		channelExists: id => this.#channels.has(id),
		userExists: id => this.#users.has(id),
	});
	readonly chatAttachments: ChatAttachmentStore = this.#chatAttachments;
	readonly #chatQueue = new Map<string, ChatQueueRow>();
	readonly chatQueue: ChatQueueStore = {
		put: async (lease, row) => {
			this.#assertLease(lease);
			if (!this.#channels.has(row.channelId)) throw new Error("channel is missing");
			this.#chatQueue.set(
				JSON.stringify([row.channelId, row.thread, row.entryId]),
				structuredClone(row),
			);
		},
		delete: async (lease, channelId, thread, entryId) => {
			this.#assertLease(lease);
			this.#chatQueue.delete(JSON.stringify([channelId, thread, entryId]));
		},
		list: async channelId =>
			[...this.#chatQueue.values()]
				.filter(row => row.channelId === channelId && this.#channels.has(channelId))
				.sort((a, b) =>
					a.createdAt.getTime() - b.createdAt.getTime() || a.entryId.localeCompare(b.entryId)
				)
				.map(row => structuredClone(row)),
		channels: async () =>
			[...new Set([...this.#chatQueue.values()].map(row => row.channelId))]
				.filter(id => {
					let channel = this.#channels.get(id);
					return !!channel && !channel.archivedAt && !channel.parentChannelId;
				})
				.sort(),
	};
	readonly #buildHolds = new Map<string, BuildHold>();
	readonly buildHolds: BuildHoldStore = {
		hold: async (lease, hold) => {
			this.#assertLease(lease);
			if (!this.#channels.has(hold.channelId)) throw new Error("channel is missing");
			let kept = this.#buildHolds.get(hold.channelId);
			if (!kept || kept.endedAt) {
				let next: BuildHold = { ...structuredClone(hold), seq: (kept?.seq ?? 0) + 1 };
				delete next.endedAt;
				delete next.ended;
				delete next.draftedAt;
				kept = next;
				this.#buildHolds.set(hold.channelId, kept);
			}
			return structuredClone(kept);
		},
		get: async channelId => {
			let kept = this.#buildHolds.get(channelId);
			return kept && structuredClone(kept);
		},
		drafting: async (lease, channelId, id, at) => {
			this.#assertLease(lease);
			let kept = this.#buildHolds.get(channelId);
			if (kept?.id !== id || kept.endedAt) return false;
			kept.draftedAt = new Date(at);
			return true;
		},
		end: async (lease, channelId, id, at, ended) => {
			this.#assertLease(lease);
			let kept = this.#buildHolds.get(channelId);
			if (kept?.id !== id || kept.endedAt) return false;
			Object.assign(kept, { endedAt: new Date(at), ...(ended === undefined ? {} : { ended }) });
			return true;
		},
		live: async () =>
			[...this.#buildHolds.values()]
				.filter(hold => {
					let channel = this.#channels.get(hold.channelId);
					return !hold.endedAt && !!channel && !channel.archivedAt && !channel.parentChannelId;
				})
				.sort((a, b) =>
					a.createdAt.getTime() - b.createdAt.getTime() || a.channelId.localeCompare(b.channelId)
				)
				.map(hold => structuredClone(hold)),
	};
	readonly #decisionAnswers = new MemoryDecisionAnswerStore(id => this.#channels.has(id));
	readonly decisionAnswers: DecisionAnswerStore = this.#decisionAnswers;
	readonly #decisionInbox = new MemoryDecisionInboxStore({
		channels: () => this.#channels.values(),
		channel: id => this.#channels.get(id),
		sidecar: id => this.#sidecars.get(id),
	});
	readonly decisionInbox: DecisionInboxStore = this.#decisionInbox;
	readonly #versions = new MemoryDocumentVersionStore({
		channelExists: id => this.#channels.has(id),
		user: id => this.#users.get(id),
	});
	readonly versions: DocumentVersionStore = this.#versions;
	readonly #aiCutoffs = new AiCutoffs();
	readonly #machines = new MemoryMachineStore(
		id => this.#users.has(id),
		held => this.#assertLease(held),
		() => this.#aiCutoffs.cut(),
		id => {
			let channel = this.#channels.get(id);
			return channel && !channel.archivedAt
				? `planner-${this.#plannerResets.get(id)?.getTime() ?? 0}`
				: undefined;
		},
		digest => this.#pool.scalerLive(digest),
		userId => this.#githubRefusals.refusalNow(userId),
		(credential, machine, document) =>
			this.#plannerCredentials.holds(
				credential.digest,
				machine.id,
				document,
				machine.tokenHash,
				!!machine.tokenIssuedAt,
			),
		machineId => this.#poolWorkOn(machineId),
		id => {
			let channel = this.#channels.get(id);
			return channel && {
				repositoryId: channel.repositoryId,
				chain: `planner-${this.#plannerResets.get(id)?.getTime() ?? 0}`,
			};
		},
	);
	readonly machines: MachineStore = this.#machines;
	/**
	 * The work the other stores record on a machine, as an operator's inventory names it
	 * (`PoolWorkRow`): its Planner credentials, AI launches, claimed investigations, link holds and the
	 * builds documents placed there, in any state.
	 */
	#poolWorkOn(machineId: string): PoolWorkRow[] {
		let rows: PoolWorkRow[] = [];
		for (let credential of this.#plannerCredentials.onMachine(machineId)) {
			rows.push({
				id: `credential:${credential.channelId}:${digestPrefix(credential.digest)}`,
				active: true,
			});
		}
		for (let placeholder of this.#aiPlaceholders.onMachine(machineId)) {
			rows.push({
				id: `launch:${placeholder.launchId}:${placeholder.provider}:${
					digestPrefix(placeholder.digest)
				}`,
				active: true,
			});
		}
		for (let item of this.experiments.claimedOn(machineId)) {
			rows.push({
				id: `investigation:${item.id}@${inventoryTime(item.attemptAt)}`,
				active: ["queued", "running", "publishing"].includes(item.state),
			});
		}
		for (let hold of this.#plannerHolds.onMachine(machineId)) {
			rows.push({
				id: `hold:${hold.channelId}:${hold.generation}:${hold.fencing}:${
					sessionsPrefix(hold.sessions)
				}`,
				active: true,
			});
		}
		for (let [channelId, sidecar] of this.#sidecars) {
			let builds = (sidecar as { builds?: unknown } | null)?.builds;
			if (!Array.isArray(builds)) continue;
			for (let build of builds as Array<{ id?: unknown; state?: unknown; machineId?: unknown }>) {
				if (build?.machineId !== machineId) continue;
				rows.push({
					id: `build:${channelId}:${String(build.id)}`,
					active: ["queued", "starting", "running"].includes(build.state as string),
				});
			}
		}
		return rows;
	}
	readonly #pool = new MemoryPoolStore(
		id => this.#users.has(id),
		id => this.#machines.has(id),
		held => this.#assertLease(held),
	);
	readonly pool: PoolStore = this.#pool;
	readonly #plannerHolds = new MemoryPlannerLinkHoldStore({
		channelExists: id => this.#channels.has(id),
		userExists: id => this.#users.has(id),
		sessionExists: id => this.#sessions.has(id),
		machineExists: id => this.#machines.has(id),
		machineRevoked: id => this.#machines.isRevoked(id),
		assertLease: held => this.#assertLease(held),
	});
	readonly plannerHolds: PlannerLinkHoldStore = this.#plannerHolds;
	readonly #plannerModelChoices = new MemoryPlannerModelChoiceStore({
		channelExists: id => this.#channels.has(id),
		userExists: id => this.#users.has(id),
		assertLease: held => this.#assertLease(held),
	});
	readonly plannerModelChoices: PlannerModelChoiceStore = this.#plannerModelChoices;
	readonly #plannerCatalogs = new MemoryPlannerCatalogStore({
		channelExists: id => this.#channels.has(id),
		userExists: id => this.#users.has(id),
		assertLease: held => this.#assertLease(held),
	});
	readonly plannerCatalogs: PlannerCatalogStore = this.#plannerCatalogs;
	readonly #chatThreads = new MemoryChatThreadStore({
		channelExists: id => this.#channels.has(id),
		assertLease: held => this.#assertLease(held),
	});
	readonly chatThreads: ChatThreadStore = this.#chatThreads;
	readonly #plannerCredentials = new MemoryPlannerCredentialStore({
		assertLease: held => this.#assertLease(held),
		machineExists: id => this.#machines.has(id),
		machineHolds: (id, tokenHash) => this.#machines.holds(id, tokenHash),
		signerStands: id => this.#machines.signerStands(id),
		channelExists: id => this.#channels.has(id),
		userExists: id => this.#users.has(id),
		document: id => {
			let channel = this.#channels.get(id);
			if (!channel) return undefined;
			let reset = this.#plannerResets.get(id);
			return {
				...(channel.archivedAt ? { archivedAt: new Date(channel.archivedAt) } : {}),
				...(reset ? { plannerResetAt: new Date(reset) } : {}),
			};
		},
		signedOutEverywhereAt: userId => this.#everywhere.get(userId),
		signOutGeneration: userId => ({
			generation: this.#everywhereGeneration.get(userId) ?? 0,
			pending: this.#everywherePending.has(userId),
		}),
		loginBrowsed: (id, userId, at) => {
			let login = this.#sessions.get(id);
			return !!login && login.userId === userId && login.expiresAt > (at ?? new Date())
				&& !login.signedOutAt;
		},
	});
	readonly plannerCredentials: PlannerCredentialStore = this.#plannerCredentials;
	readonly #machineDatabases = new MemoryMachineDatabaseStore({
		machineExists: id => this.#machines.has(id),
		machineRevoked: id => this.#machines.isRevoked(id),
		admit: (bytes, kept) => this.#forms.admit(bytes, kept),
	});
	readonly machineDatabases: MachineDatabaseStore = this.#machineDatabases;
	readonly #forms: MemoryCredentialFormStore = new MemoryCredentialFormStore(async () => {
		let found: SealedValue[] = [];
		for (let [id, value] of this.#sessions) {
			if (!value.credentials) continue;
			found.push({
				column: value.signedOutAt
					? "web_sessions.held_ciphertext"
					: "web_sessions.credential_ciphertext",
				key: id,
				bytes: value.credentials.ciphertext,
			});
		}
		for (let [id, owed] of this.#owed) {
			found.push({
				column: "revocations_owed.ciphertext",
				key: id,
				bytes: owed.credentials.ciphertext,
			});
		}
		for (let login of await this.repositoryLogins.list()) {
			found.push({
				column: "repository_logins.ciphertext",
				key: login.role,
				bytes: login.ciphertext,
			});
		}
		for (let record of this.#aiCredentials.all()) {
			let key = `${record.userId}\n${record.provider}`;
			if (record.ciphertext) {
				found.push({ column: "ai_credentials.ciphertext", key, bytes: record.ciphertext });
			}
			if (record.tokens) found.push({ column: "ai_credentials.tokens", key, bytes: record.tokens });
		}
		for (let login of this.#machineDatabases.all()) {
			found.push({
				column: "machine_databases.ciphertext",
				key: login.machineId,
				bytes: login.ciphertext,
			});
			if (login.candidate) {
				found.push({
					column: "machine_databases.candidate_ciphertext",
					key: login.machineId,
					bytes: login.candidate.ciphertext,
				});
			}
		}
		return found;
	}, {
		move: (value, bytes) => {
			let same = (stored: Uint8Array) => Buffer.from(stored).equals(value.bytes);
			if (value.column === "repository_logins.ciphertext") {
				return this.#repositoryLogins.move(value.key, value.bytes, bytes);
			}
			if (value.column === "revocations_owed.ciphertext") {
				let owed = this.#owed.get(value.key);
				if (!owed || !same(owed.credentials.ciphertext)) return false;
				owed.credentials = { ...owed.credentials, ciphertext: new Uint8Array(bytes) };
				return true;
			}
			let login = this.#sessions.get(value.key);
			let column = login?.signedOutAt
				? "web_sessions.held_ciphertext"
				: "web_sessions.credential_ciphertext";
			if (!login?.credentials || column !== value.column || !same(login.credentials.ciphertext)) {
				return false;
			}
			this.#sessions.set(value.key, {
				...login,
				credentials: { ...login.credentials, ciphertext: new Uint8Array(bytes) },
			});
			return true;
		},
		assertLease: lease => this.#assertLease(lease),
	});
	readonly credentialForms: CredentialFormStore = this.#forms;
	readonly #repositoryLogins = new MemoryRepositoryLoginStore({
		assertLease: held => this.#assertLease(held),
		machineExists: id => this.#machines.has(id),
		admit: (bytes, kept) => this.#forms.admit(bytes, kept),
	});
	readonly repositoryLogins: RepositoryLoginStore = this.#repositoryLogins;
	readonly #aiCredentials = new MemoryAiCredentialStore({
		userExists: id => this.#users.has(id),
		assertLease: held => this.#assertLease(held),
		cutoffs: this.#aiCutoffs,
		admit: (bytes, kept) => this.#forms.admit(bytes, kept),
		settled: attempt => this.#forms.settled(attempt),
	});
	readonly aiCredentials: AiCredentialStore = this.#aiCredentials;
	readonly #aiPlaceholders = new MemoryAiPlaceholderStore({
		userExists: id => this.#users.has(id),
		assertLease: held => this.#assertLease(held),
		machineExists: id => this.#machines.has(id),
		machineHolds: (id, tokenHash) => this.#machines.holds(id, tokenHash),
		channelExists: id => this.#channels.has(id),
		generation: id => {
			let found = this.#channels.get(id);
			return found && !found.archivedAt ? this.#archiveGenerations.get(id) ?? 0 : undefined;
		},
		cutoffs: this.#aiCutoffs,
	});
	readonly aiPlaceholders: AiPlaceholderStore = this.#aiPlaceholders;
	readonly copilotAnswers: CopilotAnswerStore = new MemoryCopilotAnswerStore({
		assertLease: held => this.#assertLease(held),
	});
	readonly allowedTeams: AllowedTeamStore = new MemoryAllowedTeamStore({
		assertLease: held => this.#assertLease(held),
	});
	readonly #githubRefusals = new MemoryGitHubRefusalStore({
		userExists: id => this.#users.has(id),
		assertLease: held => this.#assertLease(held),
		endGrants: (userId, at) => this.#oauth.endFor(userId, at),
		sealedRevisions: (userId, at) =>
			new Map(
				[...this.#sessions.values()]
					.filter(value => value.userId === userId && value.credentials && value.expiresAt > at)
					.toSorted((a, b) =>
						b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id)
					)
					.slice(0, REVOCATION_LOGINS)
					.map(value => [value.id, value.credentials!.revision]),
			),
	});
	readonly githubRefusals: GitHubRefusalStore = this.#githubRefusals;
	readonly #documentRefs = new MemoryDocumentRefStore({
		channelExists: id => this.#channels.has(id),
		assertLease: held => this.#assertLease(held),
	});
	readonly documentRefs: DocumentRefStore = this.#documentRefs;
	readonly aiUsage: AiUsageStore = new MemoryAiUsageStore({
		userExists: id => this.#users.has(id),
		assertLease: held => this.#assertLease(held),
	});
	readonly mcpSessions: McpSessionStore = new MemoryMcpSessionStore();
	readonly #oauth = new MemoryOAuthStore({
		userExists: id => this.#users.has(id),
		loginLive: (sessionId, userId, at) => {
			let login = this.#sessions.get(sessionId);
			return !!login && login.userId === userId && login.expiresAt > at && !login.signedOutAt;
		},
		logins: userId =>
			[...this.#sessions.values()].filter(login => login.userId === userId).map(login => login.id),
		loginKept: sessionId => this.#sessions.has(sessionId),
		withheld: userId => this.#githubRefusals.withheldNow(userId),
		pending: userId => this.#githubRefusals.pendingNow(userId),
	});
	readonly oauth: OAuthStore = this.#oauth;
	readonly #mcpInvocations = new MemoryMcpInvocationStore({
		channelExists: id => this.#channels.has(id),
		assertLease: held => this.#assertLease(held),
	});
	readonly mcpInvocations: McpInvocationStore = this.#mcpInvocations;
	readonly systemInstructions = new MemorySystemInstructionStore({
		live: id => {
			let channel = this.#channels.get(id);
			return !!channel && !channel.archivedAt;
		},
		assertLease: held => this.#assertLease(held),
	});
	readonly deferredTurns: DeferredTurnStore = new MemoryDeferredTurnStore({
		assertLease: held => this.#assertLease(held),
	});

	readonly users: UserStore = {
		put: input => {
			let previous = this.#users.get(input.id);
			let saved: UserRecord = {
				id: input.id,
				login: input.login,
				avatarUrl: input.avatarUrl,
				createdAt: previous?.createdAt ?? input.now,
				updatedAt: input.now,
			};
			this.#users.set(saved.id, saved);
			return Promise.resolve(user(saved));
		},
		get: id => Promise.resolve(this.#users.get(id)).then(value => value && user(value)),
		byLogins: logins => {
			let wanted = new Set(logins.map(login => login.toLowerCase()));
			let owners = new Map<string, UserRecord>();
			for (let value of this.#users.values()) {
				let key = value.login.toLowerCase();
				let held = owners.get(key);
				if (wanted.has(key) && (!held || held.updatedAt < value.updatedAt)) owners.set(key, value);
			}
			return Promise.resolve([...owners.values()].map(user));
		},
	};

	readonly sessions: SessionStore = {
		create: async (input, attempt) => {
			if (!this.#users.has(input.userId)) throw missing(`user ${input.userId} does not exist`);
			if (this.#sessions.has(input.id)) throw conflict(`session ${input.id} already exists`);
			this.#forms.admit(input.credentials?.ciphertext);
			this.#sessions.set(input.id, session(input));
			this.#forms.settled(attempt);
		},
		createAuthorized: async (input, authorizedAt, attempt) => {
			if (!this.#users.has(input.userId)) throw missing(`user ${input.userId} does not exist`);
			if (this.#sessions.has(input.id)) throw conflict(`session ${input.id} already exists`);
			// Checked and created in one step, as the transaction Postgres runs.
			let refused = this.#githubRefusals.lastRefusedNow(input.userId);
			if (refused && refused >= authorizedAt) return false;
			this.#forms.admit(input.credentials?.ciphertext);
			this.#sessions.set(input.id, session(input));
			this.#forms.settled(attempt);
			return true;
		},
		get: (id, now) => {
			let found = this.#sessions.get(id);
			return Promise.resolve(
				found && found.expiresAt > now ? this.#withRests(session(found)) : undefined,
			);
		},
		sealed: async now => {
			let found: StoredWebSession[] = [];
			for (let value of this.#sessions.values()) {
				if (!value.credentials || value.expiresAt <= now) continue;
				// GitHub refused this person since they last signed in: none of theirs comes back.
				if (await this.githubRefusals.refusedAt(value.userId)) continue;
				found.push(value);
			}
			return found.toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
				.map(value => this.#withRests(session(value)));
		},
		sealedOf: async (userId, now, limit) =>
			[...this.#sessions.values()]
				.filter(value => value.userId === userId && value.credentials && value.expiresAt > now)
				.toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
				.slice(0, limit)
				.map(session),
		signedIn: async (userId, now) =>
			[...this.#sessions.values()].some(value =>
				value.userId === userId && value.expiresAt > now && !value.signedOutAt
			),
		rotate: async (id, expectedRevision, credentials, lease, createdAt, attempt) => {
			if (lease) {
				try {
					this.#assertLease(lease);
				} catch (err) {
					throw unavailable("ending a login needs the writer lease", err);
				}
			}
			let current = this.#sessions.get(id);
			if (current?.credentials?.revision !== expectedRevision) return false;
			if (credentials.revision !== expectedRevision + 1) {
				throw conflict("invalid credential revision");
			}
			// What an attempt let go of is never stored after (`CredentialFormStore.unknown`).
			if (attempt && !this.#forms.unmarked(attempt)) return false;
			this.#forms.admit(credentials.ciphertext, [current.credentials.ciphertext]);
			let { presented: _, ...next } = current;
			this.#sessions.set(
				id,
				session({
					...next,
					credentials,
					...(createdAt ? { createdAt: new Date(createdAt) } : {}),
				}),
			);
			this.#presentedAt.delete(id);
			this.#forms.settled(attempt);
			return true;
		},
		reseal: async (id, expectedRevision, credentials) => {
			let current = this.#sessions.get(id);
			if (current?.credentials?.revision === expectedRevision && current.presented) {
				return "claimed";
			}
			return this.sessions.rotate(id, expectedRevision, credentials);
		},
		present: async (id, revision, claim, lease, now, intent) => {
			if (lease) {
				try {
					this.#assertLease(lease);
				} catch (err) {
					throw unavailable("a renewal needs the writer lease", err);
				}
			}
			let current = this.#sessions.get(id);
			if (current?.credentials?.revision !== revision || current.presented) return false;
			this.#forms.recorded(intent);
			this.#sessions.set(id, session({ ...current, presented: claim }));
			this.#presentedAt.set(id, new Date(now));
			return true;
		},
		unpresent: async (id, claim, attempt) => {
			this.#forms.settled(attempt);
			let current = this.#sessions.get(id);
			if (!current?.presented || !Buffer.from(current.presented).equals(claim)) return;
			let { presented: _, ...rest } = current;
			this.#sessions.set(id, session(rest));
			this.#presentedAt.delete(id);
		},
		delete: async (id, lease, now) => {
			this.#signOutLease(lease);
			// The apps it approved end with it, in the same step, unless it ended by its expiry.
			let login = this.#sessions.get(id);
			if (login && (!now || login.expiresAt > now)) this.#oauth.signedOut(id, now ?? new Date());
			return this.#deleteSessions([id]).length > 0;
		},
		deleteRefusedOf: async (userId, held, { lease, notAfter } = {}) => {
			if (lease) {
				try {
					this.#assertLease(lease);
				} catch (err) {
					throw unavailable("ending refused logins needs the writer lease", err);
				}
			}
			// Read and deleted in one step, as the transaction Postgres runs.
			let refusedAt = this.#githubRefusals.refusedAtNow(userId);
			let covers = (createdAt: Date) =>
				!!refusedAt && createdAt <= refusedAt && (!notAfter || createdAt <= notAfter);
			let deleted = [...this.#sessions.values()]
				.filter(stored => stored.userId === userId && covers(stored.createdAt))
				.map(stored => stored.id);
			this.#deleteSessions(deleted);
			let absent = held.filter(id => !deleted.includes(id) && !this.#sessions.has(id));
			return { deleted, absent };
		},
		deleteExpired: now => {
			let expired = [...this.#sessions].filter(([, value]) => value.expiresAt <= now)
				.map(([id]) => id);
			return Promise.resolve(this.#deleteSessions(expired, now).length);
		},
		rest: async (id, work, turn, now, lease) => {
			this.#signOutLease(lease);
			let login = this.#sessions.get(id);
			if (!login || login.expiresAt <= now || login.signedOutAt) return { ended: [] };
			// The agent session's earlier turns are over: their rests go, with any held login they leave.
			let emptied: string[] = [];
			for (let [other, rests] of this.#rests) {
				for (let [key, rest] of rests) {
					if (rest.turn.session === turn.session && rest.turn.turn !== turn.turn) rests.delete(key);
				}
				if (rests.size > 0) continue;
				this.#rests.delete(other);
				if (this.#sessions.get(other)?.signedOutAt) emptied.push(other);
			}
			let ended = this.#deleteSessions(emptied, now);
			let restId = crypto.randomUUID();
			let rests = this.#rests.get(id) ?? new Map<string, LoginRest>();
			this.#rests.set(id, rests.set(restKey(work, turn), { work, restId, turn: { ...turn } }));
			return { restId, ended };
		},
		unrest: async (id, restId, lease) => {
			this.#signOutLease(lease);
			let rests = this.#rests.get(id);
			let found = [...rests ?? []].find(([, rest]) => rest.restId === restId);
			if (!rests || !found) return false;
			rests.delete(found[0]);
			if (rests.size > 0) return false;
			this.#rests.delete(id);
			if (!this.#sessions.get(id)?.signedOutAt) return false;
			return this.#deleteSessions([id]).length > 0;
		},
		signOut: async (id, now, lease) => {
			this.#signOutLease(lease);
			let login = this.#sessions.get(id);
			if (!login) return { outcome: "missing" };
			// The apps it approved are disconnected in the same write, whichever way it goes.
			this.#oauth.signedOut(id, now);
			let rests = this.#restsOf(id);
			if (rests.length === 0) {
				this.#deleteSessions([id], now);
				return { outcome: "deleted" };
			}
			// Signed out of already: it stays as that sign-out kept it.
			let signedOutAt = login.signedOutAt ?? now;
			this.#sessions.set(id, session({ ...login, signedOutAt }));
			return { outcome: "held", rests, signedOutAt: new Date(signedOutAt) };
		},
		deleteForUser: async (userId, now, lease, operation = crypto.randomUUID()) => {
			this.#signOutLease(lease);
			let at = this.#everywhere.get(userId);
			let pending = this.#everywherePending.get(userId);
			this.#everywhereGeneration.set(userId, (this.#everywhereGeneration.get(userId) ?? 0) + 1);
			this.#everywherePending.set(userId, {
				operation,
				...(pending ? pending.finished && { finished: pending.finished } : at && { finished: at }),
			});
			this.#everywhere.set(userId, SIGN_OUT_PENDING);
			this.#oauth.endFor(userId, now);
			let ids = [...this.#sessions].filter(([, value]) => value.userId === userId)
				.map(([id]) => id);
			return this.#deleteSessions(ids, now);
		},
		finishSignOutEverywhere: async (userId, operation, at, lease) => {
			this.#signOutLease(lease);
			let pending = this.#everywherePending.get(userId);
			if (pending?.operation !== operation) return false;
			this.#everywherePending.delete(userId);
			this.#everywhereGeneration.set(userId, (this.#everywhereGeneration.get(userId) ?? 0) + 1);
			this.#everywhere.set(
				userId,
				new Date(Math.max(at.getTime(), pending.finished?.getTime() ?? 0)),
			);
			return true;
		},
		pendingSignOutsEverywhere: async () =>
			[...this.#everywherePending].map(([userId, { operation }]) => ({ userId, operation }))
				.toSorted((a, b) => a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0),
		signedOutEverywhereAt: async userId => {
			if (this.#everywherePending.has(userId)) return "pending";
			let at = this.#everywhere.get(userId);
			return at && new Date(at);
		},
		signOutStanding: async userId => {
			let generation = this.#everywhereGeneration.get(userId) ?? 0;
			if (this.#everywherePending.has(userId)) return { at: "pending", generation };
			let at = this.#everywhere.get(userId);
			return at ? { at: new Date(at), generation } : { generation };
		},
		reset: async (now, held, ttlMs) => {
			this.#assertLease(held);
			// A document whose Planner hold names a login this reset keeps stays owned by it.
			let kept = (sessionId: string) => {
				let value = this.#sessions.get(sessionId);
				return value?.credentials !== undefined && value.expiresAt > now
					&& (!value.signedOutAt || this.#restsOf(sessionId).length > 0);
			};
			this.#expireOwners(
				new Set(this.#sessions.keys()),
				now,
				(channelId, sessionId) => this.#plannerHolds.holds(channelId, sessionId) && kept(sessionId),
			);
			let removed = [...this.#sessions.keys()].filter(id => !kept(id));
			for (let id of removed) {
				this.#owe(id);
				this.#sessions.delete(id);
				this.#rests.delete(id);
			}
			this.#plannerHolds.deleteSessions(removed);
			let renewed = await this.#renew(held, ttlMs);
			if (!renewed) throw conflict(`storage lease ${held.name} is no longer held`);
			return { deleted: removed.length, lease: renewed };
		},
	};

	/** The work resting on each login, by its id, then by the work and its agent session. */
	#rests = new Map<string, Map<string, LoginRest>>();
	/** When each person was last signed out everywhere. */
	#everywhere = new Map<string, Date>();
	/**
	 * Each sign-out everywhere still pending (`#everywhere` holds `SIGN_OUT_PENDING` for it): the
	 * operation that may finish it, and the time the person's last finished one was given.
	 */
	#everywherePending = new Map<string, { operation: string; finished?: Date }>();
	/** Each person's sign-out generation (`signOutStanding`): grows as each is written and finished. */
	#everywhereGeneration = new Map<string, number>();

	#restsOf(id: string): LoginRest[] {
		return [...this.#rests.get(id)?.values() ?? []]
			.toSorted((a, b) => restKey(a.work, a.turn).localeCompare(restKey(b.work, b.turn)))
			.map(rest => ({ ...rest, turn: { ...rest.turn } }));
	}

	#withRests(value: StoredWebSession): StoredWebSession {
		let rests = this.#restsOf(value.id);
		return rests.length ? { ...value, rests } : value;
	}

	/** What a sign-out, or a rest of work on a login, needs: the writer lease, where one is given. */
	#signOutLease(lease: Lease | undefined): void {
		if (!lease) return;
		try {
			this.#assertLease(lease);
		} catch (err) {
			throw unavailable("a sign-out needs the writer lease", err);
		}
	}

	/** Owes the revocation of login `id`'s grant, if it holds credentials, as it is deleted. */
	#owe(id: string): void {
		let value = this.#sessions.get(id);
		let presentedAt = this.#presentedAt.get(id);
		this.#presentedAt.delete(id);
		if (!value?.credentials || this.#owed.has(id)) return;
		this.#owed.set(id, {
			session: { id, userId: value.userId, createdAt: value.createdAt, expiresAt: value.expiresAt },
			credentials: value.credentials,
			...(value.presented ? { presented: value.presented } : {}),
			...(presentedAt ? { presentedAt } : {}),
			endedAt: new Date(),
			attempts: 0,
			nextAt: new Date(0),
		});
	}

	/** When each login's claim (`SessionStore.present`) was recorded, by the `now` it was given. */
	#presentedAt = new Map<string, Date>();

	/** Revocations owed for ended logins, by login. */
	#owed = new Map<string, OwedRevocation & { nextAt: Date; presentedAt?: Date }>();

	/** `owed` as storage gives it out. */
	#owedCopy(
		{ nextAt: _, presentedAt: __, ...owed }: OwedRevocation & { nextAt: Date; presentedAt?: Date },
	): OwedRevocation {
		return {
			...owed,
			session: { ...owed.session },
			credentials: {
				...owed.credentials,
				secretHash: bytes(owed.credentials.secretHash),
				ciphertext: bytes(owed.credentials.ciphertext),
			},
			...(owed.presented ? { presented: bytes(owed.presented) } : {}),
		};
	}

	readonly revocationsOwed: RevocationOwedStore = {
		due: async (now, limit) =>
			[...this.#owed.values()]
				.filter(owed => owed.nextAt <= now)
				.toSorted((a, b) => a.endedAt.getTime() - b.endedAt.getTime())
				.slice(0, limit)
				.map(owed => this.#owedCopy(owed)),
		get: async sessionId => {
			let owed = this.#owed.get(sessionId);
			return owed && this.#owedCopy(owed);
		},
		present: async (sessionId, revision, claim, lease, now, intent) => {
			this.#assertLease(lease);
			let owed = this.#owed.get(sessionId);
			if (!owed || owed.credentials.revision !== revision || owed.presented) return false;
			this.#forms.recorded(intent);
			owed.presented = bytes(claim);
			owed.presentedAt = new Date(now);
			return true;
		},
		unpresent: async (sessionId, claim, attempt) => {
			this.#forms.settled(attempt);
			let owed = this.#owed.get(sessionId);
			if (owed?.presented && Buffer.from(owed.presented).equals(claim)) {
				delete owed.presented;
				delete owed.presentedAt;
			}
		},
		restage: async (sessionId, claim, credentials, attempt) => {
			let owed = this.#owed.get(sessionId);
			if (!owed?.presented || !Buffer.from(owed.presented).equals(claim)) return false;
			// As `rotate`: nothing its attempt let go of is kept after.
			if (attempt && !this.#forms.unmarked(attempt)) return false;
			this.#forms.admit(credentials.ciphertext, [owed.credentials.ciphertext]);
			this.#forms.settled(attempt);
			delete owed.presented;
			delete owed.presentedAt;
			owed.credentials = {
				...credentials,
				secretHash: bytes(credentials.secretHash),
				ciphertext: bytes(credentials.ciphertext),
			};
			return true;
		},
		reclaim: async (sessionId, revision, from, to, olderThanMs, lease, now, intent) => {
			this.#assertLease(lease);
			let owed = this.#owed.get(sessionId);
			if (
				owed?.credentials.revision !== revision || !owed.presented
				|| !Buffer.from(owed.presented).equals(from)
				|| (owed.presentedAt && owed.presentedAt.getTime() > now.getTime() - olderThanMs)
			) {
				return false;
			}
			this.#forms.recorded(intent);
			owed.presented = bytes(to);
			owed.presentedAt = new Date(now);
			return true;
		},
		failed: async (sessionId, nextAt, lease) => {
			this.#assertLease(lease);
			let owed = this.#owed.get(sessionId);
			if (!owed) return;
			owed.attempts++;
			owed.nextAt = new Date(nextAt);
		},
		done: async (sessionId, covered, lease, attempt) => {
			this.#assertLease(lease);
			this.#forms.settled(attempt);
			let owed = this.#owed.get(sessionId);
			let claimed = owed?.presented && Buffer.from(owed.presented);
			if (
				!owed || owed.credentials.revision !== covered.revision
				|| (claimed ? !covered.claim || !claimed.equals(covered.claim) : !!covered.claim)
			) {
				return false;
			}
			return this.#owed.delete(sessionId);
		},
		count: async () => {
			let all = [...this.#owed.values()];
			let oldest = all.reduce<Date | undefined>(
				(found, owed) => !found || owed.endedAt < found ? owed.endedAt : found,
				undefined,
			);
			return { count: all.length, ...(oldest ? { oldest } : {}) };
		},
	};

	/** Deletes these logins, their rests and the Planner ownership they held; returns those deleted. */
	#deleteSessions(ids: readonly string[], now = new Date()): string[] {
		for (let id of ids) this.#owe(id);
		let deleted = ids.filter(id => this.#sessions.delete(id));
		for (let id of ids) this.#rests.delete(id);
		if (deleted.length) {
			this.#expireOwners(new Set(deleted), now);
			this.#plannerHolds.deleteSessions(deleted);
		}
		return deleted;
	}

	readonly navigation: NavigationStore = {
		snapshot: userId => {
			this.#requireUser(userId);
			let found = this.#navigation.get(userId);
			let selected = found?.lastDocumentId
				? this.#channels.get(found.lastDocumentId)
				: undefined;
			if (selected?.archivedAt) selected = undefined;
			return Promise.resolve({
				projects: (this.#projects.get(userId) ?? []).map(project),
				navigation: found ? navigation(found) : undefined,
				lastDocumentRepositoryId: selected?.repositoryId,
			});
		},
		projects: userId => {
			this.#requireUser(userId);
			return Promise.resolve((this.#projects.get(userId) ?? []).map(project));
		},
		firstDocument: (userId, repositoryIds) => {
			this.#requireUser(userId);
			let available = new Set(repositoryIds);
			let projects = [...(this.#projects.get(userId) ?? [])]
				.filter(value => available.has(value.repositoryId))
				.sort((left, right) => left.position - right.position);
			for (let stored of projects) {
				let first = [...this.#channels.values()]
					.filter(value => value.repositoryId === stored.repositoryId && !value.archivedAt)
					.sort((left, right) =>
						right.updatedAt.getTime() - left.updatedAt.getTime()
						|| left.id.localeCompare(right.id)
					)[0];
				if (first) return Promise.resolve(first.id);
			}
			return Promise.resolve(undefined);
		},
		addProject: input => this.#addProject(input),
		removeProject: (userId, repositoryId, now) =>
			Promise.resolve(this.#removeProject(userId, repositoryId, now)),
		get: userId => {
			this.#requireUser(userId);
			let found = this.#navigation.get(userId);
			return Promise.resolve(found && navigation(found));
		},
		setLastDocument: (userId, documentId, now) => this.#setLastDocument(userId, documentId, now),
		setLastDocumentIfCurrent: async (userId, expectedRevision, documentId, now) => {
			this.#requireUser(userId);
			let current = this.#navigation.get(userId);
			if (current?.revision !== expectedRevision) {
				if (!current) throw conflict(`navigation for user ${userId} changed`);
				return { navigation: navigation(current), updated: false };
			}
			return {
				navigation: await this.#setLastDocument(userId, documentId, now),
				updated: true,
			};
		},
		recordVisit: input => this.#recordVisit(input),
	};

	readonly channels: ChannelStore = {
		create: async input => this.#createChannel(input),
		get: id => Promise.resolve(this.#channels.get(id)).then(value => value && channel(value)),
		getMany: ids => {
			let found = new Map<string, ChannelRecord>();
			for (let id of new Set(ids)) {
				let value = this.#channels.get(id);
				if (value) found.set(id, channel(value));
			}
			return Promise.resolve(found);
		},
		children: (parentId, limit) =>
			this.#channelsWhere(value => value.parentChannelId === parentId, limit),
		createdFrom: (sourceId, limit) =>
			this.#channelsWhere(value => value.createdFrom === sourceId, limit),
		resolve: (repositoryId, slug) => {
			let id = this.#channelSlugs.get(repositoryId)?.get(slug);
			let found = id ? this.#channels.get(id) : undefined;
			return Promise.resolve(found && channel(found));
		},
		earlierSlugs: id => {
			let found = this.#channels.get(id);
			let aliases = found ? this.#channelSlugs.get(found.repositoryId) : undefined;
			return Promise.resolve(
				[...aliases ?? []].flatMap(([slug, owner]) =>
					owner === id && slug !== found!.slug ? [slug] : []
				).toReversed(),
			);
		},
		rename: input => this.#renameChannel(input),
		setFullWidth: input => this.#setChannelWidth(input),
		setNeeds: input => this.#setChannelNeeds(input),
		fixOs: async input => this.#fixChannelOs(input),
		markPlannerReset: (id, now) => this.#markPlannerReset(id, now),
		plannerReset: async id => {
			let at = this.#plannerResets.get(id);
			return at && new Date(at);
		},
		archive: async input => {
			this.#assertLease(input.lease);
			let outcome = this.#setChannelArchived(input, true);
			this.systemInstructions.forget(input.id);
			return outcome;
		},
		restore: input => this.#setChannelArchived(input, false),
		delete: input => this.#deleteChannel(input),
		publishDescription: input => this.#publishChannelDescription(input),
		list: (repositoryId, limit, after, query, includeArchived) =>
			this.#listChannels(repositoryId, limit, after, query, includeArchived),
		scan: (repositoryId, limit, after, includeArchived) =>
			this.#scanChannels(repositoryId, limit, after, includeArchived),
		unansweredDecisions: repositoryId => Promise.resolve(this.#unansweredDecisions(repositoryId)),
		building: () => {
			let found: Array<{ id: string; machineId?: string }> = [];
			for (let channel of this.#channels.values()) {
				if (channel.parentChannelId) continue;
				let builds = (this.#sidecars.get(channel.id) as { builds?: unknown } | null)?.builds;
				let latest = Array.isArray(builds)
					? builds.at(-1) as { state?: unknown; machineId?: unknown } | undefined
					: undefined;
				if (!["queued", "starting", "running"].includes(latest?.state as string)) continue;
				found.push({
					id: channel.id,
					...(typeof latest?.machineId === "string" ? { machineId: latest.machineId } : {}),
				});
			}
			return Promise.resolve(found.toSorted((a, b) => a.id.localeCompare(b.id)));
		},
		recentActive: (limit, since) => {
			let count = Math.max(1, Math.min(Math.floor(limit), 500));
			return Promise.resolve(
				[...this.#channels.values()]
					.filter(value => !value.archivedAt && value.updatedAt.getTime() >= since.getTime())
					.toSorted((a, b) =>
						b.updatedAt.getTime() - a.updatedAt.getTime() || a.id.localeCompare(b.id)
					)
					.slice(0, count)
					.map(value => value.id),
			);
		},
		unansweredDecisionCounts: (repositoryId, channelIds) =>
			Promise.resolve(this.#unansweredDecisionCounts(repositoryId, channelIds)),
		claimAgentOwner: (channelId, sessionId, now) =>
			this.#claimAgentOwner(channelId, sessionId, now),
		clearAgentOwner: (channelId, expectedSessionId, expectedGeneration, now) =>
			this.#clearAgentOwner(channelId, expectedSessionId, expectedGeneration, now),
		updateAgentContext: context => this.#updateAgentContext(context),
		readAgent: (channelId, now) => this.#readAgent(channelId, now),
	};

	readonly collaboration: CollaborationStore = {
		load: (channelId, now, lean) => this.#load(channelId, now, lean),
		transcript: (channelId, revision) => this.#transcript(channelId, revision),
		transcriptEntries: (channelId, revision) => this.#transcriptEntries(channelId, revision),
		catchUp: (channelId, cursor, now, includeChatQueue) =>
			this.#catchUp(channelId, cursor, now, includeChatQueue),
		commit: input => this.#commit(input),
		replace: input => this.#replace(input),
		checkpoint: input => this.#checkpoint(input),
		dropChildConversations: lease => this.#dropChildConversations(lease),
	};

	readonly #jobs = new MemoryBackgroundJobStore({
		channelExists: channelId => this.#channels.has(channelId),
		channelActive: channelId => !this.#channels.get(channelId)?.archivedAt,
		assertLease: held => this.#assertLease(held),
	});
	readonly jobs: BackgroundJobStore = this.#jobs;
	readonly #research = new MemoryResearchWorkspaceStore({
		channelExists: channelId => this.#channels.has(channelId),
		channelActive: channelId => !this.#channels.get(channelId)?.archivedAt,
		channel: channelId => {
			let found = this.#channels.get(channelId);
			return found ? channel(found) : undefined;
		},
		channels: repositoryId =>
			[...this.#channels.values()]
				.filter(value => value.repositoryId === repositoryId)
				.map(channel),
		userExists: userId => this.#users.has(userId),
		job: (channelId, jobId) => this.jobs.get(channelId, jobId),
		publication: execute =>
			execute({
				channel: channelId => {
					let found = this.#channels.get(channelId);
					return found ? channel(found) : undefined;
				},
				job: (channelId, jobId) => this.#jobs.detail(channelId, jobId),
				createAvailableChannel: input =>
					this.#createChannel({
						...input,
						title: input.title,
					}),
			}),
		assertLease: held => this.#assertLease(held),
	});
	readonly research: ResearchWorkspaceStore = this.#research;

	readonly leases: LeaseStore = {
		peek: name => this.#peek(name),
		acquire: (name, owner, ttlMs) => this.#acquire(name, owner, ttlMs),
		renew: (held, ttlMs) => this.#renew(held, ttlMs),
		release: held => this.#release(held),
		watch: (name, onRelease, signal) => this.#watchLease(name, onRelease, signal),
	};

	async migrate(): Promise<void> {}

	async health(): Promise<void> {}

	async close(): Promise<void> {}

	#expireOwners(
		expired: Set<string>,
		now: Date,
		keeps?: (channelId: string, sessionId: string) => boolean,
	): void {
		if (expired.size === 0) return;
		for (let [id, state] of this.#agents) {
			if (
				state.ownerSessionId && expired.has(state.ownerSessionId)
				&& !keeps?.(id, state.ownerSessionId)
			) {
				this.#agents.set(id, {
					...state,
					ownerSessionId: undefined,
					status: "unavailable",
					updatedAt: now,
				});
			}
		}
	}

	#requireUser(userId: string): void {
		if (!this.#users.has(userId)) throw missing(`user ${userId} does not exist`);
	}

	#addProject(input: AddUserProject): Promise<AddUserProjectResult> {
		this.#requireUser(input.userId);
		let projects = this.#projects.get(input.userId) ?? [];
		let existing = projects.find(project => project.repositoryId === input.repositoryId);
		if (existing) return Promise.resolve({ project: project(existing), added: false });
		let saved: UserProject = {
			userId: input.userId,
			repositoryId: input.repositoryId,
			repositoryOwner: input.repositoryOwner,
			repositoryName: input.repositoryName,
			position: Math.max(-1, ...projects.map(project => project.position)) + 1,
			addedAt: input.now,
		};
		this.#projects.set(input.userId, [...projects, saved]);
		return Promise.resolve({ project: project(saved), added: true });
	}

	#removeProject(userId: string, repositoryId: string, now: Date): boolean {
		this.#requireUser(userId);
		let projects = this.#projects.get(userId) ?? [];
		let kept = projects.filter(value => value.repositoryId !== repositoryId);
		if (kept.length === projects.length) return false;
		this.#projects.set(userId, kept);
		let saved = this.#navigation.get(userId);
		let last = saved?.lastDocumentId ? this.#channels.get(saved.lastDocumentId) : undefined;
		if (saved && last?.repositoryId === repositoryId) {
			this.#navigation.set(userId, {
				...saved,
				lastDocumentId: undefined,
				revision: saved.revision + 1,
				updatedAt: now,
			});
		}
		return true;
	}

	async #setLastDocument(
		userId: string,
		documentId: string | undefined,
		now: Date,
	): Promise<UserNavigation> {
		this.#requireUser(userId);
		if (documentId) {
			let document = this.#channels.get(documentId);
			if (!document) throw missing(`channel ${documentId} does not exist`);
			if (document.archivedAt) throw conflict(`channel ${documentId} is archived`);
		}
		let saved: UserNavigation = {
			userId,
			lastDocumentId: documentId,
			revision: (this.#navigation.get(userId)?.revision ?? -1) + 1,
			updatedAt: now,
		};
		this.#navigation.set(userId, saved);
		return navigation(saved);
	}

	async #recordVisit(input: RecordNavigationVisit): Promise<UserNavigation> {
		this.#requireUser(input.userId);
		let document = this.#channels.get(input.documentId);
		if (!document || document.repositoryId !== input.repositoryId) {
			throw missing(
				`channel ${input.documentId} does not exist in repository ${input.repositoryId}`,
			);
		}
		if (document.archivedAt) throw conflict(`channel ${input.documentId} is archived`);
		await this.#addProject(input);
		return this.#setLastDocument(input.userId, input.documentId, input.now);
	}

	/** Unarchived channels that match, oldest first, at most `limit`. */
	#channelsWhere(
		matches: (value: ChannelRecord) => boolean,
		limit: number,
	): Promise<ChannelRecord[]> {
		return Promise.resolve(
			[...this.#channels.values()]
				.filter(value => matches(value) && !value.archivedAt)
				.sort((left, right) =>
					left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id)
				)
				.slice(0, limit)
				.map(value => channel(value)),
		);
	}

	#createChannel(input: CreateChannel): ChannelRecord {
		if (input.modelChoice) {
			try {
				this.#assertLease(input.modelChoice.lease);
			} catch (err) {
				throw unavailable("a document's model choice needs the writer lease", err);
			}
		}
		if (!this.#users.has(input.createdBy)) throw missing(`user ${input.createdBy} does not exist`);
		let chosen = input.modelChoice?.choice;
		if (chosen && !this.#users.has(chosen.userId)) {
			throw missing(`user ${chosen.userId} does not exist`);
		}
		if (this.#channels.has(input.id)) throw conflict(`channel ${input.id} already exists`);
		if (input.parentChannelId !== undefined) {
			if (input.parentChannelId.length === 0) throw missing("parent channel id is required");
			let parent = this.#channels.get(input.parentChannelId);
			if (!parent) throw missing(`channel ${input.parentChannelId} does not exist`);
			if (parent.repositoryId !== input.repositoryId) {
				throw conflict(`channel ${input.id} must share its parent's repository`);
			}
			if (parent.parentChannelId) {
				throw conflict(`channel ${input.parentChannelId} cannot parent another child`);
			}
		}
		if (input.createdFrom !== undefined) {
			let source = this.#channels.get(input.createdFrom);
			if (!source) throw missing(`channel ${input.createdFrom} does not exist`);
			if (source.repositoryId !== input.repositoryId || source.parentChannelId) {
				throw conflict(`channel ${input.id} must be created from a document of its repository`);
			}
		}
		let { initial, now, modelChoice: _modelChoice, needs, ...record } = input;
		let slug = this.#reserveSlug(input.repositoryId, input.id, input.title);
		let saved = withNeeds({
			...record,
			slug,
			revision: 0,
			createdAt: now,
			updatedAt: now,
			unansweredDecisions: sidecarUnansweredDecisions(initial?.sidecar),
		}, needs ?? []);
		this.#channels.set(saved.id, saved);
		this.#sequences.set(saved.id, 1);
		this.#sidecars.set(saved.id, initial ? json(initial.sidecar) : null);
		if (initial) {
			this.#snapshots.set(saved.id, {
				channelId: saved.id,
				...initial,
				revision: 0,
				throughSequence: 0,
				document: bytes(initial.document),
				sidecar: json(initial.sidecar),
				createdAt: now,
			});
		}
		if (chosen) this.#plannerModelChoices.create({ ...chosen, channelId: saved.id });
		return channel(saved);
	}

	async #renameChannel(input: RenameChannel): Promise<RenameResult> {
		let found = this.#channels.get(input.id);
		if (!found) throw missing(`channel ${input.id} does not exist`);
		if (found.archivedAt) throw conflict(`channel ${input.id} is archived`);
		if (found.title === input.title) return { channel: channel(found), changed: false };
		let updatedAt = input.now > found.updatedAt
			? input.now
			: new Date(found.updatedAt.getTime() + 1);
		let slug = this.#reserveSlug(found.repositoryId, found.id, input.title);
		let saved = { ...found, title: input.title, slug, updatedAt };
		this.#channels.set(saved.id, saved);
		return { channel: channel(saved), changed: true };
	}

	async #setChannelWidth(input: ChannelWidthInput): Promise<RenameResult> {
		let found = this.#channels.get(input.id);
		if (!found) throw missing(`channel ${input.id} does not exist`);
		if (found.archivedAt) throw conflict(`channel ${input.id} is archived`);
		if (!!found.fullWidth === input.fullWidth) return { channel: channel(found), changed: false };
		let updatedAt = input.now > found.updatedAt
			? new Date(input.now)
			: new Date(found.updatedAt.getTime() + 1);
		let { fullWidth: _, ...rest } = found;
		let saved: ChannelRecord = input.fullWidth
			? { ...rest, fullWidth: true, updatedAt }
			: { ...rest, updatedAt };
		this.#channels.set(saved.id, saved);
		return { channel: channel(saved), changed: true };
	}

	async #setChannelNeeds(input: ChannelNeedsInput): Promise<ChannelNeedsResult> {
		let found = this.#channels.get(input.id);
		if (!found) throw missing(`channel ${input.id} does not exist`);
		if (found.archivedAt) throw conflict(`channel ${input.id} is archived`);
		if ((found.needs ?? []).join(",") === input.needs.join(",")) {
			return { channel: channel(found), changed: false };
		}
		if (found.osFixed && changesOs(found, input.needs)) {
			return { channel: channel(found), changed: false, refused: "os-fixed" };
		}
		let saved = withNeeds(found, input.needs);
		this.#channels.set(saved.id, saved);
		return { channel: channel(saved), changed: true };
	}

	async #fixChannelOs(input: FixChannelOsInput): Promise<RenameResult> {
		let found = this.#channels.get(input.id);
		if (!found) throw missing(`channel ${input.id} does not exist`);
		if (found.osFixed) return { channel: channel(found), changed: false };
		let saved: ChannelRecord = {
			...withNeeds(found, fixedOsNeeds(found.needs, input.fallback)),
			osFixed: true,
		};
		this.#channels.set(saved.id, saved);
		return { channel: channel(saved), changed: true };
	}

	async #markPlannerReset(id: string, now: Date): Promise<void> {
		if (!this.#channels.has(id)) throw missing(`channel ${id} does not exist`);
		let last = this.#plannerResets.get(id);
		this.#plannerResets.set(id, last && now <= last ? new Date(last.getTime() + 1) : new Date(now));
	}

	async #setChannelArchived(
		input: ChannelArchiveInput,
		archived: boolean,
	): Promise<ChannelArchiveResult> {
		let found = this.#channels.get(input.id);
		if (!found) throw missing(`channel ${input.id} does not exist`);
		if ((found.archivedAt !== undefined) === archived) {
			let epoch = this.#snapshots.get(input.id)?.epoch
				?? this.#updates.get(input.id)?.at(-1)?.epoch;
			return { channel: channel(found), changed: false, ...(epoch ? { epoch } : {}) };
		}
		let updatedAt = input.now > found.updatedAt
			? new Date(input.now)
			: new Date(found.updatedAt.getTime() + 1);
		let saved: ChannelRecord;
		if (archived) {
			saved = { ...found, updatedAt, archivedAt: new Date(updatedAt) };
			this.#archiveGenerations.set(input.id, (this.#archiveGenerations.get(input.id) ?? 0) + 1);
			this.#aiPlaceholders.deleteChannel(input.id);
		} else {
			let { archivedAt: _, ...active } = found;
			saved = { ...active, updatedAt };
		}
		this.#channels.set(saved.id, saved);
		let epoch = ulid();
		let existingSnapshot = this.#snapshots.get(input.id);
		if (existingSnapshot) {
			this.#snapshots.set(input.id, { ...existingSnapshot, epoch });
		}
		let existingUpdates = this.#updates.get(input.id);
		if (existingUpdates?.length) {
			this.#updates.set(
				input.id,
				existingUpdates.map(item => ({ ...item, epoch })),
			);
		}
		return { channel: channel(saved), changed: true, epoch };
	}

	async #deleteChannel(input: ChannelDelete): Promise<ChannelRecord[]> {
		this.#assertLease(input.lease);
		let found = this.#channels.get(input.id);
		if (!found) return [];
		if (found.parentChannelId) {
			throw conflict(`channel ${input.id} is a child, deleted only with its parent`);
		}
		let children = [...this.#channels.values()]
			.filter(item => item.parentChannelId === input.id)
			.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
		let deleted = [found, ...children];
		let ids = new Set(deleted.map(item => item.id));
		// As one transaction: every row goes before anything is awaited.
		this.experiments.deleteChannels(ids);
		for (let item of deleted) {
			let id = item.id;
			this.#channels.delete(id);
			this.#plannerResets.delete(id);
			this.#machines.forgetSnapshotState(id);
			this.#jobs.deleteChannel(id);
			this.#images.deleteChannel(id);
			this.#chatAttachments.deleteChannel(id);
			for (let [key, row] of this.#chatQueue) if (row.channelId === id) this.#chatQueue.delete(key);
			this.#buildHolds.delete(id);
			this.#decisionAnswers.deleteChannel(id);
			this.#decisionInbox.deleteChannel(id);
			this.#versions.deleteChannel(id);
			this.#plannerHolds.deleteChannel(id);
			this.#plannerModelChoices.deleteChannel(id);
			this.#plannerCatalogs.deleteChannel(id);
			this.#chatThreads.deleteChannel(id);
			this.#plannerCredentials.deleteChannel(id);
			this.#aiPlaceholders.deleteChannel(id);
			this.#mcpInvocations.deleteChannel(id);
			this.#documentRefs.deleteChannel(id);
			this.systemInstructions.forget(id);
			this.#archiveGenerations.delete(id);
			this.#snapshots.delete(id);
			this.#sequences.delete(id);
			this.#updates.delete(id);
			this.#events.delete(id);
			this.#sidecars.delete(id);
			this.#operations.delete(id);
			this.#agents.delete(id);
			let aliases = this.#channelSlugs.get(item.repositoryId);
			if (aliases) {
				for (let [slug, owner] of aliases) {
					if (owner === id) aliases.delete(slug);
				}
				if (aliases.size === 0) this.#channelSlugs.delete(item.repositoryId);
			}
			for (let [userId, saved] of this.#navigation) {
				if (saved.lastDocumentId === id) {
					this.#navigation.set(userId, { ...saved, lastDocumentId: undefined });
				}
			}
			for (let created of this.#channels.values()) {
				if (created.createdFrom !== id) continue;
				let { createdFrom: _, ...unlinked } = created;
				this.#channels.set(created.id, unlinked);
			}
		}
		// Research staging is queued behind writes already under way, which find the document gone.
		for (let item of deleted) await this.#research.deleteChannel(item.id);
		return deleted.map(item => channel(item));
	}

	#publishChannelDescription(
		input: PublishChannelDescription,
	): Promise<PublishChannelDescriptionResult> {
		this.#assertLease(input.lease);
		let found = this.#channels.get(input.channelId);
		if (!found) throw missing(`channel ${input.channelId} does not exist`);
		let previous = found.description;
		if (
			previous?.jobId === input.jobId || previous && previous.planRevision >= input.planRevision
		) {
			return Promise.resolve({ channel: channel(found), changed: false });
		}
		let saved: ChannelRecord = {
			...found,
			description: {
				value: input.description,
				revision: (previous?.revision ?? 0) + 1,
				planRevision: input.planRevision,
				sourceHash: input.sourceHash,
				generatorVersion: input.generatorVersion,
				jobId: input.jobId,
				updatedAt: new Date(input.now),
			},
		};
		this.#channels.set(input.channelId, saved);
		return Promise.resolve({ channel: channel(saved), changed: true });
	}

	#reserveSlug(repositoryId: string, channelId: string, title: string): string {
		let aliases = this.#channelSlugs.get(repositoryId);
		if (!aliases) {
			aliases = new Map();
			this.#channelSlugs.set(repositoryId, aliases);
		}
		let base = documentSlug(title);
		for (let index = 1;; index++) {
			let candidate = documentSlugCandidate(base, index);
			let owner = aliases.get(candidate);
			if (owner && owner !== channelId) continue;
			aliases.set(candidate, channelId);
			return candidate;
		}
	}

	#listChannels(
		repositoryId: string,
		limit: number,
		after?: ChannelCursor,
		query?: string,
		includeArchived = false,
	): Promise<ChannelPage> {
		let count = Math.min(100, Math.max(1, limit));
		let ordered = this.#catalogue(repositoryId, includeArchived)
			.filter(value =>
				!query
				|| value.title.toLowerCase().includes(query.toLowerCase())
				|| value.description?.value.toLowerCase().includes(query.toLowerCase())
			)
			.sort((left, right) =>
				right.updatedAt.getTime() - left.updatedAt.getTime() || left.id.localeCompare(right.id)
			);
		if (after) {
			ordered = ordered.filter(value =>
				value.updatedAt < after.updatedAt
				|| (value.updatedAt.getTime() === after.updatedAt.getTime() && value.id > after.id)
			);
		}
		let page = ordered.slice(0, count);
		let last = page.at(-1);
		return Promise.resolve({
			channels: page.map(channel),
			next: ordered.length > page.length && last
				? { updatedAt: new Date(last.updatedAt), id: last.id }
				: undefined,
		});
	}

	#catalogue(repositoryId: string, includeArchived: boolean): ChannelRecord[] {
		return [...this.#channels.values()]
			.filter(value => value.repositoryId === repositoryId)
			.filter(value => {
				if (!value.parentChannelId) return includeArchived || !value.archivedAt;
				let parent = this.#channels.get(value.parentChannelId);
				return parent?.repositoryId === repositoryId
					&& !parent.parentChannelId
					&& (includeArchived || !parent.archivedAt);
			});
	}

	#unansweredDecisions(repositoryId: string): number {
		return this.#catalogue(repositoryId, false)
			.reduce((total, value) => total + value.unansweredDecisions, 0);
	}

	#unansweredDecisionCounts(repositoryId: string, channelIds: string[]): ChannelDecisionCount[] {
		return channelIds.flatMap(channelId => {
			let found = this.#channels.get(channelId);
			return found?.repositoryId === repositoryId
				? [{
					channelId,
					revision: found.revision,
					unansweredDecisions: found.unansweredDecisions,
				}]
				: [];
		});
	}

	#scanChannels(
		repositoryId: string,
		limit: number,
		after?: ChannelScanCursor,
		includeArchived = false,
	): Promise<ChannelScanPage> {
		let count = Math.min(100, Math.max(1, limit));
		let ordered = [...this.#channels.values()]
			.filter(value => value.repositoryId === repositoryId)
			.filter(value => includeArchived || !value.archivedAt)
			.sort((left, right) =>
				right.createdAt.getTime() - left.createdAt.getTime() || left.id.localeCompare(right.id)
			);
		if (after) {
			ordered = ordered.filter(value =>
				value.createdAt < after.createdAt
				|| (value.createdAt.getTime() === after.createdAt.getTime() && value.id > after.id)
			);
		}
		let page = ordered.slice(0, count);
		let last = page.at(-1);
		return Promise.resolve({
			channels: page.map(channel),
			next: ordered.length > page.length && last
				? { createdAt: new Date(last.createdAt), id: last.id }
				: undefined,
		});
	}

	#claimAgentOwner(channelId: string, sessionId: string, now: Date): Promise<AgentState> {
		if (!this.#channels.has(channelId)) throw missing(`channel ${channelId} does not exist`);
		let owner = this.#sessions.get(sessionId);
		if (!owner || owner.expiresAt <= now) throw missing(`session ${sessionId} is not active`);
		let existing = this.#agents.get(channelId);
		if (existing?.ownerSessionId) return Promise.resolve(agent(existing));
		let saved: AgentState = {
			channelId,
			ownerSessionId: sessionId,
			generation: (existing?.generation ?? 0) + 1,
			summary: existing?.summary ?? "",
			transcriptCursor: existing?.transcriptCursor ?? 0,
			status: "ready",
			updatedAt: now,
		};
		this.#agents.set(channelId, saved);
		return Promise.resolve(agent(saved));
	}

	#clearAgentOwner(
		channelId: string,
		expectedSessionId: string,
		expectedGeneration: number,
		now: Date,
	): Promise<boolean> {
		let existing = this.#agents.get(channelId);
		if (
			!existing
			|| existing.ownerSessionId !== expectedSessionId
			|| existing.generation !== expectedGeneration
		) return Promise.resolve(false);
		this.#agents.set(channelId, {
			...existing,
			ownerSessionId: undefined,
			status: "unavailable",
			updatedAt: now,
		});
		return Promise.resolve(true);
	}

	#updateAgentContext(input: UpdateAgentContext): Promise<AgentState> {
		let existing = this.#agents.get(input.channelId);
		let owner = this.#sessions.get(input.ownerSessionId);
		if (
			!existing
			|| existing.ownerSessionId !== input.ownerSessionId
			|| existing.generation !== input.generation
			|| !owner
			|| owner.expiresAt <= input.now
		) {
			throw conflict(`agent owner changed for channel ${input.channelId}`);
		}
		let saved: AgentState = {
			channelId: input.channelId,
			ownerSessionId: input.ownerSessionId,
			generation: input.generation,
			summary: input.summary,
			transcriptCursor: input.transcriptCursor,
			status: input.status,
			updatedAt: input.now,
		};
		this.#agents.set(input.channelId, saved);
		return Promise.resolve(agent(saved));
	}

	#readAgent(channelId: string, now: Date) {
		let found = this.#channels.get(channelId);
		if (!found) return Promise.resolve(undefined);
		let state = this.#agents.get(channelId);
		let saved = state && agent(state);
		if (saved?.ownerSessionId) {
			let owner = this.#sessions.get(saved.ownerSessionId);
			if (!owner || owner.expiresAt <= now) {
				saved = { ...saved, ownerSessionId: undefined, status: "unavailable" };
			}
		}
		return Promise.resolve({ channel: channel(found), agent: saved });
	}

	#load(channelId: string, now: Date, lean = false): Promise<StoredChannel | undefined> {
		let found = this.#channels.get(channelId);
		if (!found) return Promise.resolve(undefined);
		let storedAgent = this.#agents.get(channelId) ? agent(this.#agents.get(channelId)!) : undefined;
		if (storedAgent?.ownerSessionId) {
			let owner = this.#sessions.get(storedAgent.ownerSessionId);
			if (!owner || owner.expiresAt <= now) {
				storedAgent = { ...storedAgent, ownerSessionId: undefined, status: "unavailable" };
			}
		}
		let snap = this.#snapshots.get(channelId);
		let through = snap?.throughSequence ?? 0;
		return Promise.resolve({
			channel: channel(found),
			latestSequence: (this.#sequences.get(channelId) ?? 1) - 1,
			snapshot: snap
				? snapshot(
					snap,
					lean && (this.#sidecars.get(channelId) ?? null) !== null,
				)
				: undefined,
			updates: (this.#updates.get(channelId) ?? [])
				.filter(value => value.sequence > through)
				.map(value => ({
					...value,
					update: bytes(value.update),
				})),
			events: (this.#events.get(channelId) ?? []).map(value => ({
				...value,
				payload: json(value.payload),
				createdAt: new Date(value.createdAt),
			})),
			...this.#leanSidecar(channelId, lean),
			// This store keeps the whole sidecar, so its threads are true wherever it holds them.
			...(holdsThreads(this.#sidecars.get(channelId)) ? { threadsCurrent: true as const } : {}),
			agent: storedAgent,
		});
	}

	/**
	 * The sidecar a load returns: less its transcript, which `transcript` reads, for a lean load of a
	 * saved one. This store writes the transcript with every sidecar, so its rows are never behind.
	 */
	#leanSidecar(
		channelId: string,
		lean: boolean,
	): Pick<StoredChannel, "sidecar" | "transcriptRows"> {
		let sidecar = json(this.#sidecars.get(channelId) ?? null);
		if (!lean || !sidecar || typeof sidecar !== "object" || Array.isArray(sidecar)) {
			return { sidecar };
		}
		let { transcript, ...core } = sidecar;
		if (!Array.isArray(transcript)) return { sidecar };
		return { sidecar: core, transcriptRows: true };
	}

	#transcript(channelId: string, revision: number): Promise<JsonValue[] | undefined> {
		let found = this.#channels.get(channelId);
		let sidecar = this.#sidecars.get(channelId);
		if (!found || found.revision !== revision || !sidecar || typeof sidecar !== "object") {
			return Promise.resolve(undefined);
		}
		let transcript = (sidecar as Record<string, JsonValue>).transcript;
		return Promise.resolve(Array.isArray(transcript) ? json(transcript) as JsonValue[] : undefined);
	}

	#transcriptEntriesSync(channelId: string, revision: number): TranscriptEntryRow[] | undefined {
		let found = this.#channels.get(channelId);
		let sidecar = this.#sidecars.get(channelId);
		if (
			!found || found.revision !== revision || !sidecar || typeof sidecar !== "object"
			|| Array.isArray(sidecar)
		) return undefined;
		let transcript = (sidecar as Record<string, JsonValue>).transcript;
		if (!Array.isArray(transcript)) return undefined;
		let seen = new Set<string>();
		let rows: TranscriptEntryRow[] = [];
		for (let [ord, value] of transcript.entries()) {
			let entryId = (value as { id?: unknown } | null)?.id;
			if (typeof entryId !== "string" || seen.has(entryId)) return undefined;
			seen.add(entryId);
			let encoded = JSON.stringify(value);
			let digest = new Bun.CryptoHasher("sha256").update(encoded).digest("hex");
			rows.push({ id: entryId, ord, digest, entry: JSON.parse(encoded) as JsonValue });
		}
		return rows;
	}

	#transcriptEntries(
		channelId: string,
		revision: number,
	): Promise<TranscriptEntryRow[] | undefined> {
		return Promise.resolve(this.#transcriptEntriesSync(channelId, revision));
	}

	async #catchUp(
		channelId: string,
		cursor: PreReadCursor,
		now: Date,
		includeChatQueue = true,
	): Promise<CatchUpResult> {
		let found = this.#channels.get(channelId);
		if (!found) return { kind: "missing" };
		let hasChatQueue = includeChatQueue
			&& [...this.#chatQueue.values()].some(row => row.channelId === channelId);
		let storedAgent = this.#agents.get(channelId) ? agent(this.#agents.get(channelId)!) : undefined;
		if (storedAgent?.ownerSessionId) {
			let owner = this.#sessions.get(storedAgent.ownerSessionId);
			if (!owner || owner.expiresAt <= now) {
				storedAgent = { ...storedAgent, ownerSessionId: undefined, status: "unavailable" };
			}
		}
		let latestSequence = (this.#sequences.get(channelId) ?? 1) - 1;
		let snap = this.#snapshots.get(channelId);
		let fullFallback = async (): Promise<CatchUpResult> => {
			let loaded = await this.#load(channelId, now, true);
			if (!loaded) return { kind: "missing" };
			return { kind: "full", loaded, hasChatQueue };
		};
		if (
			!snap || snap.epoch !== cursor.epoch
			|| latestSequence < cursor.sequence || found.revision < cursor.revision
		) {
			return fullFallback();
		}
		if (found.revision === cursor.revision && latestSequence === cursor.sequence) {
			return {
				kind: "unchanged",
				channel: channel(found),
				latestSequence,
				throughSequence: snap.throughSequence,
				agent: storedAgent,
				hasChatQueue,
			};
		}
		let rawSidecar = this.#sidecars.get(channelId) ?? null;
		if (rawSidecar === null) return fullFallback();
		let leanSidecar = this.#leanSidecar(channelId, true);
		let threadsCurrent = holdsThreads(rawSidecar);
		let transcriptDelta: TranscriptDelta | undefined;
		if (leanSidecar.transcriptRows && cursor.transcriptDigests) {
			let entries = this.#transcriptEntriesSync(channelId, found.revision);
			if (entries) {
				transcriptDelta = {
					orderedIds: entries.map(row => row.id),
					changed: entries.filter(row =>
						cursor.transcriptDigests!.get(row.id)?.digest !== row.digest
					),
				};
			}
		}
		let storedUpdates = this.#updates.get(channelId) ?? [];
		let canDelta = snap.throughSequence <= cursor.sequence
			|| storedUpdates.some(value => value.sequence <= cursor.sequence + 1);
		if (canDelta) {
			let updates = storedUpdates
				.filter(value => value.sequence > cursor.sequence)
				.map(value => ({ ...value, update: bytes(value.update) }));
			return {
				kind: "delta",
				channel: channel(found),
				latestSequence,
				throughSequence: snap.throughSequence,
				updates,
				sidecar: leanSidecar.sidecar,
				...(leanSidecar.transcriptRows ? { transcriptRows: true as const } : {}),
				...(threadsCurrent ? { threadsCurrent: true as const } : {}),
				...(transcriptDelta ? { transcriptDelta } : {}),
				agent: storedAgent,
				hasChatQueue,
			};
		}
		let updates = storedUpdates
			.filter(value => value.sequence > snap.throughSequence)
			.map(value => ({ ...value, update: bytes(value.update) }));
		return {
			kind: "checkpoint",
			channel: channel(found),
			latestSequence,
			snapshot: snapshot(snap, true),
			updates,
			sidecar: leanSidecar.sidecar,
			...(leanSidecar.transcriptRows ? { transcriptRows: true as const } : {}),
			...(threadsCurrent ? { threadsCurrent: true as const } : {}),
			...(transcriptDelta ? { transcriptDelta } : {}),
			agent: storedAgent,
			hasChatQueue,
		};
	}

	async #commit(input: CommitChannel): Promise<CommitResult> {
		this.#assertLease(input.lease);
		let replay = this.#operations.get(input.channelId)?.get(input.operationId);
		if (replay) return { ...replay, repeated: true };
		for (let change of input.researchProjections ?? []) {
			// Keep every projection check and the commit in one synchronous turn.
			let detail = this.#research.getCurrent(input.channelId, change.id);
			let initial = detail?.turns.find(turn => turn.kind === "initial");
			let jobId = initial?.answerJobId ?? initial?.evidenceJobId;
			let job = jobId ? this.#jobs.detail(input.channelId, jobId)?.job : undefined;
			if (!researchProjectionAllowed(input.channelId, change, detail?.workspace, initial, job)) {
				throw new ResearchProjectionConflict(change.id);
			}
		}
		if (input.standing) {
			// In the same synchronous turn as the commit, as PostgreSQL reads it in its transaction.
			let { userId, since, generation } = input.standing;
			let at = this.#everywhere.get(userId);
			if (
				this.#everywherePending.has(userId)
				|| (generation === undefined
					? at !== undefined && since.getTime() <= at.getTime()
					: generation < (this.#everywhereGeneration.get(userId) ?? 0))
			) throw new StandingEnded(userId);
		}
		this.#assertLease(input.lease);
		let found = this.#channels.get(input.channelId);
		if (!found) throw new ChannelMissing(input.channelId);
		let operations = this.#operations.get(input.channelId) ?? new Map<string, Operation>();
		this.#operations.set(input.channelId, operations);
		let repeated = operations.get(input.operationId);
		if (repeated) return { ...repeated, repeated: true };
		if (found.archivedAt && !input.allowArchived) {
			throw new ChannelArchived(input.channelId);
		}
		if (input.allowArchived && (input.update || input.events.length > 0)) {
			throw conflict("archived channel maintenance must be sidecar-only");
		}
		if (input.update) {
			let storedEpoch = this.#snapshots.get(input.channelId)?.epoch
				?? this.#updates.get(input.channelId)?.at(-1)?.epoch;
			if (storedEpoch !== undefined && storedEpoch !== input.epoch) {
				throw new ChannelEpochChanged(input.channelId);
			}
		}
		if (found.revision !== input.expectedRevision) {
			throw conflict(
				`channel ${input.channelId} is at revision ${found.revision}, expected ${input.expectedRevision}`,
			);
		}
		let existingEvents = this.#events.get(input.channelId) ?? [];
		let eventIds = new Set(existingEvents.map(value => value.id));
		for (let item of input.events) {
			if (eventIds.has(item.id)) {
				throw conflict(`channel ${input.channelId} already has event ${item.id}`);
			}
			eventIds.add(item.id);
		}

		let sequence = this.#sequences.get(input.channelId) ?? 1;
		let revision = found.revision + 1;
		let title = input.title ?? found.title;
		let sidecar = input.transcriptKept && input.sidecar !== undefined
			? this.#keptTranscript(input.channelId, input.sidecar)
			: input.sidecar;
		if (input.anchors) sidecar = this.#anchored(input.channelId, input.anchors);
		if (input.finalizeTitleReceipt && sidecar !== undefined) {
			sidecar = finalizeTitleReceipt(sidecar, { ...found, title, revision });
		}
		let slug = title === found.title
			? found.slug
			: this.#reserveSlug(found.repositoryId, found.id, title);
		if (input.update) {
			let updates = this.#updates.get(input.channelId) ?? [];
			updates.push({
				channelId: input.channelId,
				sequence,
				revision,
				epoch: input.epoch,
				update: bytes(input.update),
			});
			this.#updates.set(input.channelId, updates);
		}
		if (input.finalizeTitleReceipt && sidecar !== undefined) {
			sidecar = finalizeTitleReceipt(sidecar, { ...found, title, slug, revision });
		}
		if (sidecar !== undefined) this.#sidecars.set(input.channelId, json(sidecar));
		if (input.events.length > 0) {
			existingEvents.push(...input.events.map((event, ordinal) => ({
				...event,
				channelId: input.channelId,
				sequence,
				ordinal,
				payload: json(event.payload),
				createdAt: new Date(event.createdAt),
			})));
			this.#events.set(input.channelId, existingEvents);
		}
		this.#channels.set(input.channelId, {
			...found,
			title,
			slug,
			revision,
			updatedAt: new Date(Math.max(found.updatedAt.getTime(), input.now.getTime())),
			...(input.sidecar !== undefined
				? { unansweredDecisions: sidecarUnansweredDecisions(input.sidecar) }
				: {}),
		});
		this.#sequences.set(input.channelId, sequence + 1);
		let result = {
			revision,
			sequence,
			repeated: false,
			// This store keeps the whole sidecar, so its threads are true wherever it holds them.
			...(sidecar !== undefined && holdsThreads(sidecar) ? { threadsCurrent: true as const } : {}),
			...(input.finalizeTitleReceipt && sidecar !== undefined ? { sidecar } : {}),
			...(input.title !== undefined
				? { channel: channel(this.#channels.get(input.channelId)!) }
				: {}),
		};
		operations.set(input.operationId, result);
		return Promise.resolve(result);
	}

	/**
	 * The stored sidecar with `anchors`' threads in place of those of the same id, and its revision
	 * and sequence. Refused where it holds no threads kept beside it (`holdsThreads`), as PostgreSQL
	 * refuses where its rows are not true, and where it holds no such thread, which a commit of
	 * anchors never adds.
	 */
	#anchored(channelId: string, anchors: NonNullable<CommitChannel["anchors"]>): JsonValue {
		let stored = this.#sidecars.get(channelId);
		if (!holdsThreads(stored)) throw conflict(`channel ${channelId} keeps no threads to anchor`);
		let next = [...(stored as { threads: Array<{ id: string }> }).threads];
		for (let thread of anchors.threads) {
			let id = (thread as { id?: unknown }).id;
			let at = next.findIndex(value => value.id === id);
			if (at === -1) throw conflict(`channel ${channelId} keeps no thread ${String(id)}`);
			next[at] = json(thread) as { id: string };
		}
		return {
			...(stored as Record<string, JsonValue>),
			threads: next,
			revision: anchors.revision,
			documentSeq: anchors.documentSeq,
		};
	}

	/** `sidecar` with the transcript this channel's stored sidecar holds, where it holds one. */
	#keptTranscript(channelId: string, sidecar: JsonValue): JsonValue {
		let stored = this.#sidecars.get(channelId) ?? this.#snapshots.get(channelId)?.sidecar;
		let transcript = stored && typeof stored === "object" && !Array.isArray(stored)
			? (stored as Record<string, JsonValue>).transcript
			: undefined;
		if (
			!Array.isArray(transcript) || !sidecar || typeof sidecar !== "object"
			|| Array.isArray(sidecar)
		) {
			return sidecar;
		}
		return { ...sidecar, transcript };
	}

	async #checkpoint(input: SaveCheckpoint): Promise<void> {
		this.#assertLease(input.lease);
		let found = this.#channels.get(input.channelId);
		if (!found) throw new ChannelMissing(input.channelId);
		let previous = this.#snapshots.get(input.channelId);
		let storedEpoch = previous?.epoch ?? this.#updates.get(input.channelId)?.at(-1)?.epoch;
		if (storedEpoch !== undefined && storedEpoch !== input.epoch) {
			throw new ChannelEpochChanged(input.channelId);
		}
		if (found.revision !== input.expectedRevision || input.revision !== input.expectedRevision) {
			throw conflict(`channel ${input.channelId} changed before its checkpoint`);
		}
		if (previous && previous.throughSequence > input.throughSequence) {
			throw conflict(`channel ${input.channelId} already has a newer checkpoint`);
		}
		let lastSequence = (this.#sequences.get(input.channelId) ?? 1) - 1;
		if (input.throughSequence > lastSequence) {
			throw conflict(`checkpoint for channel ${input.channelId} is ahead of its journal`);
		}
		this.#snapshots.set(input.channelId, snapshot(input));
		let pruneThrough = input.throughSequence - CHECKPOINT_RETAIN_UPDATES;
		if (pruneThrough > 0) {
			this.#updates.set(
				input.channelId,
				(this.#updates.get(input.channelId) ?? []).filter(
					value => value.sequence > pruneThrough,
				),
			);
		}
		return;
	}

	#replace(input: ReplaceChannel): Promise<CommitResult> {
		this.#assertLease(input.lease);
		let found = this.#channels.get(input.channelId);
		if (!found) throw new ChannelMissing(input.channelId);
		let operations = this.#operations.get(input.channelId) ?? new Map<string, Operation>();
		this.#operations.set(input.channelId, operations);
		let repeated = operations.get(input.operationId);
		if (repeated) return Promise.resolve({ ...repeated, repeated: true });
		if (found.archivedAt) throw new ChannelArchived(input.channelId);
		if (found.revision !== input.expectedRevision) {
			throw conflict(
				`channel ${input.channelId} is at revision ${found.revision}, expected ${input.expectedRevision}`,
			);
		}
		let sequence = this.#sequences.get(input.channelId) ?? 1;
		let revision = found.revision + 1;
		let title = input.title ?? found.title;
		let slug = title === found.title
			? found.slug
			: this.#reserveSlug(found.repositoryId, found.id, title);
		this.#sidecars.set(input.channelId, json(input.sidecar));
		this.#snapshots.set(input.channelId, {
			channelId: input.channelId,
			generation: input.generation,
			revision,
			throughSequence: sequence,
			epoch: input.epoch,
			source: input.source,
			sourceHash: input.sourceHash,
			document: bytes(input.document),
			sidecar: json(input.sidecar),
			createdAt: input.now,
		});
		this.#updates.set(input.channelId, []);
		this.#channels.set(input.channelId, {
			...found,
			title,
			slug,
			revision,
			updatedAt: new Date(Math.max(found.updatedAt.getTime(), input.now.getTime())),
			unansweredDecisions: sidecarUnansweredDecisions(input.sidecar),
		});
		this.#sequences.set(input.channelId, sequence + 1);
		let result = {
			revision,
			sequence,
			repeated: false,
			...(holdsThreads(input.sidecar) ? { threadsCurrent: true as const } : {}),
			...(input.title !== undefined
				? { channel: channel(this.#channels.get(input.channelId)!) }
				: {}),
		};
		operations.set(input.operationId, result);
		return Promise.resolve(result);
	}

	#peek(name: string): Promise<LeasePeek | undefined> {
		let existing = this.#leases.get(name);
		let left = existing ? existing.expiresAt.getTime() - Date.now() : 0;
		return Promise.resolve(
			existing && { lease: lease(existing), free: left <= 0, leftMs: Math.max(0, left) },
		);
	}

	#acquire(name: string, owner: string, ttlMs: number): Promise<Lease | undefined> {
		let now = new Date();
		let existing = this.#leases.get(name);
		if (existing && existing.expiresAt > now && existing.owner !== owner) {
			return Promise.resolve(undefined);
		}
		let saved: Lease = {
			name,
			owner,
			fencing: existing && existing.owner === owner && existing.expiresAt > now
				? existing.fencing
				: (existing?.fencing ?? 0) + 1,
			expiresAt: new Date(now.getTime() + ttlMs),
		};
		this.#leases.set(name, saved);
		return Promise.resolve(lease(saved));
	}

	#renew(held: Lease, ttlMs: number): Promise<Lease | undefined> {
		let now = new Date();
		let existing = this.#leases.get(held.name);
		if (
			!existing
			|| existing.owner !== held.owner
			|| existing.fencing !== held.fencing
			|| existing.expiresAt <= now
		) return Promise.resolve(undefined);
		let saved = { ...existing, expiresAt: new Date(now.getTime() + ttlMs) };
		this.#leases.set(held.name, saved);
		return Promise.resolve(lease(saved));
	}

	#release(held: Lease): Promise<boolean> {
		let existing = this.#leases.get(held.name);
		if (!existing || existing.owner !== held.owner || existing.fencing !== held.fencing) {
			return Promise.resolve(false);
		}
		this.#leases.set(held.name, { ...existing, expiresAt: new Date(0) });
		let watchers = this.#leaseWatchers.get(held.name);
		if (watchers) {
			for (let notify of Array.from(watchers)) notify();
		}
		return Promise.resolve(true);
	}

	async #watchLease(
		name: string,
		onRelease: () => void,
		signal?: AbortSignal,
	): Promise<() => Promise<void>> {
		if (signal?.aborted) return async () => {};
		let watchers = this.#leaseWatchers.get(name);
		if (!watchers) {
			watchers = new Set();
			this.#leaseWatchers.set(name, watchers);
		}
		watchers.add(onRelease);
		let active = true;
		let stop = async () => {
			if (!active) return;
			active = false;
			signal?.removeEventListener("abort", onAbort);
			watchers.delete(onRelease);
			if (watchers.size === 0) this.#leaseWatchers.delete(name);
		};
		let onAbort = () => void stop();
		signal?.addEventListener("abort", onAbort, { once: true });
		return stop;
	}

	async #dropChildConversations(lease: Lease): Promise<{ cleared: string[]; kept: string[] }> {
		this.#assertLease(lease);
		let cleared: string[] = [];
		let kept: string[] = [];
		let children = [...this.#channels.values()]
			.filter(channel => channel.parentChannelId)
			.map(channel => channel.id)
			.sort();
		for (let channelId of children) {
			let stored = this.#snapshots.get(channelId);
			let current = childSidecarWithoutConversation(this.#sidecars.get(channelId) ?? null);
			let checkpointed = childSidecarWithoutConversation(stored?.sidecar ?? null);
			if (current === "kept" || checkpointed === "kept") {
				kept.push(channelId);
				continue;
			}
			if (current === "unchanged" && checkpointed === "unchanged") continue;
			if (current !== "unchanged") this.#sidecars.set(channelId, json(current));
			if (stored && checkpointed !== "unchanged") {
				this.#snapshots.set(channelId, { ...stored, sidecar: json(checkpointed) });
			}
			let agent = this.#agents.get(channelId);
			if (agent) this.#agents.set(channelId, { ...agent, summary: "", transcriptCursor: 0 });
			cleared.push(channelId);
		}
		return { cleared, kept };
	}

	#assertLease(held: Lease): void {
		let now = new Date();
		let existing = this.#leases.get(held.name);
		if (
			!existing
			|| existing.owner !== held.owner
			|| existing.fencing !== held.fencing
			|| existing.expiresAt <= now
		) throw new WriterLeaseLost(held.name);
	}
}
