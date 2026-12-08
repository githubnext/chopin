import { ulid } from "@chopin/dialect";
import { finalizeTitleReceipt } from "../title";
import { SQL } from "bun";

import { documentSlug, documentSlugCandidate } from "../../channels/slug";
import { sidecarOpenCards } from "../../questions/open-cards";
import { sidecarUnansweredDecisions } from "../../questions/unanswered";
import { childSidecarWithoutConversation } from "../child-conversation";
import {
	ChannelArchived,
	ChannelEpochChanged,
	ChannelMissing,
	conflict,
	corrupt,
	CredentialFormFenced,
	missing,
	StorageError,
	StorageUnreachable,
	unavailable,
	WriterLeaseLost,
} from "../errors";
import { migrate, verifyMigrations } from "./migrations";
import { PostgresNavigationStore } from "./navigation";
import { intended, PostgresCredentialFormStore } from "./credential-forms";
import { PostgresBackgroundJobStore } from "./jobs";
import { PostgresExperimentStore } from "./experiments";
import { PostgresChatAttachmentStore } from "./chat-attachments";
import { PostgresBuildHoldStore } from "./build-holds";
import { PostgresChatQueueStore } from "./chat-queue";
import { PostgresImageStore } from "./images";
import { PostgresDecisionAnswerStore } from "./decision-answers";
import { historyRows, writeHistory } from "./decision-history";
import {
	readTranscript,
	readTranscriptDelta,
	readTranscriptEntries,
	storedSidecar,
	transcriptCore,
	transcriptRows,
	writeTranscript,
} from "./chat-entries";
import { PostgresDecisionInboxStore } from "./decision-inbox";
import { PostgresDocumentVersionStore } from "./versions";
import { PostgresPoolStore } from "./pool";
import { PostgresMachineStore } from "./machines";
import { PostgresDeferredTurnStore } from "./deferred-turns";
import { PostgresMcpInvocationStore } from "./mcp-invocations";
import { PostgresSystemInstructionStore } from "./system-instructions";
import { PostgresMcpSessionStore } from "./mcp-sessions";
import { PostgresOAuthStore } from "./oauth";
import { PostgresPlannerCredentialStore } from "./planner-credentials";
import { PostgresMachineDatabaseStore } from "./machine-databases";
import { PostgresRepositoryLoginStore } from "./repository-logins";
import { PostgresAiCredentialStore, PostgresAiPlaceholderStore } from "./ai-credentials";
import { PostgresAiUsageStore } from "./ai-usage";
import { PostgresAllowedTeamStore } from "./allowed-teams";
import { PostgresDocumentRefStore } from "./document-refs";
import { PostgresGitHubRefusalStore } from "./github-refusals";
import { PostgresCopilotAnswerStore } from "./copilot-answers";
import { AiCutoffs } from "../ai-cutoffs";
import { notifyWithin } from "../notify";
import { PostgresChatThreadStore } from "./chat-threads";
import { PostgresPlannerLinkHoldStore } from "./planner-holds";
import { PostgresPlannerCatalogStore } from "./planner-catalogs";
import { PostgresPlannerModelChoiceStore } from "./planner-model-choices";
import { PostgresResearchWorkspaceStore } from "./research";
import {
	changesOs,
	CHECKPOINT_RETAIN_UPDATES,
	fixedOsNeeds,
	researchProjectionAllowed,
	ResearchProjectionConflict,
	StandingEnded,
} from "../model";

import { SIGN_OUT_PENDING } from "../sign-out-pending";
import type { TransactionSQL } from "bun";
import type { OpenCard } from "../../questions/open-cards";
import type { TranscriptRows } from "./chat-entries";
import { readThreads, threadless, threadRows, writeAnchors, writeThreads } from "./thread-rows";
import type { ThreadRows } from "./thread-rows";
import type { HistoryRows } from "./decision-history";
import type {
	AgentState,
	CatchUpResult,
	ChannelAgent,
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
	RenameChannel,
	RenameResult,
	ReplaceChannel,
	SaveCheckpoint,
	SessionCredentials,
	StoredChannel,
	StoredEvent,
	StoredWebSession,
	TranscriptDelta,
	TranscriptEntryRow,
	UpdateAgentContext,
	UserRecord,
} from "../model";
import type {
	BackgroundJobStore,
	ChannelStore,
	CollaborationStore,
	LeaseStore,
	NavigationStore,
	OwedRevocation,
	ResearchWorkspaceStore,
	RevocationOwedStore,
	SessionStore,
	StorageAdapter,
	UserStore,
} from "../port";

type Timestamp = Date | string;
type Integer = bigint | number | string;

type UserRow = {
	id: string;
	login: string;
	avatarUrl: string;
	createdAt: Timestamp;
	updatedAt: Timestamp;
};

type SessionRow = {
	id: string;
	userId: string;
	expiresAt: Timestamp;
	createdAt: Timestamp;
	secretHash: Uint8Array | null;
	ciphertext: Uint8Array | null;
	credentialRevision: Integer | null;
	signedOutAt: Timestamp | null;
	presented: Uint8Array | null;
};

type OwedRow = {
	sessionId: string;
	userId: string;
	createdAt: Timestamp;
	expiresAt: Timestamp;
	secretHash: Uint8Array;
	ciphertext: Uint8Array;
	revision: Integer;
	presented: Uint8Array | null;
	endedAt: Timestamp;
	attempts: Integer;
};

type ChannelRow = {
	id: string;
	repositoryId: string;
	repositoryOwner: string;
	repositoryName: string;
	parentChannelId: string | null;
	createdFrom: string | null;
	title: string;
	slug?: string;
	createdBy: string;
	revision: Integer;
	nextSequence?: Integer;
	createdAt: Timestamp;
	updatedAt: Timestamp;
	archivedAt: Timestamp | null;
	fullWidth: boolean;
	needs: string[] | null;
	osFixed: boolean;
	description: string | null;
	descriptionRevision: Integer;
	descriptionPlanRevision: Integer | null;
	descriptionSourceHash: string | null;
	descriptionGeneratorVersion: Integer | null;
	descriptionJobId: string | null;
	descriptionUpdatedAt: Timestamp | null;
	unansweredDecisions: Integer;
};

type SnapshotRow = {
	channelId: string;
	generation: string;
	revision: Integer;
	throughSequence: Integer;
	epoch: string;
	source: string;
	sourceHash: string;
	document: Uint8Array;
	sidecar: unknown;
	createdAt: Timestamp;
};

type UpdateRow = {
	channelId: string;
	sequence: Integer;
	revision: Integer;
	epoch: string;
	update: Uint8Array;
};

type EventRow = {
	id: string;
	channelId: string;
	sequence: Integer;
	ordinal: number;
	kind: string;
	payload: unknown;
	createdAt: Timestamp;
};

type AgentRow = {
	channelId: string;
	ownerSessionId: string | null;
	generation: Integer;
	summary: string;
	transcriptCursor: Integer;
	status: string;
	updatedAt: Timestamp;
};

type LeaseRow = {
	name: string;
	owner: string;
	fencing: Integer;
	expiresAt: Timestamp;
};

type OperationRow = {
	revision: Integer;
	sequence: Integer;
};

type ChannelLockRow = {
	revision: Integer;
	nextSequence: Integer;
	archivedAt: Timestamp | null;
};

/** A commit that changes its document's title, found so under the shared lock: it runs again alone. */
class RetitlesAlone extends Error {}

function date(value: Timestamp, field: string): Date {
	let parsed = value instanceof Date ? new Date(value) : new Date(value);
	if (Number.isNaN(parsed.getTime())) throw corrupt(`storage returned an invalid ${field}`);
	return parsed;
}

function integer(value: Integer, field: string): number {
	let parsed = typeof value === "number" ? value : Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0) {
		throw corrupt(`storage returned an invalid ${field}`);
	}
	return parsed;
}

function bytes(value: Uint8Array, field: string): Uint8Array {
	if (!(value instanceof Uint8Array)) throw corrupt(`storage returned an invalid ${field}`);
	return new Uint8Array(value);
}

function validJson(value: unknown): value is JsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every(validJson);
	if (typeof value !== "object") return false;
	return Object.values(value as Record<string, unknown>).every(validJson);
}

/**
 * What a commit writes for a sidecar, worked out before its transaction: none of it reads storage,
 * and all of it grows with the Chat transcript and settled decisions, so none of it runs while the
 * transaction holds the writer's lock and the channel's row.
 */
type SidecarWrite = {
	/** The sidecar's threads, where the rows hold them, and the sidecar as stored (`threadless`). */
	threads: ThreadRows | undefined;
	sidecar: JsonValue;
	transcript: TranscriptRows | undefined;
	/**
	 * The sidecar less its transcript, for a commit whose transcript storage holds
	 * (`CommitChannel.transcriptKept`): none of its Chat is worked out, and its rows stay as they are.
	 */
	kept?: string;
	stored: string;
	unanswered: number;
	cards: string;
	history: HistoryRows;
};

function sidecarWrite(sidecar: JsonValue, openCards?: OpenCard[], kept = false): SidecarWrite {
	let threads = threadRows(sidecar);
	let stored = threadless(sidecar, threads);
	let core = kept ? transcriptCore(stored) : undefined;
	let transcript = core === undefined ? transcriptRows(stored) : undefined;
	return {
		threads,
		sidecar: stored,
		transcript,
		...(core !== undefined ? { kept: core } : {}),
		stored: core ?? storedSidecar(stored, transcript),
		unanswered: sidecarUnansweredDecisions(sidecar),
		cards: JSON.stringify(openCards ?? sidecarOpenCards(sidecar)),
		history: historyRows(sidecar),
	};
}

function json(value: unknown, field: string): JsonValue {
	// What was just parsed from text is nobody else's; only a value the driver handed over is copied.
	if (typeof value === "string") {
		let parsed = parseJson(value, field);
		if (!validJson(parsed)) throw corrupt(`storage returned invalid JSON for ${field}`);
		return parsed;
	}
	if (!validJson(value)) throw corrupt(`storage returned invalid JSON for ${field}`);
	return structuredClone(value);
}

function parseJson(value: string, field: string): unknown {
	try {
		return JSON.parse(value);
	} catch (err) {
		throw corrupt(`storage returned invalid JSON for ${field}`, err);
	}
}

function parseJsonValue<T>(value: unknown, field: string): T {
	if (typeof value === "string") return parseJson(value, field) as T;
	if (value === null || value === undefined) {
		throw corrupt(`storage returned missing JSON for ${field}`);
	}
	return value as T;
}

function user(row: UserRow): UserRecord {
	return {
		...row,
		createdAt: date(row.createdAt, "user creation time"),
		updatedAt: date(row.updatedAt, "user update time"),
	};
}

function session(row: SessionRow): StoredWebSession {
	return {
		id: row.id,
		userId: row.userId,
		expiresAt: date(row.expiresAt, "session expiry"),
		createdAt: date(row.createdAt, "session creation time"),
		...(row.ciphertext && row.secretHash && row.credentialRevision !== null
			? {
				credentials: {
					secretHash: new Uint8Array(row.secretHash),
					ciphertext: new Uint8Array(row.ciphertext),
					revision: integer(row.credentialRevision, "session credential revision"),
				},
			}
			: {}),
		...(row.signedOutAt === null
			? {}
			: { signedOutAt: date(row.signedOutAt, "session sign-out time") }),
		...(row.presented ? { presented: new Uint8Array(row.presented) } : {}),
	};
}

function owed(row: OwedRow): OwedRevocation {
	return {
		session: {
			id: row.sessionId,
			userId: row.userId,
			createdAt: date(row.createdAt, "owed revocation's login creation time"),
			expiresAt: date(row.expiresAt, "owed revocation's login expiry"),
		},
		credentials: {
			secretHash: new Uint8Array(row.secretHash),
			ciphertext: new Uint8Array(row.ciphertext),
			revision: integer(row.revision, "owed revocation's credential revision"),
		},
		...(row.presented ? { presented: new Uint8Array(row.presented) } : {}),
		endedAt: date(row.endedAt, "owed revocation's end"),
		attempts: integer(row.attempts, "owed revocation's attempts"),
	};
}

function channel(row: ChannelRow): ChannelRecord {
	if (!row.slug) throw corrupt(`channel ${row.id} has no canonical slug`);
	let {
		archivedAt,
		fullWidth,
		needs,
		osFixed,
		parentChannelId,
		createdFrom,
		description,
		descriptionRevision,
		descriptionPlanRevision,
		descriptionSourceHash,
		descriptionGeneratorVersion,
		descriptionJobId,
		descriptionUpdatedAt,
		unansweredDecisions,
		...record
	} = row;
	let projectionRevision = integer(descriptionRevision, "channel description revision");
	let projected = description === null
		? undefined
		: {
			value: description,
			revision: projectionRevision,
			planRevision: integer(descriptionPlanRevision!, "channel description plan revision"),
			sourceHash: descriptionSourceHash!,
			generatorVersion: integer(
				descriptionGeneratorVersion!,
				"channel description generator version",
			) as 1,
			jobId: descriptionJobId!,
			updatedAt: date(descriptionUpdatedAt!, "channel description update time"),
		};
	if (
		description === null
			? projectionRevision !== 0
				|| descriptionPlanRevision !== null
				|| descriptionSourceHash !== null
				|| descriptionGeneratorVersion !== null
				|| descriptionJobId !== null
				|| descriptionUpdatedAt !== null
			: !description
				|| projectionRevision < 1
				|| descriptionPlanRevision === null
				|| !descriptionSourceHash
				|| descriptionGeneratorVersion === null
				|| integer(descriptionGeneratorVersion, "channel description generator version") !== 1
				|| !descriptionJobId
				|| descriptionUpdatedAt === null
	) throw corrupt(`channel ${row.id} has invalid generated description metadata`);
	return {
		...record,
		...(parentChannelId === null ? {} : { parentChannelId }),
		...(createdFrom === null ? {} : { createdFrom }),
		slug: row.slug,
		revision: integer(row.revision, "channel revision"),
		createdAt: date(row.createdAt, "channel creation time"),
		updatedAt: date(row.updatedAt, "channel update time"),
		...(archivedAt === null ? {} : { archivedAt: date(archivedAt, "channel archive time") }),
		...(projected ? { description: projected } : {}),
		...(fullWidth ? { fullWidth: true as const } : {}),
		...(needs?.length ? { needs: [...needs] } : {}),
		...(osFixed ? { osFixed: true as const } : {}),
		unansweredDecisions: integer(unansweredDecisions, "channel unanswered decisions"),
	};
}

function snapshot(row: SnapshotRow): ChannelSnapshot {
	return {
		...row,
		revision: integer(row.revision, "snapshot revision"),
		throughSequence: integer(row.throughSequence, "snapshot sequence"),
		document: bytes(row.document, "snapshot document"),
		sidecar: json(row.sidecar, "snapshot sidecar"),
		createdAt: date(row.createdAt, "snapshot creation time"),
	};
}

function update(row: UpdateRow): ChannelUpdate {
	return {
		...row,
		sequence: integer(row.sequence, "update sequence"),
		revision: integer(row.revision, "update revision"),
		update: bytes(row.update, "Yjs update"),
	};
}

function event(row: EventRow): StoredEvent {
	return {
		...row,
		sequence: integer(row.sequence, "event sequence"),
		payload: json(row.payload, "event payload"),
		createdAt: date(row.createdAt, "event creation time"),
	};
}

function agent(row: AgentRow): AgentState {
	if (row.status !== "ready" && row.status !== "unavailable") {
		throw corrupt("storage returned an invalid agent status");
	}
	return {
		...row,
		ownerSessionId: row.ownerSessionId ?? undefined,
		generation: integer(row.generation, "agent ownership generation"),
		transcriptCursor: integer(row.transcriptCursor, "agent transcript cursor"),
		status: row.status,
		updatedAt: date(row.updatedAt, "agent update time"),
	};
}

function lease(row: LeaseRow): Lease {
	return {
		...row,
		fencing: integer(row.fencing, "lease fencing token"),
		expiresAt: date(row.expiresAt, "lease expiry"),
	};
}

/** Removes the custody record of `attempt`, where there is one, in the transaction `sql` is. */
async function settled(sql: SQL, attempt: string | undefined): Promise<void> {
	if (!attempt) return;
	await sql`DELETE FROM credential_custody WHERE attempt = ${attempt}::uuid`;
}

/** Removes `attempt`'s record where it stands unmarked: whether it did. */
async function settledUnmarked(sql: SQL, attempt: string): Promise<boolean> {
	let removed = await sql`
		DELETE FROM credential_custody WHERE attempt = ${attempt}::uuid AND unknown_at IS NULL
		RETURNING attempt
	`;
	return removed.length > 0;
}

/** A write that would store what its attempt let go of, rolled back. */
class LetGo extends Error {}

function postgresCode(err: unknown): string | undefined {
	if (!err || typeof err !== "object") return undefined;
	if ("errno" in err && typeof err.errno === "string") return err.errno;
	if ("code" in err && typeof err.code === "string") return err.code;
	return undefined;
}

/** Bun's codes for a connection it could not open, or that closed under a query, each in a log's words. */
const LOST_CONNECTION = new Map([
	["ERR_POSTGRES_CONNECTION_CLOSED", "connection closed"],
	["ERR_POSTGRES_CONNECTION_FAILED", "connection failed"],
	["ERR_POSTGRES_CONNECTION_REFUSED", "failed to connect"],
	["ERR_POSTGRES_CONNECTION_TIMEOUT", "connection timed out"],
]);

/**
 * What the server sends as it goes away or comes back, which a failover shows: shutting down,
 * crashed, or still starting, and the connection-exception class (08).
 */
const SERVER_GOING_AWAY = new Map([
	["57P01", "server shutting down"],
	["57P02", "server crashed"],
	["57P03", "server starting up"],
]);

/**
 * How the database could not be reached or dropped the connection, in a fixed phrase, when `err`
 * says it did rather than refusing the request itself: no answer about the data, so the request may
 * be tried again. Undefined for any other failure.
 */
function connectionLost(err: unknown): string | undefined {
	if (!err || typeof err !== "object") return undefined;
	if ("code" in err && typeof err.code === "string") {
		let lost = LOST_CONNECTION.get(err.code);
		if (lost) return lost;
	}
	if (!("errno" in err) || typeof err.errno !== "string" || !/^[0-9A-Z]{5}$/.test(err.errno)) {
		return undefined;
	}
	let going = SERVER_GOING_AWAY.get(err.errno);
	if (going) return `${going} (${err.errno})`;
	return err.errno.startsWith("08") ? `connection error (${err.errno})` : undefined;
}

/** A sign-in the database refused, in a log's words: what an operator fixes in DATABASE_URL. */
const SIGN_IN_REFUSED = new Map([
	["28000", "the database refused the sign-in"],
	["28P01", "the database refused the password"],
	["3D000", "the database named in DATABASE_URL doesn't exist"],
]);

function titlePattern(query: string): string {
	return `%${query.replace(/[\\%_]/g, "\\$&")}%`;
}

const USER_COLUMNS = `
	id,
	login,
	avatar_url AS "avatarUrl",
	created_at AS "createdAt",
	updated_at AS "updatedAt"
`;

const REST_COLUMNS = `
	work,
	rest_id AS "restId",
	turn_session AS "turnSession",
	turn,
	launch_id AS "launchId"
`;

type RestRow = {
	work: string;
	restId: string;
	turnSession: string;
	turn: string;
	launchId: string | null;
};

function loginRest(row: RestRow): LoginRest {
	return {
		work: row.work,
		restId: row.restId,
		turn: {
			session: row.turnSession,
			turn: row.turn,
			...(row.launchId === null ? {} : { launch: row.launchId }),
		},
	};
}

const SESSION_COLUMNS = `
	id,
	user_id AS "userId",
	expires_at AS "expiresAt",
	created_at AS "createdAt",
	COALESCE(secret_hash, held_secret_hash) AS "secretHash",
	COALESCE(credential_ciphertext, held_ciphertext) AS "ciphertext",
	COALESCE(credential_revision, held_revision) AS "credentialRevision",
	signed_out_at AS "signedOutAt",
	presented
`;

const CHANNEL_COLUMNS = `
	channels.id,
	channels.repository_id AS "repositoryId",
	channels.repository_owner AS "repositoryOwner",
	channels.repository_name AS "repositoryName",
	channels.parent_channel_id AS "parentChannelId",
	channels.created_from AS "createdFrom",
	channels.title,
	(
		SELECT channel_slugs.slug
		FROM channel_slugs
		WHERE channel_slugs.channel_id = channels.id AND channel_slugs.canonical
	) AS slug,
	channels.created_by AS "createdBy",
	channels.revision,
	channels.created_at AS "createdAt",
	channels.updated_at AS "updatedAt",
	channels.archived_at AS "archivedAt",
	channels.full_width AS "fullWidth",
	channels.needs,
	channels.os_fixed AS "osFixed",
	channels.generated_description AS description,
	channels.generated_description_revision AS "descriptionRevision",
	channels.generated_description_plan_revision AS "descriptionPlanRevision",
	channels.generated_description_source_hash AS "descriptionSourceHash",
	channels.generated_description_generator_version AS "descriptionGeneratorVersion",
	channels.generated_description_job_id AS "descriptionJobId",
	channels.generated_description_updated_at AS "descriptionUpdatedAt",
	coalesce((
		SELECT channel_state.unanswered_decisions
		FROM channel_state
		WHERE channel_state.channel_id = channels.id
	), 0) AS "unansweredDecisions"
`;

const CHANNEL_RETURNING = `
	id,
	repository_id AS "repositoryId",
	repository_owner AS "repositoryOwner",
	repository_name AS "repositoryName",
	parent_channel_id AS "parentChannelId",
	created_from AS "createdFrom",
	title,
	created_by AS "createdBy",
	revision,
	created_at AS "createdAt",
	updated_at AS "updatedAt",
	archived_at AS "archivedAt",
	full_width AS "fullWidth",
	needs,
	os_fixed AS "osFixed",
	generated_description AS description,
	generated_description_revision AS "descriptionRevision",
	generated_description_plan_revision AS "descriptionPlanRevision",
	generated_description_source_hash AS "descriptionSourceHash",
	generated_description_generator_version AS "descriptionGeneratorVersion",
	generated_description_job_id AS "descriptionJobId",
	generated_description_updated_at AS "descriptionUpdatedAt",
	coalesce((
		SELECT channel_state.unanswered_decisions
		FROM channel_state
		WHERE channel_state.channel_id = channels.id
	), 0) AS "unansweredDecisions"
`;

const SNAPSHOT_COLUMNS = `
	channel_id AS "channelId",
	generation,
	revision,
	through_sequence AS "throughSequence",
	epoch,
	source,
	source_hash AS "sourceHash",
	document,
	sidecar,
	created_at AS "createdAt"
`;

/** A checkpoint without its sidecar, which a lean load reads only where it is used. */
const SNAPSHOT_COLUMNS_LEAN = SNAPSHOT_COLUMNS.replace("sidecar,", "NULL AS sidecar,");

const UPDATE_COLUMNS = `
	channel_id AS "channelId",
	sequence,
	revision,
	epoch,
	update
`;

const EVENT_COLUMNS = `
	id,
	channel_id AS "channelId",
	sequence,
	ordinal,
	kind,
	payload,
	created_at AS "createdAt"
`;

const AGENT_COLUMNS = `
	channel_id AS "channelId",
	owner_session_id AS "ownerSessionId",
	generation,
	summary,
	transcript_cursor AS "transcriptCursor",
	status,
	updated_at AS "updatedAt"
`;

const LEASE_COLUMNS = `
	name,
	owner,
	fencing,
	expires_at AS "expiresAt"
`;

/** Longest a lease renewal statement may run before PostgreSQL cancels it. */
const LEASE_RENEW_TIMEOUT_MS = 5_000;
/** Longest renewal waits for the lease row, so a lock wait ends before the statement timeout. */
const LEASE_RENEW_LOCK_TIMEOUT_MS = 4_000;
/**
 * Longest PostgreSQL keeps a renewal transaction that has gone quiet. A renewal whose
 * client lost the network mid-transaction would otherwise hold the lease row indefinitely.
 */
const LEASE_RENEW_IDLE_MS = 2_000;
/** Abandon a renewal connection that has not answered shortly after its statement timeout. */
const LEASE_RENEW_STALL_MS = LEASE_RENEW_TIMEOUT_MS + 1_000;
/**
 * Bun closes gracefully when `timeout` is 0, waiting for pending queries, so a stalled
 * connection is closed with the smallest positive timeout, which drops its socket.
 */
const FORCE_CLOSE = { timeout: 0.001 };

/** How long each step of the start's health check waits for the database to answer once connected. */
const HEALTH_ANSWER_MS = 5_000;

type LeaseConnection = { sql: SQL; name: string };

/** How many connections a storage of its own (`detached`) opens at most. */
const DETACHED_CONNECTIONS = 4;

/**
 * A pool whose connections can be replaced while what holds it keeps the same `sql`: each call goes
 * to the pool open as it is made. `recycle` opens a new pool for calls made from then on, and
 * closes the old one at once, failing what was under way on it.
 */
function recyclable(open: () => SQL): { sql: SQL; recycle(): Promise<void> } {
	let current = open();
	let sql = new Proxy(function pool() {} as unknown as SQL, {
		apply: (_, self, args) => Reflect.apply(current as unknown as Function, self, args),
		get: (_, key) => {
			let value = Reflect.get(current, key, current) as unknown;
			return typeof value === "function" ? value.bind(current) : value;
		},
	});
	return {
		sql,
		async recycle() {
			let old = current;
			current = open();
			await old.close(FORCE_CLOSE);
		},
	};
}

/**
 * What every connection this release opens to its database says as it opens: `chopin.fence`, which
 * the database's triggers read to tell this release's sessions from an earlier release's (migration
 * 111), and an `application_name` beginning `chopin fence-v1`, which `pg_stat_activity` shows of
 * every connection, so a retirement lists those that aren't this release's.
 */
export function fenceTagged(name = `chopin fence-v1 ${PROCESS}`): Record<string, string> {
	return { application_name: name, "chopin.fence": "v1" };
}

/**
 * `fenceTagged` for the connections of a pool on `url`. Where `url` names an `application_name` of
 * its own, that name follows this process's, so its connections still read as this release's in a
 * retirement's census and name their process to a custody record, and an operator still finds its
 * own name: cut, as PostgreSQL keeps 63 bytes of it.
 */
function poolTagged(url: string): Record<string, string> {
	let named: string | null = null;
	try {
		named = new URL(url).searchParams.get("application_name");
	} catch {
		named = null;
	}
	if (!named) return fenceTagged();
	let name = Buffer.from(`chopin fence-v1 ${PROCESS} ${named}`);
	return fenceTagged(name.subarray(0, 63).toString("utf8").replace(/\uFFFD$/, ""));
}

/**
 * This process, as the `application_name` of each of its connections begins after `chopin fence-v1`:
 * its pid and random characters of its own, so a custody record it writes names it, and storage
 * sees whether it is still connected.
 */
const PROCESS = `${process.pid}.${crypto.randomUUID().slice(0, 8)}`;

function leaseConnection(url: string): LeaseConnection {
	// A name unique to this connection lets the main pool find and end its session; PostgreSQL keeps
	// 63 bytes of it.
	let name = `chopin fence-v1 ${PROCESS} lease ${crypto.randomUUID().slice(0, 8)}`;
	let sql = new SQL(url, {
		connectionTimeout: 5,
		idleTimeout: 30,
		max: 1,
		connection: {
			...fenceTagged(name),
			statement_timeout: LEASE_RENEW_TIMEOUT_MS,
			lock_timeout: LEASE_RENEW_LOCK_TIMEOUT_MS,
			idle_in_transaction_session_timeout: LEASE_RENEW_IDLE_MS,
		},
	});
	return { sql, name };
}

/** Advisory PostgreSQL NOTIFY channel waking a standby process as soon as a writer lease releases. */
const LEASE_NOTIFY_CHANNEL = "chopin_writer_lease";
/** Upper bound (ms) on waiting for the post-release advisory NOTIFY before continuing to close sockets. */
const LEASE_NOTIFY_TIMEOUT_MS = 200;

/** The latest time any `PostgresStorage.now` has answered in this process (`latestNow`). */
let latestNow = 0;

/**
 * Maximum combined payload bytes and row count aggregated inside `#catchUp`'s single-statement
 * CTE before falling back to the row-wise `REPEATABLE READ` path. Keeps PostgreSQL backend memory
 * strictly bounded while normal handover documents stay on the 1-RTT fast path.
 */
const CATCHUP_AGGREGATE_MAX_BYTES = 16 * 1024 * 1024;
const CATCHUP_AGGREGATE_MAX_ROWS = 10_000;

/** Whether `value` is valid PostgreSQL `text` (no NUL or unpaired UTF-16 surrogates). */
function isValidPostgresText(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		let code = value.charCodeAt(i);
		if (code === 0) return false;
		if (code >= 0xd800 && code <= 0xdbff) {
			let next = value.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			i++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
}

/** PostgreSQL is the reference implementation, not part of the storage contract. */
export class PostgresStorage implements StorageAdapter {
	readonly driver = "postgres";
	readonly #sql: SQL;
	readonly #pool: { recycle(): Promise<void> };
	readonly #aiCutoffs = new AiCutoffs();
	readonly #url: string;
	readonly #catchUpMaxBytes: number;
	readonly #catchUpMaxRows: number;
	// Renewal has its own connection so a busy pool cannot delay it past the lease.
	#renewal: LeaseConnection;
	readonly #leaseWatchers = new Set<() => Promise<void>>();

	constructor(
		url: string,
		options: {
			connections?: number;
			catchUpAggregateMaxBytes?: number;
			catchUpAggregateMaxRows?: number;
		} = {},
	) {
		this.#url = url;
		this.#catchUpMaxBytes = Number.isFinite(options.catchUpAggregateMaxBytes)
			? Math.min(256 * 1024 * 1024, Math.max(0, Math.trunc(options.catchUpAggregateMaxBytes!)))
			: CATCHUP_AGGREGATE_MAX_BYTES;
		this.#catchUpMaxRows = Number.isFinite(options.catchUpAggregateMaxRows)
			? Math.min(1_000_000, Math.max(0, Math.trunc(options.catchUpAggregateMaxRows!)))
			: CATCHUP_AGGREGATE_MAX_ROWS;
		let max = options.connections ?? 10;
		let pool = recyclable(() =>
			new SQL(url, { connectionTimeout: 10, idleTimeout: 30, max, connection: poolTagged(url) })
		);
		this.#sql = pool.sql;
		this.#pool = pool;
		this.#renewal = leaseConnection(url);
		this.experiments = new PostgresExperimentStore(
			this.#sql,
			(sql, lease) => this.#assertLease(sql, lease),
			(transaction, input) => this.#createChannelInTransaction(transaction, input),
		);
		this.navigation = new PostgresNavigationStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
		);
		this.images = new PostgresImageStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
		);
		this.chatAttachments = new PostgresChatAttachmentStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
		);
		this.chatQueue = new PostgresChatQueueStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.buildHolds = new PostgresBuildHoldStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.decisionAnswers = new PostgresDecisionAnswerStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
		);
		this.decisionInbox = new PostgresDecisionInboxStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
		);
		this.versions = new PostgresDocumentVersionStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
		);
		this.machines = new PostgresMachineStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease, mode) => this.#assertLease(transaction, lease, mode),
			() => this.#aiCutoffs.cut(),
		);
		this.pool = new PostgresPoolStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.plannerHolds = new PostgresPlannerLinkHoldStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease, "shared"),
		);
		this.plannerModelChoices = new PostgresPlannerModelChoiceStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.plannerCatalogs = new PostgresPlannerCatalogStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.chatThreads = new PostgresChatThreadStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.plannerCredentials = new PostgresPlannerCredentialStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.machineDatabases = new PostgresMachineDatabaseStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
		);
		this.repositoryLogins = new PostgresRepositoryLoginStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.credentialForms = new PostgresCredentialFormStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.aiCredentials = new PostgresAiCredentialStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
			this.#aiCutoffs,
		);
		this.aiPlaceholders = new PostgresAiPlaceholderStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
			this.#aiCutoffs,
		);
		this.copilotAnswers = new PostgresCopilotAnswerStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease, "shared"),
		);
		this.allowedTeams = new PostgresAllowedTeamStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.githubRefusals = new PostgresGitHubRefusalStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.documentRefs = new PostgresDocumentRefStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.aiUsage = new PostgresAiUsageStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.mcpSessions = new PostgresMcpSessionStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
		);
		this.oauth = new PostgresOAuthStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
		);
		this.mcpInvocations = new PostgresMcpInvocationStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.systemInstructions = new PostgresSystemInstructionStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease, mode) => this.#assertLease(transaction, lease, mode),
		);
		this.deferredTurns = new PostgresDeferredTurnStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			(transaction, lease) => this.#assertLease(transaction, lease),
		);
		this.jobs = new PostgresBackgroundJobStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			async (transaction, lease) => {
				await this.#assertLease(transaction, lease);
				// The deployment owns one writer; preserve that ordering even if a caller
				// supplies another valid lease name to the provider-neutral port.
				await transaction`SELECT pg_advisory_xact_lock(2043237432)`;
				await this.#assertLease(transaction, lease);
			},
		);
		this.research = new PostgresResearchWorkspaceStore(
			this.#sql,
			(action, execute) => this.#run(action, execute),
			async (transaction, lease) => {
				await this.#assertLease(transaction, lease);
				await transaction`SELECT pg_advisory_xact_lock(2043237432)`;
				await this.#assertLease(transaction, lease);
			},
			(transaction, input) => this.#createChannelInTransaction(transaction, input),
		);
	}

	readonly users: UserStore = {
		put: input =>
			this.#run("save user", async () => {
				let [saved] = await this.#sql<UserRow[]>`
				INSERT INTO users (id, login, avatar_url, created_at, updated_at)
				VALUES (${input.id}, ${input.login}, ${input.avatarUrl}, ${input.now}, ${input.now})
				ON CONFLICT (id) DO UPDATE SET
					login = EXCLUDED.login,
					avatar_url = EXCLUDED.avatar_url,
					updated_at = EXCLUDED.updated_at
				RETURNING ${this.#sql.unsafe(USER_COLUMNS)}
			`;
				if (!saved) throw corrupt("saving a user returned no record");
				return user(saved);
			}),
		get: id =>
			this.#run("read user", async () => {
				let [found] = await this.#sql<UserRow[]>`
				SELECT ${this.#sql.unsafe(USER_COLUMNS)} FROM users WHERE id = ${id}
			`;
				return found ? user(found) : undefined;
			}),
		byLogins: logins =>
			this.#run("read users by login", async () => {
				let wanted = [...new Set(logins.map(login => login.toLowerCase()))];
				if (!wanted.length) return [];
				let rows = await this.#sql<UserRow[]>`
				SELECT DISTINCT ON (lower(login)) ${this.#sql.unsafe(USER_COLUMNS)}
				FROM users
				WHERE lower(login) IN ${this.#sql(wanted)}
				ORDER BY lower(login), updated_at DESC
			`;
				return rows.map(user);
			}),
	};

	readonly sessions: SessionStore = {
		create: (input, attempt) =>
			this.#run("create login session", () =>
				this.#sql.begin(async transaction => {
					await transaction`
						INSERT INTO web_sessions (
							id, user_id, expires_at, created_at, secret_hash, credential_ciphertext,
							credential_revision
						) VALUES (
							${input.id}, ${input.userId}, ${input.expiresAt}, ${input.createdAt},
							${input.credentials?.secretHash ?? null}, ${input.credentials?.ciphertext ?? null},
							${input.credentials?.revision ?? null}
						)
					`;
					await settled(transaction, attempt);
				})),
		createAuthorized: (input, authorizedAt, attempt) =>
			this.#run("create an authorized login session", () =>
				this.#sql.begin(async transaction => {
					// The person's row orders this with a refusal of theirs (GitHubRefusalStore.refuse).
					await transaction`SELECT id FROM users WHERE id = ${input.userId} FOR UPDATE`;
					// A row refused before last_refused_at existed keeps that time in refused_at alone.
					let [refused] = await transaction<{ at: Date | string | null }[]>`
						SELECT COALESCE(last_refused_at, refused_at) AS at
						FROM github_refusals WHERE user_id = ${input.userId}
					`;
					if (refused?.at && new Date(refused.at) >= authorizedAt) return false;
					await transaction`
						INSERT INTO web_sessions (
							id, user_id, expires_at, created_at, secret_hash, credential_ciphertext,
							credential_revision
						) VALUES (
							${input.id}, ${input.userId}, ${input.expiresAt}, ${input.createdAt},
							${input.credentials?.secretHash ?? null}, ${input.credentials?.ciphertext ?? null},
							${input.credentials?.revision ?? null}
						)
					`;
					await settled(transaction, attempt);
					return true;
				})),
		get: (id, now) =>
			this.#run("read login session", async () => {
				let [found] = await this.#sql<SessionRow[]>`
				SELECT ${this.#sql.unsafe(SESSION_COLUMNS)}
				FROM web_sessions
				WHERE id = ${id} AND expires_at > ${now}
			`;
				return found ? (await this.#withRests(this.#sql, [session(found)]))[0] : undefined;
			}),
		sealed: now =>
			this.#run("read sealed login sessions", async () => {
				let rows = await this.#sql<SessionRow[]>`
				SELECT ${this.#sql.unsafe(SESSION_COLUMNS)}
				FROM web_sessions
				WHERE expires_at > ${now}
					AND (credential_ciphertext IS NOT NULL OR held_ciphertext IS NOT NULL)
					-- GitHub refused this person since they last signed in: none of theirs comes back.
					AND NOT EXISTS (
						SELECT 1 FROM github_refusals refusal
						WHERE refusal.user_id = web_sessions.user_id AND refusal.refused_at IS NOT NULL
					)
				ORDER BY created_at DESC, id
			`;
				return this.#withRests(this.#sql, rows.map(session));
			}),
		sealedOf: (userId, now, limit) =>
			this.#run("read a person's sealed login sessions", async () => {
				let rows = await this.#sql<SessionRow[]>`
				SELECT ${this.#sql.unsafe(SESSION_COLUMNS)}
				FROM web_sessions
				WHERE user_id = ${userId} AND expires_at > ${now}
					AND (credential_ciphertext IS NOT NULL OR held_ciphertext IS NOT NULL)
				ORDER BY created_at DESC, id
				LIMIT ${limit}
			`;
				return rows.map(session);
			}),
		signedIn: (userId, now) =>
			this.#run("read whether a person is signed in", async () => {
				let [found] = await this.#sql<{ id: string }[]>`
				SELECT id
				FROM web_sessions
				WHERE user_id = ${userId} AND expires_at > ${now} AND signed_out_at IS NULL
				LIMIT 1
			`;
				return !!found;
			}),
		rotate: (id, expectedRevision, credentials, lease, createdAt, attempt) =>
			this.#run("rotate session credentials", async () => {
				if (credentials.revision !== expectedRevision + 1) {
					throw conflict("invalid credential revision");
				}
				let rotate = async (sql: SQL) => {
					if (!await this.#storeRevision(sql, id, expectedRevision, credentials, createdAt)) {
						return false;
					}
					// What an attempt let go of is never stored after (`CredentialFormStore.unknown`): its record
					// goes only where it stands unmarked, which waits for a mark under way, or nothing changes.
					if (attempt && !await settledUnmarked(sql, attempt)) throw new LetGo();
					return true;
				};
				if (!lease && !attempt) return rotate(this.#sql);
				return this.#sql.begin(async transaction => {
					if (lease) {
						await this.#assertLease(transaction, lease).catch((err: unknown) => {
							throw unavailable("ending a login needs the writer lease", err);
						});
					}
					return rotate(transaction);
				}).catch((err: unknown) => {
					if (err instanceof LetGo) return false;
					throw err;
				});
			}),
		reseal: (id, expectedRevision, credentials) =>
			this.#run("seal session credentials again", async () => {
				if (credentials.revision !== expectedRevision + 1) {
					throw conflict("invalid credential revision");
				}
				if (
					await this.#storeRevision(this.#sql, id, expectedRevision, credentials, undefined, true)
				) {
					return true;
				}
				let [claimed] = await this.#sql<{ id: string }[]>`
					SELECT id FROM web_sessions
					WHERE id = ${id} AND COALESCE(credential_revision, held_revision) = ${expectedRevision}
						AND presented IS NOT NULL
				`;
				return claimed ? "claimed" : false;
			}),
		present: (id, revision, claim, lease, _now, intent) =>
			this.#run("claim a renewal's refresh token", async () => {
				let present = async (sql: SQL) => {
					let updated = await sql<{ id: string }[]>`
						UPDATE web_sessions SET presented = ${claim}, presented_at = clock_timestamp()
						WHERE id = ${id} AND COALESCE(credential_revision, held_revision) = ${revision}
							AND presented IS NULL
						RETURNING id
					`;
					if (updated.length === 0) return false;
					// Refused, with the claim, where the form it prepared is fenced: nothing is asked.
					await intended(sql, intent);
					return true;
				};
				if (!lease && !intent) return present(this.#sql);
				return this.#sql.begin(async transaction => {
					if (lease) {
						await this.#assertLease(transaction, lease).catch((err: unknown) => {
							throw unavailable("a renewal needs the writer lease", err);
						});
					}
					return present(transaction);
				});
			}),
		unpresent: (id, claim, attempt) =>
			this.#run("clear a renewal's claim", () =>
				this.#sql.begin(async transaction => {
					await transaction`
						UPDATE web_sessions SET presented = NULL, presented_at = NULL
						WHERE id = ${id} AND presented = ${claim}
					`;
					await settled(transaction, attempt);
				})),
		delete: (id, lease, now) =>
			this.#run("delete login session", () =>
				this.#sql.begin(async transaction => {
					await this.#signOutLease(transaction, lease);
					// Locked as an approval in it locks it: the apps it approved end with it, and an
					// approval waiting on its row finds it gone.
					let [login] = await transaction<{ expiresAt: Timestamp }[]>`
					SELECT expires_at AS "expiresAt" FROM web_sessions WHERE id = ${id} FOR UPDATE
				`;
					if (!login) return false;
					if (!now || new Date(login.expiresAt) > now) {
						let at = now ?? new Date();
						await transaction`
						INSERT INTO oauth_sign_outs (session_id, signed_out_at) VALUES (${id}, ${at})
						ON CONFLICT (session_id) DO NOTHING
					`;
						await transaction`
						UPDATE oauth_grants SET ended_at = ${at} WHERE session_id = ${id} AND ended_at IS NULL
					`;
					}
					return (await this.#deleteSessions(transaction, [id])).length > 0;
				})),
		deleteRefusedOf: (userId, held, { lease, notAfter } = {}) =>
			this.#run("delete the logins GitHub refused", () =>
				this.#sql.begin(async transaction => {
					if (lease) {
						await this.#assertLease(transaction, lease).catch((err: unknown) => {
							throw unavailable("ending refused logins needs the writer lease", err);
						});
					}
					// Held until this commits, so a sign-in that ends the refusal waits for it.
					let [refusal] = await transaction<{ refusedAt: Date | string | null }[]>`
						SELECT refused_at AS "refusedAt" FROM github_refusals
						WHERE user_id = ${userId}
						FOR SHARE
					`;
					let until: Date | null = null;
					if (refusal?.refusedAt) {
						let refusedAt = new Date(refusal.refusedAt);
						until = notAfter && notAfter < refusedAt ? notAfter : refusedAt;
					}
					// The logins as stored, held too, in one order: those the refusal covers, which end, and
					// those asked about. What it says of each comes after any write to it under way has
					// finished, such as an earlier delete of it whose answer was lost.
					let locked = await transaction<{ id: string; covered: boolean | null }[]>`
						SELECT id, user_id = ${userId} AND created_at <= ${until}::timestamptz AS covered
						FROM web_sessions
						WHERE (user_id = ${userId} AND created_at <= ${until}::timestamptz)
							OR id = ANY(${[...held]}::text[])
						ORDER BY id
						FOR UPDATE
					`;
					let deleted = locked.filter(row => row.covered).map(row => row.id);
					if (deleted.length > 0) {
						await transaction`
							UPDATE agent_state
							SET owner_session_id = NULL, status = 'unavailable', updated_at = now()
							WHERE owner_session_id = ANY(${deleted})
						`;
						await transaction`DELETE FROM web_sessions WHERE id = ANY(${deleted})`;
					}
					let present = new Set(locked.map(row => row.id));
					let absent = held.filter(id => !deleted.includes(id) && !present.has(id));
					return { deleted, absent };
				})),
		rest: (id, work, turn, now, lease) =>
			this.#run("rest work on a login session", () =>
				this.#sql.begin(async transaction => {
					await this.#signOutLease(transaction, lease);
					// One rest of an agent session at a time, so two never both miss the other.
					await transaction`
					SELECT pg_advisory_xact_lock(hashtext('login_rests'), hashtext(${turn.session}))
				`;
					// Locked as a sign-out of it locks it, so the two never interleave.
					let [login] = await transaction<{ id: string }[]>`
					SELECT id FROM web_sessions
					WHERE id = ${id} AND expires_at > ${now} AND signed_out_at IS NULL
					FOR UPDATE
				`;
					if (!login) return { ended: [] };
					// The agent session's earlier turns are over: their rests go, with any held login they leave.
					let moved = await transaction<{ sessionId: string }[]>`
					DELETE FROM login_rests
					WHERE turn_session = ${turn.session} AND turn <> ${turn.turn}
					RETURNING session_id AS "sessionId"
				`;
					let emptied = moved.length === 0 ? [] : await transaction<{ id: string }[]>`
					SELECT id FROM web_sessions
					WHERE id IN ${transaction([...new Set(moved.map(row => row.sessionId))])}
						AND signed_out_at IS NOT NULL
						AND NOT EXISTS (SELECT 1 FROM login_rests rest WHERE rest.session_id = web_sessions.id)
					ORDER BY id
					FOR UPDATE
				`;
					let ended = await this.#deleteSessions(transaction, emptied.map(row => row.id));
					let restId = crypto.randomUUID();
					await transaction`
					INSERT INTO login_rests (
						session_id, work, turn_session, turn, launch_id, rest_id, rested_at
					)
					VALUES (
						${id}, ${work}, ${turn.session}, ${turn.turn}, ${turn.launch ?? null}, ${restId}, ${now}
					)
					ON CONFLICT (session_id, work, turn_session) DO UPDATE
					SET turn = EXCLUDED.turn, launch_id = EXCLUDED.launch_id, rest_id = EXCLUDED.rest_id,
						rested_at = EXCLUDED.rested_at
				`;
					return { restId, ended };
				})),
		unrest: (id, restId, lease) =>
			this.#run(
				"remove work resting on a login session",
				() =>
					this.#sql.begin(async transaction => {
						await this.#signOutLease(transaction, lease);
						let [login] = await transaction<{ signedOutAt: Timestamp | null }[]>`
					SELECT signed_out_at AS "signedOutAt" FROM web_sessions WHERE id = ${id} FOR UPDATE
				`;
						let removed = await transaction`
					DELETE FROM login_rests WHERE session_id = ${id} AND rest_id = ${restId} RETURNING work
				`;
						if (!login || login.signedOutAt === null || removed.length === 0) return false;
						let [left] =
							await transaction`SELECT 1 FROM login_rests WHERE session_id = ${id} LIMIT 1`;
						if (left) return false;
						return (await this.#deleteSessions(transaction, [id])).length > 0;
					}),
			),
		signOut: (id, now, lease) =>
			this.#run("sign out of a login session", () =>
				this.#sql.begin(async transaction => {
					await this.#signOutLease(transaction, lease);
					let [login] = await transaction<{ id: string; signedOutAt: Timestamp | null }[]>`
					SELECT id, signed_out_at AS "signedOutAt" FROM web_sessions WHERE id = ${id} FOR UPDATE
				`;
					if (!login) return { outcome: "missing" as const };
					// The apps it approved are disconnected in the same write, whichever way it goes, and an
					// approval in it waiting on its row finds it signed out of.
					await transaction`
					INSERT INTO oauth_sign_outs (session_id, signed_out_at) VALUES (${id}, ${now})
					ON CONFLICT (session_id) DO NOTHING
				`;
					await transaction`
					UPDATE oauth_grants SET ended_at = ${now} WHERE session_id = ${id} AND ended_at IS NULL
				`;
					let rests = await transaction<RestRow[]>`
					SELECT ${transaction.unsafe(REST_COLUMNS)} FROM login_rests
					WHERE session_id = ${id} ORDER BY work, turn_session
				`;
					if (rests.length === 0) {
						await this.#deleteSessions(transaction, [id]);
						return { outcome: "deleted" as const };
					}
					// Signed out of already: it stays as that sign-out kept it.
					if (login.signedOutAt !== null) {
						return {
							outcome: "held" as const,
							rests: rests.map(loginRest),
							signedOutAt: new Date(login.signedOutAt),
						};
					}
					// An earlier release reads only the cookie's columns: it never restores this login.
					await transaction`
					UPDATE web_sessions
					SET signed_out_at = ${now},
						held_secret_hash = secret_hash,
						held_ciphertext = credential_ciphertext,
						held_revision = credential_revision,
						secret_hash = NULL,
						credential_ciphertext = NULL,
						credential_revision = NULL
					WHERE id = ${id}
				`;
					return {
						outcome: "held" as const,
						rests: rests.map(loginRest),
						signedOutAt: new Date(now),
					};
				})),
		deleteForUser: (userId, now, lease, operation = crypto.randomUUID()) =>
			this.#run("sign a person out everywhere", () =>
				this.#sql.begin(async transaction => {
					await this.#signOutLease(transaction, lease);
					// The person's row orders this with an approval of an app for them (OAuthStore.approve).
					await transaction`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
					// Pending until `operation` finishes it: every launch of theirs is refused meanwhile,
					// whatever stops this process before then. The time their last sign-out was finished at
					// is kept, so the next is never given an earlier one.
					await transaction`
					INSERT INTO signed_out_everywhere (user_id, signed_out_at, pending_id)
					SELECT id, ${SIGN_OUT_PENDING}, ${operation}::uuid FROM users WHERE id = ${userId}
					ON CONFLICT (user_id) DO UPDATE SET
						finished_at = CASE WHEN signed_out_everywhere.pending_id IS NULL
							THEN signed_out_everywhere.signed_out_at ELSE signed_out_everywhere.finished_at END,
						signed_out_at = EXCLUDED.signed_out_at,
						pending_id = EXCLUDED.pending_id
				`;
					await transaction`
					UPDATE oauth_grants SET ended_at = ${now} WHERE user_id = ${userId} AND ended_at IS NULL
				`;
					let ids = await transaction<{ id: string }[]>`
					SELECT id FROM web_sessions WHERE user_id = ${userId} ORDER BY id FOR UPDATE
				`;
					if (ids.length) {
						await transaction`
						INSERT INTO oauth_sign_outs (session_id, signed_out_at)
						SELECT id, ${now} FROM web_sessions WHERE id IN ${transaction(ids.map(row => row.id))}
						ON CONFLICT (session_id) DO NOTHING
					`;
					}
					return this.#deleteSessions(transaction, ids.map(row => row.id));
				})),
		finishSignOutEverywhere: (userId, operation, at, lease) =>
			this.#run(
				"finish signing a person out everywhere",
				() =>
					this.#sql.begin(async transaction => {
						await this.#signOutLease(transaction, lease);
						let finished = await transaction`
					UPDATE signed_out_everywhere
					SET signed_out_at = GREATEST(${at}::timestamptz, finished_at), pending_id = NULL,
						finished_at = NULL
					WHERE user_id = ${userId} AND pending_id = ${operation}::uuid
					RETURNING user_id
				`;
						return finished.length > 0;
					}),
			),
		pendingSignOutsEverywhere: () =>
			this.#run("read whose sign-out everywhere is pending", async () => {
				return await this.#sql<{ userId: string; operation: string }[]>`
				SELECT user_id AS "userId", pending_id::text AS operation FROM signed_out_everywhere
				WHERE pending_id IS NOT NULL ORDER BY user_id
			`;
			}),
		signedOutEverywhereAt: userId =>
			this.#run("read when a person was signed out everywhere", async () => {
				let [row] = await this.#sql<{ at: Timestamp; pending: boolean }[]>`
				SELECT signed_out_at AS at, pending_id IS NOT NULL AS pending
				FROM signed_out_everywhere WHERE user_id = ${userId}
			`;
				return !row ? undefined : row.pending ? "pending" : new Date(row.at);
			}),
		signOutStanding: userId =>
			this.#run("read where a person stands against signing out everywhere", async () => {
				let [row] = await this.#sql<
					{ at: Timestamp; pending: boolean; generation: number | string }[]
				>`
				SELECT signed_out_at AS at, pending_id IS NOT NULL AS pending, generation
				FROM signed_out_everywhere WHERE user_id = ${userId}
			`;
				if (!row) return { generation: 0 };
				return {
					at: row.pending ? "pending" as const : new Date(row.at),
					generation: Number(row.generation),
				};
			}),
		deleteExpired: now =>
			this.#run("delete expired login sessions", () =>
				this.#sql.begin(async transaction => {
					await transaction`
					UPDATE agent_state
					SET owner_session_id = NULL, status = 'unavailable', updated_at = ${now}
					WHERE owner_session_id IN (
						SELECT id FROM web_sessions WHERE expires_at <= ${now}
					)
				`;
					let deleted = await transaction<{ id: string }[]>`
					DELETE FROM web_sessions WHERE expires_at <= ${now} RETURNING id
				`;
					return deleted.length;
				})),
		reset: (now, held, ttlMs) =>
			this.#run("reset login sessions and owners", () =>
				this.#sql.begin(async transaction => {
					await this.#assertLease(transaction, held);
					// A document whose Planner hold names a login this reset keeps stays owned by it.
					await transaction`
					UPDATE agent_state
					SET owner_session_id = NULL, status = 'unavailable', updated_at = ${now}
					WHERE owner_session_id IS NOT NULL
						AND NOT EXISTS (
							SELECT 1
							FROM planner_link_holds hold
							JOIN web_sessions kept ON kept.id = hold.owner_session_id
							WHERE hold.channel_id = agent_state.channel_id
								AND hold.owner_session_id = agent_state.owner_session_id
								AND (kept.credential_ciphertext IS NOT NULL OR kept.held_ciphertext IS NOT NULL)
								AND kept.expires_at > ${now}
								AND (kept.signed_out_at IS NULL OR EXISTS (
									SELECT 1 FROM login_rests rest WHERE rest.session_id = kept.id
								))
						)
				`;
					let deleted = await transaction<{ id: string }[]>`
					DELETE FROM web_sessions
					WHERE (credential_ciphertext IS NULL AND held_ciphertext IS NULL)
						OR expires_at <= ${now}
						-- A held login nothing rests on any longer is never restored.
						OR (signed_out_at IS NOT NULL AND NOT EXISTS (
							SELECT 1 FROM login_rests rest WHERE rest.session_id = web_sessions.id
						))
					RETURNING id
					`;
					let [renewed] = await transaction<LeaseRow[]>`
					UPDATE storage_leases
					SET expires_at = clock_timestamp() + (${ttlMs} * interval '1 millisecond')
					WHERE name = ${held.name}
						AND owner = ${held.owner}
						AND fencing = ${held.fencing}
					RETURNING ${transaction.unsafe(LEASE_COLUMNS)}
					`;
					if (!renewed) throw conflict(`storage lease ${held.name} is no longer held`);
					return { deleted: deleted.length, lease: lease(renewed) };
				})),
	};

	readonly navigation: NavigationStore;
	readonly experiments: PostgresExperimentStore;
	readonly jobs: BackgroundJobStore;
	readonly research: ResearchWorkspaceStore;
	readonly images: PostgresImageStore;
	readonly chatAttachments: PostgresChatAttachmentStore;
	readonly chatQueue: PostgresChatQueueStore;
	readonly buildHolds: PostgresBuildHoldStore;
	readonly decisionAnswers: PostgresDecisionAnswerStore;
	readonly decisionInbox: PostgresDecisionInboxStore;
	readonly versions: PostgresDocumentVersionStore;
	readonly machines: PostgresMachineStore;
	readonly pool: PostgresPoolStore;
	readonly plannerHolds: PostgresPlannerLinkHoldStore;
	readonly plannerModelChoices: PostgresPlannerModelChoiceStore;
	readonly plannerCatalogs: PostgresPlannerCatalogStore;
	readonly chatThreads: PostgresChatThreadStore;
	readonly plannerCredentials: PostgresPlannerCredentialStore;
	readonly machineDatabases: PostgresMachineDatabaseStore;
	readonly repositoryLogins: PostgresRepositoryLoginStore;
	readonly credentialForms: PostgresCredentialFormStore;
	readonly revocationsOwed: RevocationOwedStore = {
		due: (now, limit) =>
			this.#run("read owed revocations", async () => {
				let rows = await this.#sql<OwedRow[]>`
					SELECT session_id AS "sessionId", user_id AS "userId", created_at AS "createdAt",
						expires_at AS "expiresAt", secret_hash AS "secretHash", ciphertext, revision, presented,
						ended_at AS "endedAt", attempts
					FROM revocations_owed
					WHERE next_at <= ${now}
					ORDER BY ended_at, session_id
					LIMIT ${limit}
				`;
				return rows.map(owed);
			}),
		get: sessionId =>
			this.#run("read an owed revocation", async () => {
				let [row] = await this.#sql<OwedRow[]>`
					SELECT session_id AS "sessionId", user_id AS "userId", created_at AS "createdAt",
						expires_at AS "expiresAt", secret_hash AS "secretHash", ciphertext, revision, presented,
						ended_at AS "endedAt", attempts
					FROM revocations_owed
					WHERE session_id = ${sessionId}
				`;
				return row && owed(row);
			}),
		present: (sessionId, revision, claim, lease, _now, intent) =>
			this.#run("claim a revocation's refresh token", () =>
				this.#sql.begin(async transaction => {
					await this.#assertLease(transaction, lease);
					let updated = await transaction<{ sessionId: string }[]>`
						UPDATE revocations_owed SET presented = ${claim}, presented_at = clock_timestamp()
						WHERE session_id = ${sessionId} AND revision = ${revision} AND presented IS NULL
						RETURNING session_id AS "sessionId"
					`;
					if (updated.length === 0) return false;
					await intended(transaction, intent);
					return true;
				})),
		unpresent: (sessionId, claim, attempt) =>
			this.#run("clear an owed revocation's claim", () =>
				this.#sql.begin(async transaction => {
					await transaction`
						UPDATE revocations_owed SET presented = NULL, presented_at = NULL
						WHERE session_id = ${sessionId} AND presented = ${claim}
					`;
					await settled(transaction, attempt);
				})),
		restage: (sessionId, claim, credentials, attempt) =>
			this.#run("keep a grant to revoke", () =>
				this.#sql.begin(async transaction => {
					let updated = await transaction<{ sessionId: string }[]>`
						UPDATE revocations_owed
						SET secret_hash = ${credentials.secretHash}, ciphertext = ${credentials.ciphertext},
							revision = ${credentials.revision}, presented = NULL, presented_at = NULL
						WHERE session_id = ${sessionId} AND presented = ${claim}
						RETURNING session_id AS "sessionId"
					`;
					if (updated.length === 0) return false;
					// As `sessions.rotate`: nothing its attempt let go of is kept after.
					if (attempt && !await settledUnmarked(transaction, attempt)) throw new LetGo();
					return true;
				}).catch((err: unknown) => {
					if (err instanceof LetGo) return false;
					throw err;
				})),
		reclaim: (sessionId, revision, from, to, olderThanMs, lease, _now, intent) =>
			this.#run("take over a revocation's claim", () =>
				this.#sql.begin(async transaction => {
					await this.#assertLease(transaction, lease);
					// Its age by the database's clock alone, in the statement that takes it over.
					let updated = await transaction<{ sessionId: string }[]>`
						UPDATE revocations_owed SET presented = ${to}, presented_at = clock_timestamp()
						WHERE session_id = ${sessionId} AND revision = ${revision} AND presented = ${from}
							AND (presented_at IS NULL
								OR presented_at <= clock_timestamp() - make_interval(secs => ${
						olderThanMs / 1_000
					}))
						RETURNING session_id AS "sessionId"
					`;
					if (updated.length === 0) return false;
					await intended(transaction, intent);
					return true;
				})),
		failed: (sessionId, nextAt, lease) =>
			this.#run("put off an owed revocation", () =>
				this.#sql.begin(async transaction => {
					await this.#assertLease(transaction, lease);
					await transaction`
						UPDATE revocations_owed SET attempts = attempts + 1, next_at = ${nextAt}
						WHERE session_id = ${sessionId}
					`;
				})),
		done: (sessionId, covered, lease, attempt) =>
			this.#run("remove an owed revocation", () =>
				this.#sql.begin(async transaction => {
					await this.#assertLease(transaction, lease);
					let deleted = await transaction<{ sessionId: string }[]>`
						DELETE FROM revocations_owed
						WHERE session_id = ${sessionId} AND revision = ${covered.revision}
							AND presented IS NOT DISTINCT FROM ${covered.claim ?? null}
						RETURNING session_id AS "sessionId"
					`;
					await settled(transaction, attempt);
					return deleted.length > 0;
				})),
		count: () =>
			this.#run("count owed revocations", async () => {
				let [row] = await this.#sql<{ count: Integer; oldest: Timestamp | null }[]>`
					SELECT count(*) AS count, min(ended_at) AS oldest FROM revocations_owed
				`;
				return {
					count: integer(row!.count, "owed revocations"),
					...(row!.oldest ? { oldest: date(row!.oldest, "oldest owed revocation") } : {}),
				};
			}),
	};
	readonly aiCredentials: PostgresAiCredentialStore;
	readonly aiPlaceholders: PostgresAiPlaceholderStore;
	readonly copilotAnswers: PostgresCopilotAnswerStore;
	readonly allowedTeams: PostgresAllowedTeamStore;
	readonly githubRefusals: PostgresGitHubRefusalStore;
	readonly documentRefs: PostgresDocumentRefStore;
	readonly aiUsage: PostgresAiUsageStore;
	readonly mcpSessions: PostgresMcpSessionStore;
	readonly oauth: PostgresOAuthStore;
	readonly mcpInvocations: PostgresMcpInvocationStore;
	readonly systemInstructions: PostgresSystemInstructionStore;
	readonly deferredTurns: PostgresDeferredTurnStore;

	readonly channels: ChannelStore = {
		create: input => this.#createChannel(input),
		get: id =>
			this.#run("read channel", async () => {
				let [found] = await this.#sql<ChannelRow[]>`
				SELECT ${this.#sql.unsafe(CHANNEL_COLUMNS)} FROM channels WHERE id = ${id}
			`;
				return found ? channel(found) : undefined;
			}),
		getMany: ids =>
			this.#run("read channels", async () => {
				let found = new Map<string, ChannelRecord>();
				let wanted = [...new Set(ids)];
				if (wanted.length === 0) return found;
				let rows = await this.#sql<ChannelRow[]>`
					SELECT ${
					this.#sql.unsafe(CHANNEL_COLUMNS)
				} FROM channels WHERE id = ANY(${wanted}::text[])
				`;
				for (let row of rows) {
					let record = channel(row);
					found.set(record.id, record);
				}
				return found;
			}),
		children: (parentId, limit) =>
			this.#run("list child channels", async () => {
				let rows = await this.#sql<ChannelRow[]>`
					SELECT ${this.#sql.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					WHERE parent_channel_id = ${parentId} AND archived_at IS NULL
					ORDER BY created_at, id
					LIMIT ${limit}
				`;
				return rows.map(channel);
			}),
		createdFrom: (sourceId, limit) =>
			this.#run("list documents created from a document", async () => {
				let rows = await this.#sql<ChannelRow[]>`
					SELECT ${this.#sql.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					WHERE created_from = ${sourceId} AND archived_at IS NULL
					ORDER BY created_at, id
					LIMIT ${limit}
				`;
				return rows.map(channel);
			}),
		resolve: (repositoryId, slug) =>
			this.#run("resolve channel slug", async () => {
				let [found] = await this.#sql<ChannelRow[]>`
					SELECT ${this.#sql.unsafe(CHANNEL_COLUMNS)}
					FROM channel_slugs
					JOIN channels
						ON channels.id = channel_slugs.channel_id
						AND channels.repository_id = channel_slugs.repository_id
					WHERE channel_slugs.repository_id = ${repositoryId}
						AND channel_slugs.slug = ${slug}
				`;
				return found ? channel(found) : undefined;
			}),
		earlierSlugs: id =>
			this.#run("list earlier channel slugs", async () => {
				let rows = await this.#sql<{ slug: string }[]>`
					SELECT slug FROM channel_slugs
					WHERE channel_id = ${id} AND NOT canonical
					ORDER BY created_at DESC, slug
				`;
				return rows.map(row => row.slug);
			}),
		rename: input => this.#renameChannel(input),
		setFullWidth: input => this.#setChannelWidth(input),
		setNeeds: input => this.#setChannelNeeds(input),
		fixOs: input => this.#fixChannelOs(input),
		markPlannerReset: (id, now) => this.#markPlannerReset(id, now),
		plannerReset: id => this.#plannerReset(id),
		archive: input =>
			this.#setChannelArchived(input, true, input.lease).finally(() => this.#aiCutoffs.cut()),
		restore: input => this.#setChannelArchived(input, false),
		delete: input => this.#deleteChannel(input).finally(() => this.#aiCutoffs.cut()),
		publishDescription: input => this.#publishChannelDescription(input),
		list: (repositoryId, limit, after, query, includeArchived) =>
			this.#listChannels(repositoryId, limit, after, query, includeArchived),
		scan: (repositoryId, limit, after, includeArchived) =>
			this.#scanChannels(repositoryId, limit, after, includeArchived),
		unansweredDecisions: repositoryId => this.#unansweredDecisions(repositoryId),
		building: () =>
			this.#run("find the documents with a build still going", async () => {
				// A sidecar is JSON text kept as a jsonb string: read as text once, without escaping it
				// again, and parsed only where it names builds.
				let rows = await this.#sql<{ id: string; machineId: string | null }[]>`
					SELECT channels.id, latest ->> 'machineId' AS "machineId"
					FROM channels
					JOIN channel_state ON channel_state.channel_id = channels.id
					CROSS JOIN LATERAL (
						SELECT channel_state.sidecar #>> '{}' AS text OFFSET 0
					) AS raw
					CROSS JOIN LATERAL (
						SELECT CASE WHEN raw.text LIKE '%"builds"%' THEN raw.text::jsonb -> 'builds' END
							AS builds
						OFFSET 0
					) AS parsed
					CROSS JOIN LATERAL (
						SELECT CASE WHEN jsonb_typeof(parsed.builds) = 'array' THEN parsed.builds -> -1 END
							AS latest
						OFFSET 0
					) AS last
					WHERE channels.parent_channel_id IS NULL
						AND latest ->> 'state' IN ('queued', 'starting', 'running')
					ORDER BY channels.id
				`;
				return rows.map(row => ({
					id: row.id,
					...(row.machineId === null ? {} : { machineId: row.machineId }),
				}));
			}),
		recentActive: (limit, since) =>
			this.#run("list recently active channels", async () => {
				let count = Math.max(1, Math.min(Math.floor(limit), 500));
				// Skip-scan across distinct active repositories on partial index
				// `channels_repository_active_listing (repository_id, updated_at DESC, id ASC)
				// WHERE archived_at IS NULL` so standby polling never seq-scans old or archived rows.
				let rows = await this.#sql<{ id: string }[]>`
					WITH RECURSIVE repos AS (
						(
							SELECT repository_id FROM channels
							WHERE archived_at IS NULL
							ORDER BY repository_id ASC, updated_at DESC
							LIMIT 1
						)
						UNION ALL
						SELECT next_repo.repository_id
						FROM repos
						CROSS JOIN LATERAL (
							SELECT repository_id FROM channels
							WHERE archived_at IS NULL AND repository_id > repos.repository_id
							ORDER BY repository_id ASC, updated_at DESC
							LIMIT 1
						) AS next_repo
					)
					SELECT recent.id
					FROM repos
					CROSS JOIN LATERAL (
						SELECT id, updated_at FROM channels
						WHERE archived_at IS NULL
							AND repository_id = repos.repository_id
							AND updated_at >= ${since}
						ORDER BY updated_at DESC, id ASC
						LIMIT ${count}
					) AS recent
					ORDER BY recent.updated_at DESC, recent.id ASC
					LIMIT ${count}
				`;
				return rows.map(row => row.id);
			}),
		unansweredDecisionCounts: (repositoryId, channelIds) =>
			this.#unansweredDecisionCounts(repositoryId, channelIds),
		claimAgentOwner: (channelId, sessionId, now) =>
			this.#claimAgentOwner(channelId, sessionId, now),
		clearAgentOwner: (channelId, expectedSessionId, expectedGeneration, now) =>
			this.#clearAgentOwner(channelId, expectedSessionId, expectedGeneration, now),
		updateAgentContext: input => this.#updateAgentContext(input),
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

	readonly leases: LeaseStore = {
		peek: name => this.#peek(name),
		acquire: (name, owner, ttlMs) => this.#acquire(name, owner, ttlMs),
		renew: (held, ttlMs) => this.#renew(held, ttlMs),
		release: held => this.#release(held),
		watch: (name, onRelease, signal, onDrop) => this.#watchLease(name, onRelease, signal, onDrop),
	};

	async migrate(): Promise<void> {
		await this.#run("migrate storage", async () => {
			await this.#sql.connect();
			await migrate(this.#sql);
		});
	}

	async now(): Promise<Date> {
		return this.#run("read the database's clock", async () => {
			let [row] = await this.#sql<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
			let now = new Date(row!.now);
			latestNow = Math.max(latestNow, now.getTime());
			return now;
		});
	}

	latestNow(): Date | undefined {
		return latestNow ? new Date(latestNow) : undefined;
	}

	async health(): Promise<void> {
		await this.#run("check storage", async () => {
			// Each step gives up after 5 s without an answer, so a database that takes a connection, or a
			// query, and never answers can't hold the start: a start that waits for the database asks again.
			let answered = async <T>(step: PromiseLike<T>): Promise<T> => {
				let timer: ReturnType<typeof setTimeout> | undefined;
				let silent = new Promise<never>((_, reject) => {
					timer = setTimeout(
						() =>
							reject(
								new StorageUnreachable("cannot check storage", "no answer within 5 s", undefined),
							),
						HEALTH_ANSWER_MS,
					);
				});
				try {
					return await Promise.race([step, silent]);
				} finally {
					clearTimeout(timer);
				}
			};
			// On a connection of its own, not the pool's, that gives up after 3 s to connect rather than 10 s:
			// a start that waits for the database asks again sooner, and a check given up on leaves nothing
			// behind on the pool. The database ends each of its statements after a little longer, so one that
			// waits on a lock doesn't outlive the check either; the client's limit comes first, so the start
			// always hears that it can't reach the database.
			let probe = new SQL(this.#url, {
				connectionTimeout: 3,
				idleTimeout: 1,
				max: 1,
				connection: poolTagged(this.#url),
			});
			try {
				await answered(
					probe`SELECT set_config('statement_timeout', ${String(HEALTH_ANSWER_MS + 1_000)}, false)`,
				);
				await answered(verifyMigrations(probe));
			} finally {
				await probe.close(FORCE_CLOSE).catch(() => {});
			}
		});
	}

	async close(): Promise<void> {
		let watchers = [...this.#leaseWatchers];
		this.#leaseWatchers.clear();
		await Promise.all([
			...watchers.map(stop => stop().catch(() => {})),
			this.#sql.close({ timeout: 5 }),
			this.#renewal.sql.close({ timeout: 5 }),
		]);
	}

	detached(): { storage: PostgresStorage; recycle(): Promise<void> } {
		let storage = new PostgresStorage(this.#url, { connections: DETACHED_CONNECTIONS });
		return { storage, recycle: () => storage.#pool.recycle() };
	}

	async #run<T>(action: string, execute: () => Promise<T>): Promise<T> {
		try {
			return await execute();
		} catch (err) {
			if (err instanceof StorageError) throw err;
			let code = postgresCode(err);
			if (code === "23505") throw conflict(`${action} conflicts with an existing record`);
			if (code === "23503") throw missing(`${action} refers to a missing record`);
			if (code === "CF001") {
				throw new CredentialFormFenced(
					`cannot ${action}: the form it was sealed under is being retired`,
					{ cause: err },
				);
			}
			let lost = connectionLost(err);
			if (lost) throw new StorageUnreachable(`cannot ${action}`, lost, err);
			let refused = code === undefined ? undefined : SIGN_IN_REFUSED.get(code);
			if (refused) throw unavailable(`cannot ${action}: ${refused} (${code})`, err);
			throw unavailable(`cannot ${action}`, err);
		}
	}

	#createChannel(input: CreateChannel): Promise<ChannelRecord> {
		return this.#run(
			"create channel",
			() => this.#sql.begin(transaction => this.#createChannelInTransaction(transaction, input)),
		);
	}

	async #createChannelInTransaction(
		transaction: TransactionSQL,
		input: CreateChannel,
	): Promise<ChannelRecord> {
		if (input.modelChoice) {
			await this.#assertLease(transaction, input.modelChoice.lease).catch((err: unknown) => {
				throw unavailable("a document's model choice needs the writer lease", err);
			});
		}
		await this.#lockChannelTitles(transaction, input.repositoryId);
		if (input.parentChannelId !== undefined) {
			if (input.parentChannelId.length === 0) throw missing("parent channel id is required");
			let [parent] = await transaction<{
				parentChannelId: string | null;
				repositoryId: string;
			}[]>`
				SELECT
					parent_channel_id AS "parentChannelId",
					repository_id AS "repositoryId"
				FROM channels
				WHERE id = ${input.parentChannelId}
				FOR KEY SHARE
			`;
			if (!parent) throw missing(`channel ${input.parentChannelId} does not exist`);
			if (parent.repositoryId !== input.repositoryId) {
				throw conflict(`channel ${input.id} must share its parent's repository`);
			}
			if (parent.parentChannelId !== null) {
				throw conflict(`channel ${input.parentChannelId} cannot parent another child`);
			}
		}
		if (input.createdFrom !== undefined) {
			let [source] = await transaction<{
				parentChannelId: string | null;
				repositoryId: string;
			}[]>`
				SELECT
					parent_channel_id AS "parentChannelId",
					repository_id AS "repositoryId"
				FROM channels
				WHERE id = ${input.createdFrom}
				FOR KEY SHARE
			`;
			if (!source) throw missing(`channel ${input.createdFrom} does not exist`);
			if (source.repositoryId !== input.repositoryId || source.parentChannelId !== null) {
				throw conflict(`channel ${input.id} must be created from a document of its repository`);
			}
		}
		let [saved] = await transaction<ChannelRow[]>`
			INSERT INTO channels (
				id, repository_id, repository_owner, repository_name, parent_channel_id, created_from,
				title, created_by, revision, next_sequence, created_at, updated_at, needs, os_fixed
			) VALUES (
				${input.id}, ${input.repositoryId}, ${input.repositoryOwner},
				${input.repositoryName}, ${input.parentChannelId ?? null}, ${input.createdFrom ?? null},
				${input.title},
				${input.createdBy}, 0, 1,
				${input.now}, ${input.now}, ${input.needs ?? []}::text[], ${input.osFixed ?? false}
			)
			RETURNING ${transaction.unsafe(CHANNEL_RETURNING)}
		`;
		if (!saved) throw corrupt("creating a channel returned no record");
		let slug = await this.#reserveSlug(
			transaction,
			input.repositoryId,
			input.id,
			input.title,
			input.now,
		);
		await transaction`
			INSERT INTO channel_state (
				channel_id, sidecar, unanswered_decisions, open_cards, open_cards_revision,
				history_revision
			)
			VALUES (
				${input.id},
				${
			input.initial
				? storedSidecar(input.initial.sidecar, transcriptRows(input.initial.sidecar))
				: "null"
		}::jsonb,
				${sidecarUnansweredDecisions(input.initial?.sidecar)},
				${JSON.stringify(sidecarOpenCards(input.initial?.sidecar))}::text::jsonb,
				0,
				0
			)
		`;
		await writeHistory(transaction, input.id, historyRows(input.initial?.sidecar));
		await writeTranscript(transaction, input.id, transcriptRows(input.initial?.sidecar), 0);
		if (input.initial) {
			await transaction`
				INSERT INTO channel_snapshots (
					channel_id, generation, revision, through_sequence, epoch, source,
					source_hash, document, sidecar, created_at
				) VALUES (
					${input.id}, ${input.initial.generation}, 0, 0, ${input.initial.epoch},
					${input.initial.source}, ${input.initial.sourceHash},
					${input.initial.document}, ${JSON.stringify(input.initial.sidecar)}::jsonb,
					${input.now}
				)
			`;
		}
		let chosen = input.modelChoice?.choice;
		if (chosen && (chosen.model !== undefined || chosen.thinkingLevel !== undefined)) {
			await transaction`
				INSERT INTO planner_model_choices (
					channel_id, model, model_name, thinking_level, user_id, updated_at, fencing
				) VALUES (
					${input.id}, ${chosen.model ?? null}, ${chosen.modelName ?? null},
					${chosen.thinkingLevel ?? null}, ${chosen.userId}, ${chosen.updatedAt},
					${input.modelChoice!.lease.fencing}
				)
			`;
		}
		return channel({ ...saved, slug });
	}

	async #lockChannelTitles(transaction: TransactionSQL, repositoryId: string): Promise<void> {
		await transaction`
			SELECT pg_advisory_xact_lock(2043237434, hashtext(${repositoryId}))
		`;
	}

	#renameChannel(input: RenameChannel): Promise<RenameResult> {
		return this.#run("rename channel", () =>
			this.#sql.begin(async transaction => {
				let [current] = await transaction<ChannelRow[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					WHERE id = ${input.id}
					FOR UPDATE
				`;
				if (!current) throw missing(`channel ${input.id} does not exist`);
				let existing = channel(current);
				if (existing.archivedAt) throw conflict(`channel ${input.id} is archived`);
				if (existing.title === input.title) {
					return { channel: existing, changed: false };
				}
				await this.#lockChannelTitles(transaction, existing.repositoryId);
				let updatedAt = input.now > existing.updatedAt
					? input.now
					: new Date(existing.updatedAt.getTime() + 1);
				let [saved] = await transaction<ChannelRow[]>`
					UPDATE channels
					SET title = ${input.title}, updated_at = ${updatedAt}
					WHERE id = ${input.id}
					RETURNING ${transaction.unsafe(CHANNEL_RETURNING)}
				`;
				if (!saved) throw corrupt("renaming a channel returned no record");
				let slug = await this.#reserveSlug(
					transaction,
					existing.repositoryId,
					existing.id,
					input.title,
					input.now,
				);
				return { channel: channel({ ...saved, slug }), changed: true };
			}));
	}

	#setChannelWidth(input: ChannelWidthInput): Promise<RenameResult> {
		return this.#run("set channel width", () =>
			this.#sql.begin(async transaction => {
				let [current] = await transaction<ChannelRow[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					WHERE id = ${input.id}
					FOR UPDATE
				`;
				if (!current) throw missing(`channel ${input.id} does not exist`);
				let existing = channel(current);
				if (existing.archivedAt) throw conflict(`channel ${input.id} is archived`);
				if (!!existing.fullWidth === input.fullWidth) return { channel: existing, changed: false };
				let updatedAt = input.now > existing.updatedAt
					? input.now
					: new Date(existing.updatedAt.getTime() + 1);
				let [saved] = await transaction<ChannelRow[]>`
					UPDATE channels
					SET full_width = ${input.fullWidth}, updated_at = ${updatedAt}
					WHERE id = ${input.id}
					RETURNING ${transaction.unsafe(CHANNEL_RETURNING)}
				`;
				if (!saved) throw corrupt("setting a channel's width returned no record");
				return { channel: channel({ ...saved, slug: existing.slug }), changed: true };
			}));
	}

	#setChannelNeeds(input: ChannelNeedsInput): Promise<ChannelNeedsResult> {
		return this.#run("set channel needs", () =>
			this.#sql.begin(async transaction => {
				let [current] = await transaction<ChannelRow[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					WHERE id = ${input.id}
					FOR UPDATE
				`;
				if (!current) throw missing(`channel ${input.id} does not exist`);
				let existing = channel(current);
				if (existing.archivedAt) throw conflict(`channel ${input.id} is archived`);
				if ((existing.needs ?? []).join(",") === input.needs.join(",")) {
					return { channel: existing, changed: false };
				}
				if (existing.osFixed && changesOs(existing, input.needs)) {
					return { channel: existing, changed: false, refused: "os-fixed" as const };
				}
				let [saved] = await transaction<ChannelRow[]>`
					UPDATE channels SET needs = ${input.needs}::text[]
					WHERE id = ${input.id}
					RETURNING ${transaction.unsafe(CHANNEL_RETURNING)}
				`;
				if (!saved) throw corrupt("setting a channel's needs returned no record");
				return { channel: channel({ ...saved, slug: existing.slug }), changed: true };
			}));
	}

	#fixChannelOs(input: FixChannelOsInput): Promise<RenameResult> {
		return this.#run("fix channel os", () =>
			this.#sql.begin(async transaction => {
				let [current] = await transaction<ChannelRow[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					WHERE id = ${input.id}
					FOR UPDATE
				`;
				if (!current) throw missing(`channel ${input.id} does not exist`);
				let existing = channel(current);
				if (existing.osFixed) return { channel: existing, changed: false };
				let [saved] = await transaction<ChannelRow[]>`
					UPDATE channels
					SET needs = ${fixedOsNeeds(existing.needs, input.fallback)}::text[], os_fixed = true
					WHERE id = ${input.id}
					RETURNING ${transaction.unsafe(CHANNEL_RETURNING)}
				`;
				if (!saved) throw corrupt("fixing a channel's OS returned no record");
				return { channel: channel({ ...saved, slug: existing.slug }), changed: true };
			}));
	}

	#markPlannerReset(id: string, now: Date): Promise<void> {
		return this.#run("mark planner reset", async () => {
			let [saved] = await this.#sql<{ id: string }[]>`
				UPDATE channels
				SET planner_reset_at = GREATEST(${now}, planner_reset_at + interval '1 millisecond')
				WHERE id = ${id}
				RETURNING id
			`;
			if (!saved) throw missing(`channel ${id} does not exist`);
		});
	}

	#plannerReset(id: string): Promise<Date | undefined> {
		return this.#run("read planner reset", async () => {
			let [row] = await this.#sql<{ at: Date | null }[]>`
				SELECT planner_reset_at AS at FROM channels WHERE id = ${id}
			`;
			return row?.at ?? undefined;
		});
	}

	#setChannelArchived(
		input: ChannelArchiveInput,
		archived: boolean,
		lease?: Lease,
	): Promise<ChannelArchiveResult> {
		return this.#run(
			archived ? "archive channel" : "restore channel",
			() =>
				this.#sql.begin(async transaction => {
					// An archive ends AI authority, which only the writer lease's holder counts.
					if (lease) await this.#assertLease(transaction, lease);
					let [current] = await transaction<ChannelRow[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					WHERE id = ${input.id}
					FOR UPDATE
				`;
					if (!current) throw missing(`channel ${input.id} does not exist`);
					let existing = channel(current);
					if ((existing.archivedAt !== undefined) === archived) {
						let [snapshotRow] = await transaction<{ epoch: string }[]>`
							SELECT epoch
							FROM channel_snapshots
							WHERE channel_id = ${input.id}
						`;
						let epoch = snapshotRow?.epoch;
						if (epoch === undefined) {
							let [latestUpdate] = await transaction<{ epoch: string }[]>`
								SELECT epoch
								FROM channel_updates
								WHERE channel_id = ${input.id}
								ORDER BY sequence DESC
								LIMIT 1
							`;
							epoch = latestUpdate?.epoch;
						}
						return { channel: existing, changed: false, ...(epoch ? { epoch } : {}) };
					}
					let updatedAt = input.now > existing.updatedAt
						? input.now
						: new Date(existing.updatedAt.getTime() + 1);
					let archivedAt = archived ? updatedAt : null;
					let [saved] = await transaction<ChannelRow[]>`
					UPDATE channels
					SET archived_at = ${archivedAt}, updated_at = ${updatedAt},
						archive_generation = archive_generation + ${archived ? 1 : 0}
					WHERE id = ${input.id}
					RETURNING ${transaction.unsafe(CHANNEL_RETURNING)}
				`;
					if (!saved) throw corrupt("changing channel archival returned no record");
					if (archived) {
						await transaction`DELETE FROM ai_placeholders WHERE channel_id = ${input.id}`;
						await transaction`
							DELETE FROM planner_system_instructions
							WHERE channel_id = ${input.id} OR focus_id = ${input.id}
						`;
					}
					// Atomically rotate the persisted collaboration epoch on archive/restore so any
					// disconnected client holding an earlier epoch resets its outbox on reopen.
					let epoch = ulid();
					await transaction`
						UPDATE channel_snapshots
						SET epoch = ${epoch}
						WHERE channel_id = ${input.id}
					`;
					await transaction`
						UPDATE channel_updates
						SET epoch = ${epoch}
						WHERE channel_id = ${input.id}
					`;
					return { channel: channel({ ...saved, slug: existing.slug }), changed: true, epoch };
				}),
		);
	}

	#deleteChannel(input: ChannelDelete): Promise<ChannelRecord[]> {
		return this.#run("delete channel", () =>
			this.#sql.begin(async transaction => {
				// Deleting ends AI authority, which only the writer lease's holder counts.
				await this.#assertLease(transaction, input.lease);
				let [current] = await transaction<ChannelRow[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					WHERE id = ${input.id}
					FOR UPDATE
				`;
				if (!current) return [];
				let document = channel(current);
				if (document.parentChannelId) {
					throw conflict(`channel ${input.id} is a child, deleted only with its parent`);
				}
				// A child can't be published under a parent locked here, so these are all of them.
				let children = (await transaction<ChannelRow[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					WHERE parent_channel_id = ${input.id}
					ORDER BY created_at, id
					FOR UPDATE
				`).map(channel);
				let ids = [document.id, ...children.map(child => child.id)];
				// What links a child restricts its deletion: the research requests and investigations
				// that published it, all the document's own, go first. The rest cascades.
				await transaction`
					DELETE FROM research_workspaces
					WHERE channel_id = ANY(${ids}) OR published_channel_id = ANY(${ids})
				`;
				await transaction`
					DELETE FROM experiments
					WHERE channel_id = ANY(${ids}) OR child_channel_id = ANY(${ids})
				`;
				if (children.length) {
					await transaction`DELETE FROM channels WHERE parent_channel_id = ${input.id}`;
				}
				let deleted = await transaction<{ id: string }[]>`
					DELETE FROM channels WHERE id = ${input.id} RETURNING id
				`;
				if (deleted.length !== 1) throw corrupt("deleting a channel returned no record");
				return [document, ...children];
			}));
	}

	#publishChannelDescription(
		input: PublishChannelDescription,
	): Promise<PublishChannelDescriptionResult> {
		return this.#run("publish channel description", () =>
			this.#sql.begin(async transaction => {
				await this.#assertLease(transaction, input.lease);
				let [current] = await transaction<ChannelRow[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					WHERE id = ${input.channelId}
					FOR UPDATE
				`;
				if (!current) throw missing(`channel ${input.channelId} does not exist`);
				let existing = channel(current);
				if (
					existing.description?.jobId === input.jobId
					|| existing.description && existing.description.planRevision >= input.planRevision
				) return { channel: existing, changed: false };

				let [saved] = await transaction<ChannelRow[]>`
					UPDATE channels
					SET generated_description = ${input.description},
						generated_description_revision = generated_description_revision + 1,
						generated_description_plan_revision = ${input.planRevision},
						generated_description_source_hash = ${input.sourceHash},
						generated_description_generator_version = ${input.generatorVersion},
						generated_description_job_id = ${input.jobId},
						generated_description_updated_at = ${input.now}
					WHERE id = ${input.channelId}
					RETURNING ${transaction.unsafe(CHANNEL_RETURNING)}
				`;
				if (!saved) throw corrupt("publishing a channel description returned no record");
				return {
					channel: channel({ ...saved, slug: existing.slug }),
					changed: true,
				};
			}));
	}

	async #reserveSlug(
		transaction: TransactionSQL,
		repositoryId: string,
		channelId: string,
		title: string,
		now: Date,
	): Promise<string> {
		let base = documentSlug(title);
		for (let index = 1;; index++) {
			let candidate = documentSlugCandidate(base, index);
			let [inserted] = await transaction<{ channelId: string }[]>`
				INSERT INTO channel_slugs (
					repository_id, slug, channel_id, canonical, created_at
				) VALUES (${repositoryId}, ${candidate}, ${channelId}, false, ${now})
				ON CONFLICT DO NOTHING
				RETURNING channel_id AS "channelId"
			`;
			if (!inserted) {
				let [existing] = await transaction<{ channelId: string }[]>`
					SELECT channel_id AS "channelId"
					FROM channel_slugs
					WHERE repository_id = ${repositoryId} AND slug = ${candidate}
				`;
				if (existing?.channelId !== channelId) continue;
			}

			await transaction`
				UPDATE channel_slugs SET canonical = false
				WHERE channel_id = ${channelId} AND canonical
			`;
			let [promoted] = await transaction<{ slug: string }[]>`
				UPDATE channel_slugs SET canonical = true
				WHERE repository_id = ${repositoryId}
					AND slug = ${candidate}
					AND channel_id = ${channelId}
				RETURNING slug
			`;
			if (!promoted) throw corrupt(`could not reserve a slug for channel ${channelId}`);
			return promoted.slug;
		}
	}

	#listChannels(
		repositoryId: string,
		limit: number,
		after?: ChannelCursor,
		query?: string,
		includeArchived = false,
	): Promise<ChannelPage> {
		return this.#run("list channels", async () => {
			let count = Math.min(100, Math.max(1, limit));
			let pattern = query ? titlePattern(query) : "";
			let rows = after
				? await this.#sql<ChannelRow[]>`
					SELECT ${this.#sql.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					LEFT JOIN channels AS parent_channels
						ON parent_channels.id = channels.parent_channel_id
					WHERE channels.repository_id = ${repositoryId}
						AND (
							channels.parent_channel_id IS NULL
							OR (
								parent_channels.repository_id = channels.repository_id
								AND parent_channels.parent_channel_id IS NULL
							)
						)
						AND (
							${includeArchived}
							OR (
								channels.parent_channel_id IS NULL
								AND channels.archived_at IS NULL
							)
							OR (
								channels.parent_channel_id IS NOT NULL
								AND parent_channels.archived_at IS NULL
							)
						)
						AND (
							${!query}
							OR channels.title ILIKE ${pattern} ESCAPE '\\'
							OR channels.generated_description ILIKE ${pattern} ESCAPE '\\'
						)
						AND (
							channels.updated_at < ${after.updatedAt}
							OR (
								channels.updated_at = ${after.updatedAt}
								AND channels.id > ${after.id}
							)
						)
					ORDER BY channels.updated_at DESC, channels.id ASC
					LIMIT ${count + 1}
				`
				: await this.#sql<ChannelRow[]>`
					SELECT ${this.#sql.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					LEFT JOIN channels AS parent_channels
						ON parent_channels.id = channels.parent_channel_id
					WHERE channels.repository_id = ${repositoryId}
						AND (
							channels.parent_channel_id IS NULL
							OR (
								parent_channels.repository_id = channels.repository_id
								AND parent_channels.parent_channel_id IS NULL
							)
						)
						AND (
							${includeArchived}
							OR (
								channels.parent_channel_id IS NULL
								AND channels.archived_at IS NULL
							)
							OR (
								channels.parent_channel_id IS NOT NULL
								AND parent_channels.archived_at IS NULL
							)
						)
						AND (
							${!query}
							OR channels.title ILIKE ${pattern} ESCAPE '\\'
							OR channels.generated_description ILIKE ${pattern} ESCAPE '\\'
						)
					ORDER BY channels.updated_at DESC, channels.id ASC
					LIMIT ${count + 1}
				`;
			let more = rows.length > count;
			let page = rows.slice(0, count).map(channel);
			let last = page.at(-1);
			return {
				channels: page,
				next: more && last ? { updatedAt: last.updatedAt, id: last.id } : undefined,
			};
		});
	}

	#unansweredDecisions(repositoryId: string): Promise<number> {
		return this.#run("count unanswered decisions", async () => {
			let [row] = await this.#sql<{ total: Integer }[]>`
				SELECT coalesce(sum(channel_state.unanswered_decisions), 0)::bigint AS total
				FROM channels
				JOIN channel_state ON channel_state.channel_id = channels.id
				LEFT JOIN channels AS parent_channels
					ON parent_channels.id = channels.parent_channel_id
				WHERE channels.repository_id = ${repositoryId}
					AND (
						(channels.parent_channel_id IS NULL AND channels.archived_at IS NULL)
						OR (
							parent_channels.repository_id = channels.repository_id
							AND parent_channels.parent_channel_id IS NULL
							AND parent_channels.archived_at IS NULL
						)
					)
			`;
			return integer(row?.total ?? 0, "unanswered decision total");
		});
	}

	#unansweredDecisionCounts(
		repositoryId: string,
		channelIds: string[],
	): Promise<ChannelDecisionCount[]> {
		if (channelIds.length === 0) return Promise.resolve([]);
		return this.#run("read unanswered decision counts", async () => {
			let rows = await this.#sql<
				{ channelId: string; revision: Integer; unansweredDecisions: Integer }[]
			>`
				SELECT
					channels.id AS "channelId",
					channels.revision,
					coalesce(channel_state.unanswered_decisions, 0) AS "unansweredDecisions"
				FROM channels
				LEFT JOIN channel_state ON channel_state.channel_id = channels.id
				WHERE channels.repository_id = ${repositoryId}
					AND channels.id IN ${this.#sql(channelIds)}
			`;
			return rows.map(row => ({
				channelId: row.channelId,
				revision: integer(row.revision, "channel revision"),
				unansweredDecisions: integer(row.unansweredDecisions, "channel unanswered decisions"),
			}));
		});
	}

	#scanChannels(
		repositoryId: string,
		limit: number,
		after?: ChannelScanCursor,
		includeArchived = false,
	): Promise<ChannelScanPage> {
		return this.#run("scan channels", async () => {
			let count = Math.min(100, Math.max(1, limit));
			let rows = after
				? await this.#sql<ChannelRow[]>`
					SELECT ${this.#sql.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					WHERE repository_id = ${repositoryId}
						AND (${includeArchived} OR archived_at IS NULL)
						AND (
							created_at < ${after.createdAt}
							OR (created_at = ${after.createdAt} AND id > ${after.id})
						)
					ORDER BY created_at DESC, id ASC
					LIMIT ${count + 1}
				`
				: await this.#sql<ChannelRow[]>`
					SELECT ${this.#sql.unsafe(CHANNEL_COLUMNS)}
					FROM channels
					WHERE repository_id = ${repositoryId}
						AND (${includeArchived} OR archived_at IS NULL)
					ORDER BY created_at DESC, id ASC
					LIMIT ${count + 1}
				`;
			let more = rows.length > count;
			let page = rows.slice(0, count).map(channel);
			let last = page.at(-1);
			return {
				channels: page,
				next: more && last ? { createdAt: last.createdAt, id: last.id } : undefined,
			};
		});
	}

	#claimAgentOwner(channelId: string, sessionId: string, now: Date): Promise<AgentState> {
		return this.#run("claim agent owner", () =>
			this.#sql.begin(async transaction => {
				let [active] = await transaction<{ id: string }[]>`
				SELECT id FROM web_sessions WHERE id = ${sessionId} AND expires_at > ${now}
			`;
				if (!active) throw missing(`session ${sessionId} is not active`);

				await transaction`
				UPDATE agent_state
				SET owner_session_id = NULL, status = 'unavailable', updated_at = ${now}
				WHERE channel_id = ${channelId}
					AND owner_session_id IN (
						SELECT id FROM web_sessions WHERE expires_at <= ${now}
					)
			`;
				let [claimed] = await transaction<AgentRow[]>`
				INSERT INTO agent_state (
					channel_id, owner_session_id, generation, summary,
					transcript_cursor, status, updated_at
				) VALUES (${channelId}, ${sessionId}, 1, '', 0, 'ready', ${now})
				ON CONFLICT (channel_id) DO UPDATE SET
					owner_session_id = EXCLUDED.owner_session_id,
					generation = agent_state.generation + 1,
					status = 'ready',
					updated_at = EXCLUDED.updated_at
				WHERE agent_state.owner_session_id IS NULL
				RETURNING ${transaction.unsafe(AGENT_COLUMNS)}
			`;
				if (claimed) return agent(claimed);
				let [existing] = await transaction<AgentRow[]>`
				SELECT ${transaction.unsafe(AGENT_COLUMNS)}
				FROM agent_state WHERE channel_id = ${channelId}
			`;
				if (!existing) throw corrupt("claiming an agent owner returned no record");
				return agent(existing);
			}));
	}

	#clearAgentOwner(
		channelId: string,
		expectedSessionId: string,
		expectedGeneration: number,
		now: Date,
	): Promise<boolean> {
		return this.#run("clear agent owner", async () => {
			let changed = await this.#sql<{ channelId: string }[]>`
				UPDATE agent_state
				SET owner_session_id = NULL, status = 'unavailable', updated_at = ${now}
				WHERE channel_id = ${channelId}
					AND owner_session_id = ${expectedSessionId}
					AND generation = ${expectedGeneration}
				RETURNING channel_id AS "channelId"
			`;
			return changed.length > 0;
		});
	}

	#readAgent(channelId: string, now: Date): Promise<ChannelAgent | undefined> {
		return this.#run(
			"read agent owner",
			() =>
				this.#sql.begin("isolation level repeatable read read only", async transaction => {
					let [channelRow] = await transaction<ChannelRow[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)} FROM channels WHERE id = ${channelId}
				`;
					if (!channelRow) return undefined;
					let [agentRow] = await transaction<AgentRow[]>`
					SELECT ${transaction.unsafe(AGENT_COLUMNS)}
					FROM agent_state WHERE channel_id = ${channelId}
				`;
					let storedAgent = agentRow ? agent(agentRow) : undefined;
					if (storedAgent?.ownerSessionId) {
						let [active] = await transaction<{ id: string }[]>`
						SELECT id FROM web_sessions
						WHERE id = ${storedAgent.ownerSessionId} AND expires_at > ${now}
					`;
						if (!active) {
							storedAgent = { ...storedAgent, ownerSessionId: undefined, status: "unavailable" };
						}
					}
					return { channel: channel(channelRow), agent: storedAgent };
				}),
		);
	}

	#updateAgentContext(input: UpdateAgentContext): Promise<AgentState> {
		return this.#run("update agent context", async () => {
			let [saved] = await this.#sql<AgentRow[]>`
				UPDATE agent_state
				SET summary = ${input.summary},
					transcript_cursor = ${input.transcriptCursor},
					status = ${input.status},
					updated_at = ${input.now}
				WHERE channel_id = ${input.channelId}
					AND owner_session_id = ${input.ownerSessionId}
					AND generation = ${input.generation}
					AND EXISTS (
						SELECT 1 FROM web_sessions
						WHERE id = ${input.ownerSessionId} AND expires_at > ${input.now}
					)
				RETURNING ${this.#sql.unsafe(AGENT_COLUMNS)}
			`;
			if (!saved) throw conflict(`agent owner changed for channel ${input.channelId}`);
			return agent(saved);
		});
	}

	async #readSidecarInTx(
		transaction: TransactionSQL,
		channelId: string,
		channelRevision: number,
		lean: boolean,
	): Promise<{ sidecar: JsonValue; transcriptRows: boolean; threadsCurrent: boolean }> {
		let [rows] = await transaction<
			{
				core: unknown;
				revision: Integer | null;
				threads: Integer | null;
				plan: Integer | null;
				seq: Integer | null;
			}[]
		>`
			SELECT sidecar_core AS core, transcript_revision AS revision,
				threads_revision AS threads, plan_revision AS plan, document_seq AS seq
			FROM channel_state WHERE channel_id = ${channelId}
		`;
		if (!rows) throw corrupt(`channel ${channelId} has no sidecar state`);
		// The transcript's rows, where they are true at the channel's revision, stand for the
		// sidecar's copy, which a lean load then does not read.
		let current = rows.core !== null && rows.revision !== null
			&& integer(rows.revision, "transcript revision") === channelRevision;
		let transcriptRows = lean && current;
		let sidecar: JsonValue;
		if (transcriptRows) sidecar = json(rows.core, "channel sidecar core");
		// A whole load reads the transcript from the rows that hold it.
		else if (current) {
			sidecar = {
				...json(rows.core, "channel sidecar core") as Record<string, JsonValue>,
				transcript: await readTranscript(transaction, channelId),
			};
		} else {
			let [state] = await transaction<{ sidecar: unknown }[]>`
				SELECT sidecar FROM channel_state WHERE channel_id = ${channelId}
			`;
			sidecar = json(state!.sidecar, "channel sidecar");
		}
		// The threads' rows and the counters, where true at the channel's revision, stand for
		// the sidecar's own, which typing leaves as last written whole.
		let threadsCurrent = rows.threads !== null && rows.plan !== null && rows.seq !== null
			&& integer(rows.threads, "threads revision") === channelRevision
			&& !!sidecar && typeof sidecar === "object" && !Array.isArray(sidecar);
		if (threadsCurrent) {
			sidecar = {
				...sidecar as Record<string, JsonValue>,
				threads: await readThreads(transaction, channelId),
				revision: integer(rows.plan!, "plan revision"),
				documentSeq: integer(rows.seq!, "document sequence"),
			};
		}
		return { sidecar, transcriptRows, threadsCurrent };
	}

	async #readAgentInTx(
		transaction: TransactionSQL,
		channelId: string,
		now: Date,
	): Promise<AgentState | undefined> {
		let [agentRow] = await transaction<AgentRow[]>`
			SELECT ${transaction.unsafe(AGENT_COLUMNS)}
			FROM agent_state WHERE channel_id = ${channelId}
		`;
		let storedAgent = agentRow ? agent(agentRow) : undefined;
		if (storedAgent?.ownerSessionId) {
			let [active] = await transaction<{ id: string }[]>`
				SELECT id FROM web_sessions
				WHERE id = ${storedAgent.ownerSessionId} AND expires_at > ${now}
			`;
			if (!active) {
				storedAgent = {
					...storedAgent,
					ownerSessionId: undefined,
					status: "unavailable",
				};
			}
		}
		return storedAgent;
	}

	async #loadInTx(
		transaction: TransactionSQL,
		channelId: string,
		now: Date,
		lean: boolean,
		existingChannelRow?: ChannelRow,
		existingAgent?: AgentState | undefined,
		hasAgent?: boolean,
	): Promise<StoredChannel | undefined> {
		let channelRow = existingChannelRow;
		if (!channelRow) {
			let [found] = await transaction<ChannelRow[]>`
				SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}, next_sequence AS "nextSequence"
				FROM channels WHERE id = ${channelId}
			`;
			channelRow = found;
		}
		if (!channelRow) return undefined;
		let [snapshotRow] = await transaction<SnapshotRow[]>`
			SELECT ${transaction.unsafe(lean ? SNAPSHOT_COLUMNS_LEAN : SNAPSHOT_COLUMNS)}
			FROM channel_snapshots WHERE channel_id = ${channelId}
		`;
		let through = snapshotRow
			? integer(snapshotRow.throughSequence, "snapshot sequence")
			: 0;
		let updateRows = await transaction<UpdateRow[]>`
			SELECT ${transaction.unsafe(UPDATE_COLUMNS)}
			FROM channel_updates
			WHERE channel_id = ${channelId} AND sequence > ${through}
			ORDER BY sequence ASC
		`;
		let eventRows = await transaction<EventRow[]>`
			SELECT ${transaction.unsafe(EVENT_COLUMNS)}
			FROM channel_events
			WHERE channel_id = ${channelId}
			ORDER BY sequence ASC, ordinal ASC
		`;
		let channelRevision = integer(channelRow.revision, "channel revision");
		let { sidecar, transcriptRows, threadsCurrent } = await this.#readSidecarInTx(
			transaction,
			channelId,
			channelRevision,
			lean,
		);
		// A channel whose own sidecar is unsaved opens from its checkpoint's.
		if (lean && snapshotRow && sidecar === null) {
			let [checkpointed] = await transaction<{ sidecar: unknown }[]>`
				SELECT sidecar FROM channel_snapshots WHERE channel_id = ${channelId}
			`;
			snapshotRow.sidecar = checkpointed?.sidecar ?? null;
		}
		let storedAgent = hasAgent
			? existingAgent
			: await this.#readAgentInTx(transaction, channelId, now);
		let nextSequence = integer(channelRow.nextSequence ?? 1, "channel sequence");
		if (nextSequence < 1) throw corrupt("storage returned an invalid channel sequence");
		return {
			channel: channel(channelRow),
			latestSequence: nextSequence - 1,
			snapshot: snapshotRow ? snapshot(snapshotRow) : undefined,
			updates: updateRows.map(update),
			events: eventRows.map(event),
			sidecar,
			agent: storedAgent,
			...(transcriptRows ? { transcriptRows: true as const } : {}),
			...(threadsCurrent ? { threadsCurrent: true as const } : {}),
		};
	}

	#load(channelId: string, now: Date, lean = false): Promise<StoredChannel | undefined> {
		return this.#run(
			"load channel",
			() =>
				this.#sql.begin(
					"isolation level repeatable read read only",
					transaction => this.#loadInTx(transaction, channelId, now, lean),
				),
		);
	}

	#transcript(channelId: string, revision: number): Promise<JsonValue[] | undefined> {
		return this.#run(
			"read a transcript",
			() =>
				this.#sql.begin("isolation level repeatable read read only", async transaction => {
					let [row] = await transaction<
						{ revision: Integer; transcriptRevision: Integer | null }[]
					>`
				SELECT channels.revision, channel_state.transcript_revision AS "transcriptRevision"
				FROM channels JOIN channel_state ON channel_state.channel_id = channels.id
				WHERE channels.id = ${channelId} AND channel_state.sidecar_core IS NOT NULL
			`;
					if (
						!row || row.transcriptRevision === null
						|| integer(row.revision, "channel revision") !== revision
						|| integer(row.transcriptRevision, "transcript revision") !== revision
					) return undefined;
					return readTranscript(transaction, channelId);
				}),
		);
	}

	#transcriptEntries(
		channelId: string,
		revision: number,
	): Promise<TranscriptEntryRow[] | undefined> {
		return this.#run(
			"read transcript entries",
			() =>
				this.#sql.begin("isolation level repeatable read read only", async transaction => {
					let [row] = await transaction<
						{ revision: Integer; transcriptRevision: Integer | null }[]
					>`
				SELECT channels.revision, channel_state.transcript_revision AS "transcriptRevision"
				FROM channels JOIN channel_state ON channel_state.channel_id = channels.id
				WHERE channels.id = ${channelId} AND channel_state.sidecar_core IS NOT NULL
			`;
					if (
						!row || row.transcriptRevision === null
						|| integer(row.revision, "channel revision") !== revision
						|| integer(row.transcriptRevision, "transcript revision") !== revision
					) return undefined;
					return readTranscriptEntries(transaction, channelId);
				}),
		);
	}

	#catchUp(
		channelId: string,
		cursor: PreReadCursor,
		now: Date,
		includeChatQueue = true,
	): Promise<CatchUpResult> {
		let maxBytes = this.#catchUpMaxBytes;
		let maxRows = this.#catchUpMaxRows;
		let hasTranscriptDigests = Boolean(cursor.transcriptDigests);
		// Bound `cursor.transcriptDigests` by count and strict worst-case JSON bytes BEFORE
		// serializing or binding it to PostgreSQL. Oversized cursors skip the CTE and use the
		// complete row-wise path without truncating the map.
		let prevDigestsJson = "[]";
		if (cursor.transcriptDigests && cursor.transcriptDigests.size > 0) {
			if (cursor.transcriptDigests.size > maxRows) {
				return this.#run(
					"catch up pre-read channel",
					() => this.#catchUpRowWise(channelId, cursor, now, includeChatQueue),
				);
			}
			// Worst-case JSON bytes for `[[id, digest], ...]`: `[]` (2) + per entry `["",""],` (8)
			// + 6 bytes per UTF-16 code unit (covers `\u00XX` escapes and multi-byte UTF-8).
			let worstInputBytes = 2;
			let pairs: Array<[string, string]> = [];
			for (let [id, meta] of cursor.transcriptDigests) {
				worstInputBytes += 8 + (id.length + meta.digest.length) * 6;
				if (worstInputBytes > maxBytes) {
					return this.#run(
						"catch up pre-read channel",
						() => this.#catchUpRowWise(channelId, cursor, now, includeChatQueue),
					);
				}
				// PostgreSQL `text` cannot store NUL or unpaired UTF-16 surrogates, so cursor digest
				// pairs containing them can never match a stored `chat_entries` row; skip them.
				if (isValidPostgresText(id) && isValidPostgresText(meta.digest)) {
					pairs.push([id, meta.digest]);
				}
			}
			prevDigestsJson = JSON.stringify(pairs);
		}
		return this.#run("catch up pre-read channel", async () => {
			type CatchUpWireRow = ChannelRow & {
				nextSequence: Integer | null;
				hasChatQueue: boolean;
				snapChannelId: string | null;
				snapGeneration: string | null;
				snapRevision: Integer | null;
				snapThroughSequence: Integer | null;
				snapEpoch: string | null;
				snapSource: string | null;
				snapSourceHash: string | null;
				snapDocument: Uint8Array | null;
				snapCreatedAt: Timestamp | null;
				agentChannelId: string | null;
				agentOwnerSessionId: string | null;
				agentGeneration: Integer | null;
				agentSummary: string | null;
				agentTranscriptCursor: Integer | null;
				agentStatus: string | null;
				agentUpdatedAt: Timestamp | null;
				agentOwnerActive: boolean | null;
				stateChannelId: string | null;
				stateHasCore: boolean;
				stateTranscriptRevision: Integer | null;
				stateThreadsRevision: Integer | null;
				sidecarRaw: unknown;
				statePlanRevision: Integer | null;
				stateDocumentSeq: Integer | null;
				eligible: boolean;
				isUnchanged: boolean;
				transcriptRows: boolean;
				threadsCurrent: boolean;
				canDelta: boolean;
				aggFits: boolean;
				threadsJson: unknown;
				transcriptDeltaJson: unknown;
				updatesJson: unknown;
			};

			// Single read-only CTE statement executes under one atomic PostgreSQL MVCC snapshot
			// in 1 wire round trip (no BEGIN/COMMIT) for bounded missing, unchanged, delta, and
			// checkpoint outcomes; oversized histories fall back cleanly to `#catchUpRowWise`.
			let [row] = await this.#sql<CatchUpWireRow[]>`
				WITH
					ch AS MATERIALIZED (
						SELECT
							${this.#sql.unsafe(CHANNEL_COLUMNS)},
							channels.next_sequence AS "nextSequence",
							CASE WHEN ${includeChatQueue}
								THEN (EXISTS (SELECT 1 FROM chat_queue WHERE channel_id = channels.id)
									OR EXISTS (SELECT 1 FROM chat_queue_kept WHERE channel_id = channels.id))
								ELSE false
							END AS "hasChatQueue"
						FROM channels
						WHERE channels.id = ${channelId}
					),
					snap AS MATERIALIZED (
						SELECT
							channel_id AS "channelId",
							generation,
							revision,
							through_sequence AS "throughSequence",
							epoch,
							source,
							source_hash AS "sourceHash",
							document,
							created_at AS "createdAt"
						FROM channel_snapshots
						WHERE channel_id = ${channelId}
					),
					st AS MATERIALIZED (
						SELECT
							channel_id AS "channelId",
							sidecar_core AS core,
							sidecar AS "legacySidecar",
							transcript_revision AS "transcriptRevision",
							threads_revision AS "threadsRevision",
							plan_revision AS "planRevision",
							document_seq AS "documentSeq"
						FROM channel_state
						WHERE channel_id = ${channelId}
					),
					ag AS MATERIALIZED (
						SELECT
							a.channel_id AS "channelId",
							a.owner_session_id AS "ownerSessionId",
							a.generation,
							a.summary,
							a.transcript_cursor AS "transcriptCursor",
							a.status,
							a.updated_at AS "updatedAt",
							CASE
								WHEN a.owner_session_id IS NULL THEN true
								ELSE EXISTS (
									SELECT 1 FROM web_sessions ws
									WHERE ws.id = a.owner_session_id AND ws.expires_at > ${now}
								)
							END AS "ownerActive"
						FROM agent_state a
						WHERE a.channel_id = ${channelId}
					),
					prev_digests AS (
						SELECT elem->>0 AS id, elem->>1 AS digest
						FROM jsonb_array_elements(${prevDigestsJson}::text::jsonb) AS elem
					),
					flags AS MATERIALIZED (
						SELECT
							(
								coalesce(ch."nextSequence", 1) >= 1
								AND snap."channelId" IS NOT NULL
								AND snap.epoch = ${cursor.epoch}
								AND (coalesce(ch."nextSequence", 1) - 1) >= ${cursor.sequence}
								AND ch.revision >= ${cursor.revision}
							) AS eligible,
							(
								ch.revision = ${cursor.revision}
								AND (coalesce(ch."nextSequence", 1) - 1) = ${cursor.sequence}
							) AS "isUnchanged",
							(
								st.core IS NOT NULL
								AND st.core <> 'null'::jsonb
								AND st."transcriptRevision" IS NOT NULL
								AND st."transcriptRevision" = ch.revision
							) AS "transcriptRows",
							(
								st."threadsRevision" IS NOT NULL
								AND st."planRevision" IS NOT NULL
								AND st."documentSeq" IS NOT NULL
								AND st."threadsRevision" = ch.revision
							) AS "threadsCurrent",
							CASE
								WHEN coalesce(ch."nextSequence", 1) >= 1
									AND snap."channelId" IS NOT NULL
									AND snap.epoch = ${cursor.epoch}
									AND (coalesce(ch."nextSequence", 1) - 1) >= ${cursor.sequence}
									AND ch.revision >= ${cursor.revision}
									AND NOT (
										ch.revision = ${cursor.revision}
										AND (coalesce(ch."nextSequence", 1) - 1) = ${cursor.sequence}
									)
								THEN (
									snap."throughSequence" <= ${cursor.sequence}
									OR EXISTS (
										SELECT 1 FROM channel_updates u
										WHERE u.channel_id = ${channelId}
											AND u.sequence <= ${cursor.sequence + 1}
									)
								)
								ELSE false
							END AS "canDelta"
						FROM ch
						LEFT JOIN snap ON true
						LEFT JOIN st ON true
					),
					budget AS MATERIALIZED (
						SELECT
							(
								(t_stat.n + ce_stat.n + u_stat.n) <= ${maxRows}
								AND (6 + t_stat.b + ce_stat.b + u_stat.b) <= ${maxBytes}
							) AS "aggFits"
						FROM flags
						LEFT JOIN snap ON true
						LEFT JOIN LATERAL (
							SELECT
								COUNT(*) AS n,
								coalesce(SUM(octet_length(s.record)::bigint * 6 + 8), 0) AS b
							FROM (
								SELECT t.record
								FROM channel_threads t
								WHERE flags.eligible AND NOT flags."isUnchanged" AND flags."threadsCurrent"
									AND t.channel_id = ${channelId}
								LIMIT ${maxRows + 1}
							) s
						) t_stat ON true
						LEFT JOIN LATERAL (
							SELECT
								COUNT(*) AS n,
								coalesce(SUM(s.est_bytes), 0) AS b
							FROM (
								SELECT
									(octet_length(ce.id)::bigint + octet_length(ce.digest)::bigint) * 6
									+ CASE WHEN prev.digest IS DISTINCT FROM ce.digest
										THEN octet_length(ce.entry)::bigint * 6
										ELSE 0
									END
									+ 80 AS est_bytes
								FROM chat_entries ce
								LEFT JOIN prev_digests prev ON prev.id = ce.id
								WHERE flags.eligible AND NOT flags."isUnchanged"
									AND flags."transcriptRows" AND ${hasTranscriptDigests}
									AND ce.channel_id = ${channelId}
								LIMIT ${maxRows + 1}
							) s
						) ce_stat ON true
						LEFT JOIN LATERAL (
							SELECT
								COUNT(*) AS n,
								coalesce(SUM(s.est_bytes), 0) AS b
							FROM (
								SELECT
									(octet_length(u.channel_id)::bigint + octet_length(u.epoch)::bigint) * 6
									+ (((octet_length(u.update)::bigint + 2) / 3) * 4)
									+ ((((octet_length(u.update)::bigint + 2) / 3) * 4) / 76) * 2
									+ 140 AS est_bytes
								FROM channel_updates u
								WHERE flags.eligible AND NOT flags."isUnchanged"
									AND u.channel_id = ${channelId}
									AND u.sequence > CASE WHEN flags."canDelta"
										THEN ${cursor.sequence}
										ELSE snap."throughSequence"
									END
								LIMIT ${maxRows + 1}
							) s
						) u_stat ON true
					)
				SELECT
					ch.*,
					snap."channelId" AS "snapChannelId",
					snap.generation AS "snapGeneration",
					snap.revision AS "snapRevision",
					snap."throughSequence" AS "snapThroughSequence",
					snap.epoch AS "snapEpoch",
					CASE WHEN flags.eligible AND NOT flags."isUnchanged" AND NOT flags."canDelta" AND budget."aggFits"
						THEN snap.source ELSE NULL END AS "snapSource",
					CASE WHEN flags.eligible AND NOT flags."isUnchanged" AND NOT flags."canDelta" AND budget."aggFits"
						THEN snap."sourceHash" ELSE NULL END AS "snapSourceHash",
					CASE WHEN flags.eligible AND NOT flags."isUnchanged" AND NOT flags."canDelta" AND budget."aggFits"
						THEN snap.document ELSE NULL END AS "snapDocument",
					CASE WHEN flags.eligible AND NOT flags."isUnchanged" AND NOT flags."canDelta" AND budget."aggFits"
						THEN snap."createdAt" ELSE NULL END AS "snapCreatedAt",
					ag."channelId" AS "agentChannelId",
					ag."ownerSessionId" AS "agentOwnerSessionId",
					ag.generation AS "agentGeneration",
					ag.summary AS "agentSummary",
					ag."transcriptCursor" AS "agentTranscriptCursor",
					ag.status AS "agentStatus",
					ag."updatedAt" AS "agentUpdatedAt",
					ag."ownerActive" AS "agentOwnerActive",
					st."channelId" AS "stateChannelId",
					(st.core IS NOT NULL AND st.core <> 'null'::jsonb) AS "stateHasCore",
					st."transcriptRevision" AS "stateTranscriptRevision",
					st."threadsRevision" AS "stateThreadsRevision",
					CASE WHEN flags.eligible AND NOT flags."isUnchanged" AND budget."aggFits" THEN
						CASE WHEN flags."transcriptRows" THEN st.core ELSE st."legacySidecar" END
					ELSE NULL END AS "sidecarRaw",
					st."planRevision" AS "statePlanRevision",
					st."documentSeq" AS "stateDocumentSeq",
					flags.eligible,
					flags."isUnchanged",
					flags."transcriptRows",
					flags."threadsCurrent",
					flags."canDelta",
					budget."aggFits",
					CASE WHEN flags.eligible AND NOT flags."isUnchanged" AND flags."threadsCurrent" AND budget."aggFits" THEN
						coalesce((
							SELECT json_agg(t.record ORDER BY t.ord)
							FROM channel_threads t
							WHERE t.channel_id = ${channelId}
						), '[]'::json)
					ELSE NULL END AS "threadsJson",
					CASE WHEN flags.eligible AND NOT flags."isUnchanged"
						AND flags."transcriptRows" AND ${hasTranscriptDigests} AND budget."aggFits" THEN
						coalesce((
							SELECT json_agg(
								json_build_object(
									'id', ce.id,
									'ord', ce.ord,
									'digest', ce.digest,
									'entry', CASE WHEN prev.digest IS DISTINCT FROM ce.digest THEN ce.entry ELSE NULL END
								)
								ORDER BY ce.ord
							)
							FROM chat_entries ce
							LEFT JOIN prev_digests prev ON prev.id = ce.id
							WHERE ce.channel_id = ${channelId}
						), '[]'::json)
					ELSE NULL END AS "transcriptDeltaJson",
					CASE WHEN flags.eligible AND NOT flags."isUnchanged" AND budget."aggFits" THEN
						coalesce((
							SELECT json_agg(
								json_build_object(
									'channelId', u.channel_id,
									'sequence', u.sequence,
									'revision', u.revision,
									'epoch', u.epoch,
									'updateB64', encode(u.update, 'base64')
								)
								ORDER BY u.sequence ASC
							)
							FROM channel_updates u
							WHERE u.channel_id = ${channelId}
								AND u.sequence > CASE WHEN flags."canDelta"
									THEN ${cursor.sequence}
									ELSE snap."throughSequence"
								END
						), '[]'::json)
					ELSE NULL END AS "updatesJson"
				FROM ch
				LEFT JOIN snap ON true
				LEFT JOIN st ON true
				LEFT JOIN ag ON true
				JOIN flags ON true
				JOIN budget ON true
			`;

			if (!row) return { kind: "missing" };
			let nextSequence = integer(row.nextSequence ?? 1, "channel sequence");
			if (nextSequence < 1) throw corrupt("storage returned an invalid channel sequence");
			let latestSequence = nextSequence - 1;
			let currentRevision = integer(row.revision, "channel revision");
			let hasChatQueue = includeChatQueue && Boolean(row.hasChatQueue);

			if (!row.eligible || row.snapChannelId === null || row.snapThroughSequence === null) {
				return this.#catchUpFullFallback(channelId, now, includeChatQueue);
			}

			let storedChannel = channel({
				id: row.id,
				repositoryId: row.repositoryId,
				repositoryOwner: row.repositoryOwner,
				repositoryName: row.repositoryName,
				parentChannelId: row.parentChannelId,
				createdFrom: row.createdFrom,
				title: row.title,
				slug: row.slug,
				createdBy: row.createdBy,
				revision: row.revision,
				createdAt: row.createdAt,
				updatedAt: row.updatedAt,
				archivedAt: row.archivedAt,
				fullWidth: row.fullWidth,
				needs: row.needs,
				osFixed: row.osFixed,
				description: row.description,
				descriptionRevision: row.descriptionRevision,
				descriptionPlanRevision: row.descriptionPlanRevision,
				descriptionSourceHash: row.descriptionSourceHash,
				descriptionGeneratorVersion: row.descriptionGeneratorVersion,
				descriptionJobId: row.descriptionJobId,
				descriptionUpdatedAt: row.descriptionUpdatedAt,
				unansweredDecisions: row.unansweredDecisions,
			});

			let storedAgent: AgentState | undefined;
			if (row.agentChannelId !== null) {
				storedAgent = agent({
					channelId: row.agentChannelId,
					ownerSessionId: row.agentOwnerSessionId,
					generation: row.agentGeneration!,
					summary: row.agentSummary!,
					transcriptCursor: row.agentTranscriptCursor!,
					status: row.agentStatus!,
					updatedAt: row.agentUpdatedAt!,
				});
				if (storedAgent.ownerSessionId && !row.agentOwnerActive) {
					storedAgent = {
						...storedAgent,
						ownerSessionId: undefined,
						status: "unavailable",
					};
				}
			}

			let through = integer(row.snapThroughSequence, "snapshot sequence");
			if (row.isUnchanged) {
				return {
					kind: "unchanged",
					channel: storedChannel,
					latestSequence,
					throughSequence: through,
					agent: storedAgent,
					hasChatQueue,
				};
			}

			if (row.stateChannelId === null) {
				throw corrupt(`channel ${channelId} has no sidecar state`);
			}
			// Preserve exact `#readSidecarInTx` revision-marker validation at the same read gates
			// so invalid markers (`< 0` or `> MAX_SAFE_INTEGER`) fail closed as `corrupt`.
			let transcriptRows = Boolean(row.stateHasCore)
				&& row.stateTranscriptRevision !== null
				&& integer(row.stateTranscriptRevision, "transcript revision") === currentRevision;
			let threadsMarkerCurrent = row.stateThreadsRevision !== null
				&& row.statePlanRevision !== null
				&& row.stateDocumentSeq !== null
				&& integer(row.stateThreadsRevision, "threads revision") === currentRevision;

			// Oversized histories bypass single-value `json_agg` and use the row-wise read path.
			if (!row.aggFits) {
				return this.#catchUpRowWise(channelId, cursor, now, includeChatQueue);
			}

			let sidecar = json(
				row.sidecarRaw,
				transcriptRows ? "channel sidecar core" : "channel sidecar",
			);
			if (sidecar === null) {
				return this.#catchUpFullFallback(channelId, now, includeChatQueue);
			}
			let threadsCurrent = threadsMarkerCurrent
				&& typeof sidecar === "object"
				&& !Array.isArray(sidecar);
			if (threadsCurrent) {
				let rawThreads = parseJsonValue<string[]>(row.threadsJson, "channel threads");
				sidecar = {
					...sidecar as Record<string, JsonValue>,
					threads: rawThreads.map(record => json(record, "channel thread record")),
					revision: integer(row.statePlanRevision!, "plan revision"),
					documentSeq: integer(row.stateDocumentSeq!, "document sequence"),
				};
			}

			let transcriptDelta: TranscriptDelta | undefined;
			if (transcriptRows && hasTranscriptDigests) {
				type RawDeltaItem = { id: string; ord: Integer; digest: string; entry: string | null };
				let rawDelta = parseJsonValue<RawDeltaItem[]>(
					row.transcriptDeltaJson,
					"chat transcript delta",
				);
				let orderedIds: string[] = [];
				let changed: TranscriptEntryRow[] = [];
				for (let item of rawDelta) {
					orderedIds.push(item.id);
					if (item.entry !== null) {
						changed.push({
							id: item.id,
							ord: integer(item.ord, "chat transcript entry ordinal"),
							digest: item.digest,
							entry: json(item.entry, "chat transcript entry"),
						});
					}
				}
				transcriptDelta = { orderedIds, changed };
			}

			type RawUpdateItem = {
				channelId: string;
				sequence: Integer;
				revision: Integer;
				epoch: string;
				updateB64: string;
			};
			let rawUpdates = parseJsonValue<RawUpdateItem[]>(row.updatesJson, "channel updates");
			let updates = rawUpdates.map(item =>
				update({
					channelId: item.channelId,
					sequence: item.sequence,
					revision: item.revision,
					epoch: item.epoch,
					update: Buffer.from(item.updateB64, "base64"),
				})
			);

			if (row.canDelta) {
				return {
					kind: "delta",
					channel: storedChannel,
					latestSequence,
					throughSequence: through,
					updates,
					sidecar,
					...(transcriptRows ? { transcriptRows: true as const } : {}),
					...(threadsCurrent ? { threadsCurrent: true as const } : {}),
					...(transcriptDelta ? { transcriptDelta } : {}),
					agent: storedAgent,
					hasChatQueue,
				};
			}

			if (
				row.snapGeneration === null || row.snapRevision === null || row.snapEpoch === null
				|| row.snapSource === null || row.snapSourceHash === null || row.snapDocument === null
				|| row.snapCreatedAt === null
			) {
				return this.#catchUpFullFallback(channelId, now, includeChatQueue);
			}
			let snapRow: SnapshotRow = {
				channelId: row.snapChannelId,
				generation: row.snapGeneration,
				revision: row.snapRevision,
				throughSequence: row.snapThroughSequence,
				epoch: row.snapEpoch,
				source: row.snapSource,
				sourceHash: row.snapSourceHash,
				document: row.snapDocument,
				sidecar: null,
				createdAt: row.snapCreatedAt,
			};
			return {
				kind: "checkpoint",
				channel: storedChannel,
				latestSequence,
				snapshot: snapshot(snapRow),
				updates,
				sidecar,
				...(transcriptRows ? { transcriptRows: true as const } : {}),
				...(threadsCurrent ? { threadsCurrent: true as const } : {}),
				...(transcriptDelta ? { transcriptDelta } : {}),
				agent: storedAgent,
				hasChatQueue,
			};
		});
	}

	/** Complete row-wise `REPEATABLE READ` catch-up used when a history exceeds the CTE aggregate bound. */
	#catchUpRowWise(
		channelId: string,
		cursor: PreReadCursor,
		now: Date,
		includeChatQueue: boolean,
	): Promise<CatchUpResult> {
		return this.#sql.begin("isolation level repeatable read read only", async transaction => {
			let [channelRow] = includeChatQueue
				? await transaction<(ChannelRow & { hasChatQueue: boolean })[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}, next_sequence AS "nextSequence",
						(EXISTS (SELECT 1 FROM chat_queue WHERE channel_id = channels.id)
							OR EXISTS (SELECT 1 FROM chat_queue_kept WHERE channel_id = channels.id)) AS "hasChatQueue"
					FROM channels WHERE id = ${channelId}
				`
				: await transaction<(ChannelRow & { hasChatQueue: boolean })[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}, next_sequence AS "nextSequence",
						false AS "hasChatQueue"
					FROM channels WHERE id = ${channelId}
				`;
			if (!channelRow) return { kind: "missing" };
			let { hasChatQueue: rawHasQueue, nextSequence: rawNextSeq, ...cleanChannelRow } = channelRow;
			let hasChatQueue = includeChatQueue && Boolean(rawHasQueue);
			let nextSequence = integer(rawNextSeq ?? 1, "channel sequence");
			if (nextSequence < 1) throw corrupt("storage returned an invalid channel sequence");
			let latestSequence = nextSequence - 1;
			let currentRevision = integer(cleanChannelRow.revision, "channel revision");
			let [snapMeta] = await transaction<
				{ generation: string; revision: Integer; throughSequence: Integer; epoch: string }[]
			>`
				SELECT generation, revision, through_sequence AS "throughSequence", epoch
				FROM channel_snapshots WHERE channel_id = ${channelId}
			`;
			let storedAgent = await this.#readAgentInTx(transaction, channelId, now);
			let fullFallback = async (): Promise<CatchUpResult> => {
				let loaded = await this.#loadInTx(
					transaction,
					channelId,
					now,
					true,
					{ ...cleanChannelRow, nextSequence: rawNextSeq },
					storedAgent,
					true,
				);
				if (!loaded) return { kind: "missing" };
				return { kind: "full", loaded, hasChatQueue };
			};
			if (
				!snapMeta || snapMeta.epoch !== cursor.epoch
				|| latestSequence < cursor.sequence || currentRevision < cursor.revision
			) {
				return fullFallback();
			}
			let through = integer(snapMeta.throughSequence, "snapshot sequence");
			let storedChannel = channel(cleanChannelRow);
			if (currentRevision === cursor.revision && latestSequence === cursor.sequence) {
				return {
					kind: "unchanged",
					channel: storedChannel,
					latestSequence,
					throughSequence: through,
					agent: storedAgent,
					hasChatQueue,
				};
			}
			let sidecarState = await this.#readSidecarInTx(
				transaction,
				channelId,
				currentRevision,
				true,
			);
			if (sidecarState.sidecar === null) return fullFallback();
			let transcriptDelta: TranscriptDelta | undefined;
			if (sidecarState.transcriptRows && cursor.transcriptDigests) {
				transcriptDelta = await readTranscriptDelta(
					transaction,
					channelId,
					cursor.transcriptDigests,
				);
			}
			let canDelta = through <= cursor.sequence;
			if (!canDelta) {
				let [prefix] = await transaction<{ ok: number }[]>`
					SELECT 1 AS ok FROM channel_updates
					WHERE channel_id = ${channelId} AND sequence <= ${cursor.sequence + 1}
					LIMIT 1
				`;
				canDelta = !!prefix;
			}
			if (canDelta) {
				let updateRows = await transaction<UpdateRow[]>`
					SELECT ${transaction.unsafe(UPDATE_COLUMNS)}
					FROM channel_updates
					WHERE channel_id = ${channelId} AND sequence > ${cursor.sequence}
					ORDER BY sequence ASC
				`;
				return {
					kind: "delta",
					channel: storedChannel,
					latestSequence,
					throughSequence: through,
					updates: updateRows.map(update),
					sidecar: sidecarState.sidecar,
					...(sidecarState.transcriptRows ? { transcriptRows: true as const } : {}),
					...(sidecarState.threadsCurrent ? { threadsCurrent: true as const } : {}),
					...(transcriptDelta ? { transcriptDelta } : {}),
					agent: storedAgent,
					hasChatQueue,
				};
			}
			let [snapshotRow] = await transaction<SnapshotRow[]>`
				SELECT ${transaction.unsafe(SNAPSHOT_COLUMNS_LEAN)}
				FROM channel_snapshots WHERE channel_id = ${channelId}
			`;
			if (!snapshotRow) return fullFallback();
			let updateRows = await transaction<UpdateRow[]>`
				SELECT ${transaction.unsafe(UPDATE_COLUMNS)}
				FROM channel_updates
				WHERE channel_id = ${channelId} AND sequence > ${through}
				ORDER BY sequence ASC
			`;
			return {
				kind: "checkpoint",
				channel: storedChannel,
				latestSequence,
				snapshot: snapshot(snapshotRow),
				updates: updateRows.map(update),
				sidecar: sidecarState.sidecar,
				...(sidecarState.transcriptRows ? { transcriptRows: true as const } : {}),
				...(sidecarState.threadsCurrent ? { threadsCurrent: true as const } : {}),
				...(transcriptDelta ? { transcriptDelta } : {}),
				agent: storedAgent,
				hasChatQueue,
			};
		});
	}

	#catchUpFullFallback(
		channelId: string,
		now: Date,
		includeChatQueue: boolean,
	): Promise<CatchUpResult> {
		return this.#sql.begin("isolation level repeatable read read only", async transaction => {
			let [channelRow] = includeChatQueue
				? await transaction<(ChannelRow & { hasChatQueue: boolean })[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}, next_sequence AS "nextSequence",
						(EXISTS (SELECT 1 FROM chat_queue WHERE channel_id = channels.id)
							OR EXISTS (SELECT 1 FROM chat_queue_kept WHERE channel_id = channels.id)) AS "hasChatQueue"
					FROM channels WHERE id = ${channelId}
				`
				: await transaction<(ChannelRow & { hasChatQueue: boolean })[]>`
					SELECT ${transaction.unsafe(CHANNEL_COLUMNS)}, next_sequence AS "nextSequence",
						false AS "hasChatQueue"
					FROM channels WHERE id = ${channelId}
				`;
			if (!channelRow) return { kind: "missing" };
			let { hasChatQueue: rawHasQueue, ...loadChannelRow } = channelRow;
			let hasChatQueue = includeChatQueue && Boolean(rawHasQueue);
			let loaded = await this.#loadInTx(
				transaction,
				channelId,
				now,
				true,
				loadChannelRow,
				undefined,
				false,
			);
			if (!loaded) return { kind: "missing" };
			return { kind: "full", loaded, hasChatQueue };
		});
	}

	async #commitTitle(
		transaction: TransactionSQL,
		input: CommitChannel | ReplaceChannel,
	): Promise<ChannelRecord | undefined> {
		let [current] = await transaction<ChannelRow[]>`
			SELECT ${transaction.unsafe(CHANNEL_COLUMNS)} FROM channels WHERE id = ${input.channelId}
		`;
		if (!current) throw missing(`channel ${input.channelId} does not exist`);
		let existing = channel(current);
		if (input.title === undefined || existing.title === input.title) return existing;
		let slug = await this.#reserveSlug(
			transaction,
			existing.repositoryId,
			existing.id,
			input.title,
			input.now,
		);
		let [saved] = await transaction<ChannelRow[]>`
			UPDATE channels SET title = ${input.title} WHERE id = ${input.channelId}
			RETURNING ${transaction.unsafe(CHANNEL_RETURNING)}
		`;
		if (!saved) throw corrupt("committing a title returned no record");
		return channel({ ...saved, slug });
	}

	/**
	 * Commit a document's change beside other documents' commits: everything it reads to decide what
	 * it writes is its channel's, locked first. One that changes the title reserves a slug among the
	 * repository's documents, so it runs alone: found under the channel's lock, it starts again
	 * exclusive, having written nothing. A title the commit carries unchanged changes nothing.
	 */
	#commit(input: CommitChannel): Promise<CommitResult> {
		return this.#run("commit channel", async () => {
			// Worked out once, before either attempt takes a lock.
			let written = input.sidecar === undefined
				? undefined
				: sidecarWrite(input.sidecar, input.openCards, !!input.transcriptKept);
			try {
				return await this.#commitAs(input, "shared", written);
			} catch (error) {
				if (!(error instanceof RetitlesAlone)) throw error;
				return await this.#commitAs(input, "exclusive", written);
			}
		});
	}

	#commitAs(
		input: CommitChannel,
		mode: "shared" | "exclusive",
		written: SidecarWrite | undefined,
	): Promise<CommitResult> {
		return this.#sql.begin(async transaction => {
			await this.#assertLease(transaction, input.lease, mode);
			let [locked] = await transaction<(ChannelLockRow & { title: string })[]>`
				SELECT revision, next_sequence AS "nextSequence", archived_at AS "archivedAt", title
				FROM channels
				WHERE id = ${input.channelId}
				FOR UPDATE
			`;
			if (!locked) throw new ChannelMissing(input.channelId);
			if (mode === "shared" && input.title !== undefined && input.title !== locked.title) {
				throw new RetitlesAlone();
			}
			let [previous] = await transaction<OperationRow[]>`
				SELECT revision, sequence
				FROM channel_operations
				WHERE channel_id = ${input.channelId} AND operation_id = ${input.operationId}
			`;
			if (previous) {
				return {
					revision: integer(previous.revision, "operation revision"),
					sequence: integer(previous.sequence, "operation sequence"),
					repeated: true,
					...(input.title !== undefined
						? { channel: await this.#commitTitle(transaction, { ...input, title: undefined }) }
						: {}),
				};
			}
			if (locked.archivedAt !== null && !input.allowArchived) {
				throw new ChannelArchived(input.channelId);
			}
			if (input.allowArchived && (input.update || input.events.length > 0)) {
				throw conflict("archived channel maintenance must be sidecar-only");
			}
			// Check epoch mismatch before generic revision mismatch so a stale old-epoch write
			// against a restored-and-advanced document stays a document-local refusal.
			if (input.update) {
				let [snapshotRow] = await transaction<{ epoch: string }[]>`
					SELECT epoch
					FROM channel_snapshots
					WHERE channel_id = ${input.channelId}
				`;
				let storedEpoch = snapshotRow?.epoch;
				if (storedEpoch === undefined) {
					let [latestUpdate] = await transaction<{ epoch: string }[]>`
						SELECT epoch
						FROM channel_updates
						WHERE channel_id = ${input.channelId}
						ORDER BY sequence DESC
						LIMIT 1
					`;
					storedEpoch = latestUpdate?.epoch;
				}
				if (storedEpoch !== undefined && storedEpoch !== input.epoch) {
					throw new ChannelEpochChanged(input.channelId);
				}
			}
			let current = integer(locked.revision, "channel revision");
			if (current !== input.expectedRevision) {
				throw conflict(
					`channel ${input.channelId} is at revision ${current}, expected ${input.expectedRevision}`,
				);
			}
			for (
				let change of [...(input.researchProjections ?? [])].sort((a, b) =>
					a.id.localeCompare(b.id)
				)
			) {
				// Publication locks channel, workspace, initial turn, then job in this order.
				let [workspace] = await transaction<
					Array<{
						id: string;
						channelId: string;
						origin: "inline" | "sidebar" | "planner";
						publishedChannelId: string | null;
					}>
				>`
						SELECT id, channel_id AS "channelId", origin,
							published_channel_id AS "publishedChannelId"
						FROM research_workspaces
						WHERE id = ${change.id} AND channel_id = ${input.channelId}
						FOR UPDATE
					`;
				let [initial] = workspace
					? await transaction<
						Array<{
							id: string;
							workspaceId: string;
							kind: "initial" | "follow-up" | "search-more";
							evidenceJobId: string | null;
							answerJobId: string | null;
						}>
					>`
						SELECT id, workspace_id AS "workspaceId", kind,
							evidence_job_id AS "evidenceJobId", answer_job_id AS "answerJobId"
						FROM research_turns
						WHERE workspace_id = ${change.id} AND ordinal = 1
						FOR UPDATE
					`
					: [];
				let jobId = initial?.answerJobId ?? initial?.evidenceJobId;
				let [job] = jobId
					? await transaction<
						Array<{
							channelId: string;
							type: string;
							targetKey: string;
							state:
								| "pending"
								| "paused"
								| "running"
								| "completed"
								| "failed"
								| "cancelled"
								| "superseded";
						}>
					>`
						SELECT channel_id AS "channelId", type, target_key AS "targetKey", state
						FROM background_jobs
						WHERE id = ${jobId} AND channel_id = ${input.channelId}
						FOR UPDATE
					`
					: [];
				if (
					!researchProjectionAllowed(
						input.channelId,
						change,
						workspace
							? { ...workspace, publishedChannelId: workspace.publishedChannelId ?? undefined }
							: undefined,
						initial
							? {
								...initial,
								evidenceJobId: initial.evidenceJobId ?? undefined,
								answerJobId: initial.answerJobId ?? undefined,
							}
							: undefined,
						job,
					)
				) throw new ResearchProjectionConflict(change.id);
			}
			if (input.standing) {
				// Shared with any commit of the same person's, exclusive of a sign-out everywhere's write.
				let [row] = await transaction<
					{ at: Timestamp; pending: boolean; generation: number | string }[]
				>`
					SELECT signed_out_at AS at, pending_id IS NOT NULL AS pending, generation
					FROM signed_out_everywhere WHERE user_id = ${input.standing.userId}
					FOR SHARE
				`;
				let { since, generation } = input.standing;
				if (
					row && (row.pending
						|| (generation === undefined
							? since.getTime() <= new Date(row.at).getTime()
							: generation < Number(row.generation)))
				) throw new StandingEnded(input.standing.userId);
			}
			let sequence = integer(locked.nextSequence, "channel sequence");
			let revision = current + 1;
			await transaction`
				INSERT INTO channel_operations (channel_id, operation_id, sequence, revision)
				VALUES (${input.channelId}, ${input.operationId}, ${sequence}, ${revision})
			`;
			if (input.update) {
				await transaction`
					INSERT INTO channel_updates (channel_id, sequence, revision, epoch, update)
					VALUES (
						${input.channelId}, ${sequence}, ${revision}, ${input.epoch}, ${input.update}
					)
				`;
			}
			let threads: ReturnType<typeof threadRows>;
			let anchored = false;
			if (written) {
				// Chat storage holds stays in its rows where they are true now: they are true at this
				// revision too. Rows behind are written as any save writes them, from the sidecar given.
				let [rows] = written.kept === undefined ? [] : await transaction<
					{ revision: Integer | null }[]
				>`
					SELECT transcript_revision AS revision FROM channel_state
					WHERE channel_id = ${input.channelId} AND sidecar_core IS NOT NULL
				`;
				let kept = written.kept !== undefined && rows?.revision != null
					&& integer(rows.revision, "transcript revision") === current;
				let transcript = written.kept === undefined || kept
					? written.transcript
					: transcriptRows(written.sidecar);
				// Worked out before the lock, but for a kept Chat whose rows are behind.
				let stored = written.kept === undefined || kept
					? written.stored
					: storedSidecar(written.sidecar, transcript);
				await transaction`
					UPDATE channel_state
					SET
						sidecar = ${stored}::jsonb,
						unanswered_decisions = ${written.unanswered},
						open_cards = ${written.cards}::text::jsonb,
						open_cards_revision = ${revision},
						history_revision = ${revision}
					WHERE channel_id = ${input.channelId}
				`;
				await writeHistory(transaction, input.channelId, written.history);
				if (kept) {
					await transaction`
						UPDATE channel_state
						SET sidecar_core = ${written.kept}::jsonb, transcript_revision = ${revision}
						WHERE channel_id = ${input.channelId}
					`;
				} else await writeTranscript(transaction, input.channelId, transcript, revision);
				threads = written.threads;
				await writeThreads(transaction, input.channelId, threads, revision);
			} else {
				// Typing moves some threads and the counters: written where the rows were true, before
				// the revision they are true at moves on below. Refused, writing nothing, otherwise.
				if (input.anchors) {
					if (!await writeAnchors(transaction, input.channelId, input.anchors, current, revision)) {
						throw conflict(
							`channel ${input.channelId} keeps no threads true at revision ${current}`,
						);
					}
					anchored = true;
				}
				// The sidecar is as it was: a summary true at the last revision is true at this one.
				await transaction`
					UPDATE channel_state
					SET
						open_cards_revision = CASE
							WHEN open_cards_revision = ${current} THEN ${revision}
							ELSE open_cards_revision
						END,
						history_revision = CASE
							WHEN history_revision = ${current} THEN ${revision}
							ELSE history_revision
						END,
						transcript_revision = CASE
							WHEN transcript_revision = ${current} THEN ${revision}
							ELSE transcript_revision
						END,
						threads_revision = CASE
							WHEN threads_revision = ${current} THEN ${revision}
							ELSE threads_revision
						END
					WHERE channel_id = ${input.channelId}
						AND (
							open_cards_revision = ${current} OR history_revision = ${current}
							OR transcript_revision = ${current} OR threads_revision = ${current}
						)
				`;
			}
			for (let [ordinal, item] of input.events.entries()) {
				await transaction`
					INSERT INTO channel_events (
						channel_id, sequence, ordinal, id, kind, payload, created_at
					) VALUES (
						${input.channelId}, ${sequence}, ${ordinal}, ${item.id}, ${item.kind},
						${JSON.stringify(item.payload)}::jsonb, ${item.createdAt}
					)
				`;
			}
			await transaction`
				UPDATE channels
				SET revision = ${revision}, next_sequence = ${sequence + 1},
					updated_at = GREATEST(updated_at, ${input.now})
				WHERE id = ${input.channelId}
			`;
			let saved = input.title !== undefined
				? await this.#commitTitle(transaction, input)
				: undefined;
			let sidecar = input.finalizeTitleReceipt && input.sidecar !== undefined && saved
				? finalizeTitleReceipt(input.sidecar, saved)
				: undefined;
			if (sidecar !== undefined) {
				// The receipt is outside the transcript and the threads, so the rows written above stay;
				// only the core moves, kept as every whole save keeps it (`threadless`).
				let kept = threadless(sidecar, threads);
				let core = transcriptCore(kept);
				await transaction`
					UPDATE channel_state
					SET
						sidecar = ${core ?? JSON.stringify(kept)}::jsonb,
						sidecar_core = ${core ?? null}::jsonb
					WHERE channel_id = ${input.channelId}
				`;
			}
			return {
				revision,
				sequence,
				repeated: false,
				...(saved ? { channel: saved } : {}),
				...(sidecar !== undefined ? { sidecar } : {}),
				...(threads || anchored ? { threadsCurrent: true as const } : {}),
			};
		});
	}

	#checkpoint(input: SaveCheckpoint): Promise<void> {
		return this.#run("checkpoint channel", () => {
			// Both copies are worked out before the transaction takes its locks; it picks one.
			let core = transcriptCore(input.sidecar);
			let whole = JSON.stringify(input.sidecar);
			return this.#sql.begin(async transaction => {
				// Beside other documents' writes: it reads and writes only its channel's rows, locked first.
				await this.#assertLease(transaction, input.lease, "shared");
				let [locked] = await transaction<ChannelLockRow[]>`
				SELECT revision, next_sequence AS "nextSequence"
				FROM channels
				WHERE id = ${input.channelId}
				FOR UPDATE
			`;
				if (!locked) throw new ChannelMissing(input.channelId);
				let [previous] = await transaction<{ throughSequence: Integer; epoch: string }[]>`
				SELECT through_sequence AS "throughSequence", epoch
				FROM channel_snapshots
				WHERE channel_id = ${input.channelId}
			`;
				// Check epoch before revision/sequence so a stale old-epoch checkpoint stays
				// document-local even if the restored document has since advanced its revision.
				let storedEpoch = previous?.epoch;
				if (storedEpoch === undefined) {
					let [latestUpdate] = await transaction<{ epoch: string }[]>`
						SELECT epoch
						FROM channel_updates
						WHERE channel_id = ${input.channelId}
						ORDER BY sequence DESC
						LIMIT 1
					`;
					storedEpoch = latestUpdate?.epoch;
				}
				if (storedEpoch !== undefined && storedEpoch !== input.epoch) {
					throw new ChannelEpochChanged(input.channelId);
				}
				let revision = integer(locked.revision, "channel revision");
				let lastSequence = integer(locked.nextSequence, "channel sequence") - 1;
				if (revision !== input.expectedRevision || input.revision !== input.expectedRevision) {
					throw conflict(`channel ${input.channelId} changed before its checkpoint`);
				}
				if (input.throughSequence > lastSequence) {
					throw conflict(`checkpoint for channel ${input.channelId} is ahead of its journal`);
				}
				if (
					previous
					&& integer(previous.throughSequence, "snapshot sequence") > input.throughSequence
				) throw conflict(`channel ${input.channelId} already has a newer checkpoint`);

				await transaction`
				INSERT INTO channel_snapshots (
					channel_id, generation, revision, through_sequence, epoch, source,
					source_hash, document, sidecar, created_at
				) VALUES (
					${input.channelId}, ${input.generation}, ${input.revision},
					${input.throughSequence}, ${input.epoch}, ${input.source}, ${input.sourceHash},
					${input.document}, ${await this.#checkpointSidecar(
					transaction,
					input.channelId,
					revision,
					core,
					whole,
				)}::jsonb, ${input.createdAt}
				)
				ON CONFLICT (channel_id) DO UPDATE SET
					generation = EXCLUDED.generation,
					revision = EXCLUDED.revision,
					through_sequence = EXCLUDED.through_sequence,
					epoch = EXCLUDED.epoch,
					source = EXCLUDED.source,
					source_hash = EXCLUDED.source_hash,
					document = EXCLUDED.document,
					sidecar = EXCLUDED.sidecar,
					created_at = EXCLUDED.created_at
			`;
				let pruneThrough = input.throughSequence - CHECKPOINT_RETAIN_UPDATES;
				if (pruneThrough > 0) {
					await transaction`
				DELETE FROM channel_updates
				WHERE channel_id = ${input.channelId} AND sequence <= ${pruneThrough}
			`;
				}
			});
		});
	}

	/**
	 * A checkpoint's copy of a sidecar: less its transcript (`core`) where the rows hold it at the
	 * revision checkpointed, else `whole`; both written before the transaction. It is read only for a
	 * document whose own sidecar was never saved.
	 */
	async #checkpointSidecar(
		transaction: TransactionSQL,
		channelId: string,
		revision: number,
		core: string | undefined,
		whole: string,
	): Promise<string> {
		let [row] = await transaction<{ revision: Integer | null; held: boolean }[]>`
			SELECT transcript_revision AS revision, sidecar_core IS NOT NULL AS held
			FROM channel_state WHERE channel_id = ${channelId}
		`;
		let current = !!row?.held && row.revision !== null
			&& integer(row.revision, "transcript revision") === revision;
		return (current ? core : undefined) ?? whole;
	}

	#dropChildConversations(lease: Lease): Promise<{ cleared: string[]; kept: string[] }> {
		return this.#run("drop child conversations", () =>
			this.#sql.begin(async transaction => {
				await this.#assertLease(transaction, lease);
				let rows = await transaction<
					{
						channelId: string;
						current: unknown;
						checkpointed: unknown;
						revision: Integer;
						transcriptRevision: Integer | null;
						held: boolean;
					}[]
				>`
					SELECT
						channel_state.channel_id AS "channelId",
						channel_state.sidecar AS current,
						channel_snapshots.sidecar AS checkpointed,
						channels.revision,
						channel_state.transcript_revision AS "transcriptRevision",
						channel_state.sidecar_core IS NOT NULL AS held
					FROM channel_state
					JOIN channels ON channels.id = channel_state.channel_id
					LEFT JOIN channel_snapshots
						ON channel_snapshots.channel_id = channel_state.channel_id
					WHERE channels.parent_channel_id IS NOT NULL
					ORDER BY channel_state.channel_id
					FOR UPDATE OF channel_state
				`;
				let cleared: string[] = [];
				let kept: string[] = [];
				for (let row of rows) {
					let revision = integer(row.revision, "channel revision");
					let rowsCurrent = row.held && row.transcriptRevision !== null
						&& integer(row.transcriptRevision, "transcript revision") === revision;
					// Where the rows hold the transcript, the sidecar is read whole with them.
					let whole = rowsCurrent && row.current !== null
						? {
							...json(row.current, "channel sidecar") as Record<string, JsonValue>,
							transcript: await readTranscript(transaction, row.channelId),
						}
						: row.current;
					let current = childSidecarWithoutConversation(whole);
					let checkpointed = childSidecarWithoutConversation(row.checkpointed);
					if (current === "kept" || checkpointed === "kept") {
						kept.push(row.channelId);
						continue;
					}
					if (current === "unchanged" && checkpointed === "unchanged") continue;
					if (current !== "unchanged") {
						// Rows true at the document's revision stay so; rows behind it stay behind, and the
						// sidecar then keeps its transcript.
						let transcript = rowsCurrent ? transcriptRows(current) : undefined;
						await transaction`
							UPDATE channel_state
							SET sidecar = ${storedSidecar(current, transcript)}::jsonb
							WHERE channel_id = ${row.channelId}
						`;
						if (rowsCurrent) {
							await writeTranscript(transaction, row.channelId, transcript, revision);
						}
					}
					if (checkpointed !== "unchanged") {
						await transaction`
							UPDATE channel_snapshots
							SET sidecar = ${JSON.stringify(checkpointed)}::jsonb
							WHERE channel_id = ${row.channelId}
						`;
					}
					await transaction`
						UPDATE agent_state SET summary = '', transcript_cursor = 0
						WHERE channel_id = ${row.channelId}
					`;
					cleared.push(row.channelId);
				}
				return { cleared, kept };
			}));
	}

	#replace(input: ReplaceChannel): Promise<CommitResult> {
		return this.#run("replace channel", () => {
			// Worked out before the transaction takes its locks.
			let written = sidecarWrite(input.sidecar, input.openCards);
			// The checkpoint's copy keeps every thread, as a checkpoint's does (`#checkpointSidecar`).
			let checkpointed = transcriptCore(input.sidecar) ?? JSON.stringify(input.sidecar);
			return this.#sql.begin(async transaction => {
				await this.#assertLease(transaction, input.lease);
				let [locked] = await transaction<ChannelLockRow[]>`
					SELECT revision, next_sequence AS "nextSequence", archived_at AS "archivedAt"
					FROM channels
					WHERE id = ${input.channelId}
					FOR UPDATE
				`;
				if (!locked) throw new ChannelMissing(input.channelId);
				let [previous] = await transaction<OperationRow[]>`
					SELECT revision, sequence
					FROM channel_operations
					WHERE channel_id = ${input.channelId} AND operation_id = ${input.operationId}
				`;
				if (previous) {
					return {
						revision: integer(previous.revision, "operation revision"),
						sequence: integer(previous.sequence, "operation sequence"),
						repeated: true,
						...(input.title !== undefined
							? { channel: await this.#commitTitle(transaction, { ...input, title: undefined }) }
							: {}),
					};
				}
				if (locked.archivedAt !== null) {
					throw new ChannelArchived(input.channelId);
				}
				let current = integer(locked.revision, "channel revision");
				if (current !== input.expectedRevision) {
					throw conflict(
						`channel ${input.channelId} is at revision ${current}, expected ${input.expectedRevision}`,
					);
				}
				let sequence = integer(locked.nextSequence, "channel sequence");
				let revision = current + 1;
				await transaction`
					INSERT INTO channel_operations (channel_id, operation_id, sequence, revision)
					VALUES (${input.channelId}, ${input.operationId}, ${sequence}, ${revision})
				`;
				await transaction`
					UPDATE channel_state
					SET
						sidecar = ${written.stored}::jsonb,
						unanswered_decisions = ${written.unanswered},
						open_cards = ${written.cards}::text::jsonb,
						open_cards_revision = ${revision},
						history_revision = ${revision}
					WHERE channel_id = ${input.channelId}
				`;
				await writeHistory(transaction, input.channelId, written.history);
				await writeTranscript(transaction, input.channelId, written.transcript, revision);
				let threads = written.threads;
				await writeThreads(transaction, input.channelId, threads, revision);
				await transaction`
					INSERT INTO channel_snapshots (
						channel_id, generation, revision, through_sequence, epoch, source,
						source_hash, document, sidecar, created_at
					) VALUES (
						${input.channelId}, ${input.generation}, ${revision}, ${sequence},
						${input.epoch}, ${input.source}, ${input.sourceHash}, ${input.document},
						${checkpointed}::jsonb, ${input.now}
					)
					ON CONFLICT (channel_id) DO UPDATE SET
						generation = EXCLUDED.generation,
						revision = EXCLUDED.revision,
						through_sequence = EXCLUDED.through_sequence,
						epoch = EXCLUDED.epoch,
						source = EXCLUDED.source,
						source_hash = EXCLUDED.source_hash,
						document = EXCLUDED.document,
						sidecar = EXCLUDED.sidecar,
						created_at = EXCLUDED.created_at
				`;
				await transaction`
					DELETE FROM channel_updates WHERE channel_id = ${input.channelId}
				`;
				await transaction`
					UPDATE channels
					SET revision = ${revision}, next_sequence = ${sequence + 1},
						updated_at = GREATEST(updated_at, ${input.now})
					WHERE id = ${input.channelId}
				`;
				let saved = input.title !== undefined
					? await this.#commitTitle(transaction, input)
					: undefined;
				return {
					revision,
					sequence,
					repeated: false,
					...(saved ? { channel: saved } : {}),
					...(threads ? { threadsCurrent: true as const } : {}),
				};
			});
		});
	}

	#peek(name: string): Promise<LeasePeek | undefined> {
		return this.#run("read storage lease", async () => {
			let [found] = await this.#sql<Array<LeaseRow & { free: boolean; leftMs: string }>>`
				SELECT ${this.#sql.unsafe(LEASE_COLUMNS)}, expires_at <= clock_timestamp() AS free,
					GREATEST(0, CEIL(EXTRACT(EPOCH FROM expires_at - clock_timestamp()) * 1000))::bigint
						AS "leftMs"
				FROM storage_leases
				WHERE name = ${name}
			`;
			if (!found) return undefined;
			let { free, leftMs, ...row } = found;
			return { lease: lease(row), free, leftMs: free ? 0 : Number(leftMs) };
		});
	}

	#acquire(name: string, owner: string, ttlMs: number): Promise<Lease | undefined> {
		return this.#run("acquire storage lease", () =>
			this.#sql.begin(async transaction => {
				let [created] = await transaction<LeaseRow[]>`
					INSERT INTO storage_leases (name, owner, fencing, expires_at)
					VALUES (
						${name}, ${owner}, 1,
						clock_timestamp() + (${ttlMs} * interval '1 millisecond')
					)
					ON CONFLICT (name) DO NOTHING
					RETURNING ${transaction.unsafe(LEASE_COLUMNS)}
				`;
				if (created) return lease(created);
				// Fenced writes hold FOR KEY SHARE on this row, which an UPDATE alone would
				// not wait for. FOR UPDATE keeps a takeover behind every write in flight.
				await transaction`SELECT name FROM storage_leases WHERE name = ${name} FOR UPDATE`;
				let [saved] = await transaction<LeaseRow[]>`
					UPDATE storage_leases
					SET
						owner = ${owner},
						fencing = CASE
							WHEN owner = ${owner} AND expires_at > clock_timestamp() THEN fencing
							ELSE fencing + 1
						END,
						expires_at = clock_timestamp() + (${ttlMs} * interval '1 millisecond')
					WHERE name = ${name}
						AND (expires_at <= clock_timestamp() OR owner = ${owner})
					RETURNING ${transaction.unsafe(LEASE_COLUMNS)}
				`;
				return saved ? lease(saved) : undefined;
			}));
	}

	#renew(held: Lease, ttlMs: number): Promise<Lease | undefined> {
		return this.#run("renew storage lease", async () => {
			let renewal = this.#renewal;
			let sql = renewal.sql;
			let stalled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let deadline = new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					stalled = true;
					reject(new Error(`no reply within ${LEASE_RENEW_STALL_MS} ms`));
				}, LEASE_RENEW_STALL_MS);
			});
			try {
				let [saved] = await Promise.race([
					sql.begin(async transaction => {
						// Lock first and check expiry afterwards. A single UPDATE that waited for the
						// row would keep its pre-wait expiry check unless the blocker changed the row,
						// so a takeover that only locked it could let an expired lease be extended.
						// FOR NO KEY UPDATE still does not wait for fenced writes' FOR KEY SHARE.
						await transaction`
							SELECT name FROM storage_leases WHERE name = ${held.name} FOR NO KEY UPDATE
						`;
						// The columns are spelled out: Bun registers a `transaction.unsafe` fragment as
						// a pending query that nothing awaits, so closing the stalled connection
						// would reject it as an unhandled rejection.
						return transaction<LeaseRow[]>`
							UPDATE storage_leases
							SET expires_at = clock_timestamp() + (${ttlMs} * interval '1 millisecond')
							WHERE name = ${held.name}
								AND owner = ${held.owner}
								AND fencing = ${held.fencing}
								AND expires_at > clock_timestamp()
							RETURNING name, owner, fencing, expires_at AS "expiresAt"
						`;
					}),
					deadline,
				]);
				return saved ? lease(saved) : undefined;
			} finally {
				clearTimeout(timer);
				if (stalled && this.#renewal === renewal) {
					// The server's statement timeout did not answer, so the connection is
					// presumed dead. The next attempt reconnects instead of queueing behind it.
					this.#renewal = leaseConnection(this.#url);
					void sql.close(FORCE_CLOSE).catch(() => {});
					// The server may never see that close. Its idle-in-transaction timeout should
					// already have ended an abandoned transaction; terminating it is a backstop.
					void this.#sql`
						SELECT pg_terminate_backend(pid)
						FROM pg_stat_activity
						WHERE application_name = ${renewal.name}
					`.catch(() => {});
				}
			}
		});
	}

	#release(held: Lease): Promise<boolean> {
		return this.#run("release storage lease", async () => {
			let released = await this.#sql<{ name: string }[]>`
				UPDATE storage_leases
				SET expires_at = to_timestamp(0)
				WHERE name = ${held.name} AND owner = ${held.owner} AND fencing = ${held.fencing}
				RETURNING name
			`;
			if (released.length === 0) return false;
			// Best-effort advisory wakeup strictly AFTER the release commits, bounded to
			// `LEASE_NOTIFY_TIMEOUT_MS` so a notification failure never rolls back release and a stalled
			// reply delays `cut.closeClients` by at most 200 ms.
			await notifyWithin(
				() => this.#sql`SELECT pg_notify(${LEASE_NOTIFY_CHANNEL}, ${held.name})`,
				LEASE_NOTIFY_TIMEOUT_MS,
			);
			return true;
		});
	}

	async #watchLease(
		name: string,
		onRelease: () => void,
		signal?: AbortSignal,
		onDrop?: (error: unknown) => void,
	): Promise<() => Promise<void>> {
		if (signal?.aborted) return async () => {};
		let tag = `chopin fence-v1 ${PROCESS} watch ${crypto.randomUUID().slice(0, 8)}`;
		let closed = false;
		let listener!: SQL;
		let stop = async () => {
			if (closed) return;
			closed = true;
			this.#leaseWatchers.delete(stop);
			signal?.removeEventListener("abort", onAbort);
			// Closing the dedicated session drops LISTEN server-side immediately without waiting on an
			// UNLISTEN round-trip on the takeover critical path.
			await listener.close({ timeout: 0 }).catch(() => {});
		};
		let onAbort = () => void stop();
		listener = new SQL(this.#url, {
			connectionTimeout: 5,
			idleTimeout: 0,
			max: 1,
			connection: fenceTagged(tag),
			onclose: error => {
				if (closed) return;
				closed = true;
				this.#leaseWatchers.delete(stop);
				signal?.removeEventListener("abort", onAbort);
				onDrop?.(error ?? new Error("lease listener connection closed"));
			},
		});
		this.#leaseWatchers.add(stop);
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			await listener.listen(LEASE_NOTIFY_CHANNEL, payload => {
				if (!closed && payload === name) onRelease();
			});
			if (closed) {
				await listener.close({ timeout: 0 }).catch(() => {});
				return async () => {};
			}
			return stop;
		} catch (error) {
			await stop();
			throw error;
		}
	}

	/** What a sign-out, or a rest of work on a login, needs: the writer lease, where one is given. */
	async #signOutLease(transaction: TransactionSQL, lease: Lease | undefined): Promise<void> {
		if (!lease) return;
		await this.#assertLease(transaction, lease).catch((err: unknown) => {
			throw unavailable("a sign-out needs the writer lease", err);
		});
	}

	/**
	 * Stores `credentials` as login `id`'s next revision where storage keeps `expectedRevision`
	 * (`SessionStore.rotate`); with `unclaimed`, only while no renewal has claimed that revision's
	 * refresh token (`SessionStore.reseal`). True where it stored them.
	 */
	async #storeRevision(
		sql: SQL,
		id: string,
		expectedRevision: number,
		credentials: SessionCredentials,
		createdAt: Date | undefined,
		unclaimed = false,
	): Promise<boolean> {
		let updated = await sql<{ id: string }[]>`
			UPDATE web_sessions
			SET secret_hash = CASE WHEN signed_out_at IS NULL THEN ${credentials.secretHash}::bytea END,
				credential_ciphertext = CASE
					WHEN signed_out_at IS NULL THEN ${credentials.ciphertext}::bytea
				END,
				credential_revision = CASE
					WHEN signed_out_at IS NULL THEN ${credentials.revision}::bigint
				END,
				-- A held login's stay where an earlier release never reads them.
				held_secret_hash = CASE
					WHEN signed_out_at IS NOT NULL THEN ${credentials.secretHash}::bytea
				END,
				held_ciphertext = CASE
					WHEN signed_out_at IS NOT NULL THEN ${credentials.ciphertext}::bytea
				END,
				held_revision = CASE
					WHEN signed_out_at IS NOT NULL THEN ${credentials.revision}::bigint
				END,
				created_at = COALESCE(${createdAt ?? null}::timestamptz, created_at),
				-- The next revision's refresh token is presented to nobody yet.
				presented = NULL, presented_at = NULL
			WHERE id = ${id}
				AND COALESCE(credential_revision, held_revision) = ${expectedRevision}
				${unclaimed ? sql`AND presented IS NULL` : sql``}
			RETURNING id
		`;
		return updated.length > 0;
	}

	/** Deletes these logins, with their rests and the Planner ownership they held; returns those deleted. */
	async #deleteSessions(transaction: TransactionSQL, ids: readonly string[]): Promise<string[]> {
		if (ids.length === 0) return [];
		await transaction`
			UPDATE agent_state
			SET owner_session_id = NULL, status = 'unavailable', updated_at = now()
			WHERE owner_session_id IN ${transaction(ids)}
		`;
		let deleted = await transaction<{ id: string }[]>`
			DELETE FROM web_sessions WHERE id IN ${transaction(ids)} RETURNING id
		`;
		return deleted.map(row => row.id);
	}

	/** Logins as read, each with the work resting on it now, where any does. */
	async #withRests(
		sql: SQL | TransactionSQL,
		sessions: StoredWebSession[],
	): Promise<StoredWebSession[]> {
		if (sessions.length === 0) return sessions;
		let rows = await sql<(RestRow & { sessionId: string })[]>`
			SELECT session_id AS "sessionId", ${sql.unsafe(REST_COLUMNS)}
			FROM login_rests
			WHERE session_id IN ${sql(sessions.map(value => value.id))}
			ORDER BY session_id, work, turn_session
		`;
		// Each login's list grows in place: a copy per row would make reading n rests take n² steps.
		let rests = new Map<string, LoginRest[]>();
		for (let row of rows) {
			let found = rests.get(row.sessionId);
			if (found) found.push(loginRest(row));
			else rests.set(row.sessionId, [loginRest(row)]);
		}
		return sessions.map(value => {
			let found = rests.get(value.id);
			return found ? { ...value, rests: found } : value;
		});
	}

	/**
	 * Throws unless `held` is the writer lease now, and keeps it so until this transaction ends.
	 *
	 * The lease row is held FOR KEY SHARE: that conflicts with a takeover's FOR UPDATE, so no new
	 * holder can commit while this write is in flight, but not with renewal's UPDATE of expires_at,
	 * which must never wait for a write.
	 *
	 * Fenced writes for one lease also take its advisory lock. By default (`exclusive`) a write takes
	 * it alone, so it runs after every other fenced write of the lease, as they did when each took
	 * the lease row FOR UPDATE. A `shared` write runs beside other shared ones, never beside an
	 * exclusive one; it is for a write that locks every row it reads to decide what it writes, as
	 * a document's commit locks its channel, so it relies on no other order.
	 */
	async #assertLease(
		transaction: TransactionSQL,
		held: Lease,
		mode: "exclusive" | "shared" = "exclusive",
	): Promise<void> {
		if (mode === "shared") {
			await transaction`SELECT pg_advisory_xact_lock_shared(2043237433, hashtext(${held.name}))`;
		} else {
			await transaction`SELECT pg_advisory_xact_lock(2043237433, hashtext(${held.name}))`;
		}
		let [locked] = await transaction<{ name: string }[]>`
			SELECT name
			FROM storage_leases
			WHERE name = ${held.name}
			FOR KEY SHARE
		`;
		if (!locked) throw new WriterLeaseLost(held.name);
		let [active] = await transaction<{ name: string }[]>`
			SELECT name
			FROM storage_leases
			WHERE name = ${held.name}
				AND owner = ${held.owner}
				AND fencing = ${held.fencing}
				AND expires_at > clock_timestamp()
		`;
		if (!active) throw new WriterLeaseLost(held.name);
	}
}
