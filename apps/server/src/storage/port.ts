import type {
	AddUserProject,
	AddUserProjectResult,
	AgentState,
	AiAttempt,
	AiAttemptResult,
	AiAttemptStart,
	AiCredentialRecord,
	AiModelTotals,
	AiPlaceholder,
	AllowedTeamRecord,
	AppendBackgroundJobProgress,
	AppendResearchAgentMessage,
	AppendResearchAgentMessageResult,
	AppendResearchTurn,
	AppendResearchTurnResult,
	BackgroundJob,
	BackgroundJobCursor,
	BackgroundJobDetail,
	BackgroundJobPage,
	BackgroundJobTarget,
	BaseAsk,
	BaseBuild,
	BasePush,
	BaseRecorded,
	BasesCollection,
	BuilderLeaseRecord,
	BuildHold,
	CancelBackgroundJob,
	CatchUpResult,
	ChannelAgent,
	ChannelArchive,
	ChannelArchiveInput,
	ChannelArchiveResult,
	ChannelDecisionCount,
	ChannelDelete,
	ChannelNeedsInput,
	ChannelNeedsResult,
	ChannelPage,
	ChannelRecord,
	ChannelScanCursor,
	ChannelScanPage,
	ChannelWidthInput,
	ChatQueueRow,
	ChatSessionState,
	ChatThreadRecord,
	ClaimBackgroundJobs,
	CollectionItem,
	CommitChannel,
	CommitResult,
	CompareNavigationResult,
	ConfirmResearchWorkspace,
	ConfirmResearchWorkspaceResult,
	CopilotAnswerRecord,
	CreateChannel,
	CreateMachine,
	CreateResearchWorkspace,
	CreateResearchWorkspaceResult,
	CreateWebSession,
	DecisionAnswer,
	DecisionHistoryQuery,
	DecisionHistoryRow,
	DecisionInboxQuery,
	DecisionInboxRow,
	DecisionSeen,
	DocumentCollection,
	DocumentRefOwner,
	DocumentVersion,
	EarlierRunner,
	EnqueueBackgroundJob,
	FailBackgroundJob,
	FixChannelOsInput,
	ForkCopy,
	ForkStarted,
	GitStagingRef,
	JsonValue,
	Lease,
	LeasePeek,
	LinkResearchTurnJob,
	LinkResearchTurnJobResult,
	MachineTokens,
	MachineVmProblem,
	McpInvocation,
	McpInvocationResult,
	McpInvocationScope,
	McpSession,
	MemoryImage,
	OAuthClientRecord,
	OAuthDeviceRecord,
	OAuthGrantRecord,
	PauseBackgroundJob,
	PendingMachineToken,
	PendingSystemInstruction,
	PlannerCatalog,
	PlannerCredential,
	PlannerLinkHold,
	PlannerModelChoice,
	PlannerRecord,
	PoolCaps,
	PoolImageChallenge,
	PoolImageChallengeUse,
	PoolImageReservation,
	PoolKeyChallenge,
	PoolOs,
	PoolPairingKey,
	PoolScalerToken,
	PoolSize,
	PoolStatusToken,
	PreReadCursor,
	PublishChannelDescription,
	PublishChannelDescriptionResult,
	PublishInitialResearchReport,
	PublishInitialResearchReportResult,
	PutChatAttachment,
	PutImage,
	PutUser,
	RecordDocumentVersion,
	RecordNavigationVisit,
	RenameChannel,
	RenameResult,
	RenewBackgroundJob,
	ReplaceChannel,
	RequeueBackgroundJob,
	ResearchTerminalRecovery,
	ResearchTurn,
	ResearchWorkspace,
	ResearchWorkspaceDetail,
	ResearchWorkspaceRepositoryList,
	ResearchWorkspaceSummary,
	ResetInitialResearchAttempt,
	ResetInitialResearchAttemptResult,
	Rested,
	RestTurn,
	ResumeBackgroundJob,
	SaveCheckpoint,
	SaveDecisionAnswer,
	SessionCredentials,
	SettleBackgroundJob,
	SignedOut,
	SnapshotAccess,
	SnapshotAttachState,
	SnapshotBase,
	SnapshotChange,
	SnapshotDeployment,
	SnapshotGeneration,
	SnapshotKeyPurpose,
	SnapshotState,
	SnapshotUsage,
	SnapshotView,
	StagedChatAttachments,
	StartResearchWorkspace,
	StartResearchWorkspaceResult,
	StoredChannel,
	StoredChatAttachment,
	StoredDocumentVersion,
	StoredImage,
	StoredMachine,
	StoredMachineDatabase,
	StoredPlannerLinkHold,
	StoredRepositoryLogin,
	StoredSnapshotBaseKey,
	StoredSnapshotKey,
	StoredWebSession,
	SummarizeDocumentVersion,
	SupersedeBackgroundJob,
	TranscriptEntryRow,
	UnfinishedCollection,
	UpdateAgentContext,
	UserNavigation,
	UserNavigationSnapshot,
	UserProject,
	UserRecord,
	WantedBase,
	WebSession,
} from "./model";
import type { PoolWork, PoolWorkRevoke } from "./pool-work";
import type { ExperimentStore } from "./experiments";
import type { ResourcesReport } from "@chopin/protocol/connector";

export interface UserStore {
	put(user: PutUser): Promise<UserRecord>;
	get(id: string): Promise<UserRecord | undefined>;
	/**
	 * The user each login names, in one read, compared case-insensitively as GitHub's logins are;
	 * a login nobody signed in under is left out. A login a person has given up stays on their row
	 * until they sign in again, so where two rows carry it the one saved last owns it.
	 */
	byLogins(logins: readonly string[]): Promise<UserRecord[]>;
}

/**
 * A login's sealed GitHub credentials, kept after its delete until its grant is revoked at GitHub:
 * every delete of a login that holds credentials owes one, in the same write.
 */
export type OwedRevocation = {
	/** The ended login, as its credentials are sealed for. */
	session: WebSession;
	credentials: SessionCredentials;
	/** The claim of an attempt that presented its refresh token to GitHub (`SessionStore.present`). */
	presented?: Uint8Array;
	endedAt: Date;
	/** How many times revoking it failed so far. */
	attempts: number;
};

/**
 * How a stored credential is sealed, read from its own bytes (`credentialForm`): `local` under
 * SESSION_ENCRYPTION_KEY alone, `kv:<key ID with its version>` under that Key Vault key version, or
 * `unknown` for bytes that name neither. `kv:*` names every Key Vault form at once, to fence and
 * count them all when the key is unset.
 */
export type CredentialForm = string;

/** What an attempt asks a provider for that can't be asked for again (`CustodyIntent`). */
export type CustodyKind =
	| "login-renewal"
	| "login-revocation"
	| "login-sign-in"
	| "ai-renewal"
	| "ai-sign-in";

/**
 * An attempt that asks a provider for something that can't be asked for again (a renewed or
 * revoked token, a one-use code's grant), recorded before it asks, under the form it prepared to
 * seal what it gets under. While it stands, that form's retirement isn't certified. Only the same
 * attempt removes it: as it stores what it got, as it learns for certain that nothing was given
 * (it asked nothing, or the provider refused outright), or as the provider confirms it revoked
 * what it got; else an operator who acknowledges its unknown outcome.
 */
export type CustodyIntent = {
	/** The attempt's own id, a UUID. */
	attempt: string;
	kind: CustodyKind;
	/** What the attempt stores into: a login by its id, or an AI credential by `userId\nprovider`. */
	table: "web_sessions" | "ai_credentials";
	row: string;
	form: CredentialForm;
	/**
	 * The writer lease its process holds as it asks: while that lease is held, the attempt may still
	 * store what it got, so its record isn't acknowledged.
	 */
	lease?: { name: string; fencing: number };
};

/** A custody record as storage keeps it. */
export type CustodyRecord = CustodyIntent & {
	createdAt: Date;
	/** Since when its attempt can't tell what the provider did: its answer was lost. */
	unknownAt?: Date;
	/** The process that wrote it, as its connections name it. */
	process?: string;
	/**
	 * Whether that process may still act: it is connected to storage, or still holds the writer lease
	 * it held as it asked. Its attempt may then still store what it got, as one waiting for Key Vault
	 * does, so the record isn't acknowledged.
	 */
	running: boolean;
};

/**
 * A claim of a login's refresh token that a session of an earlier release made (one not tagged as
 * this release's), kept until that very claim's attempt clears it, or an operator resolves it.
 */
export type LegacyClaim = {
	sessionId: string;
	claim: Uint8Array;
	recordedAt: Date;
	/** The `application_name` of the session that made it. */
	applicationName: string;
};

/** A database connection, other than this one, that isn't tagged as this release's. */
export type UntaggedConnection = {
	pid: number;
	applicationName: string;
	client?: string;
	connectedAt?: Date;
	lastQueryAt?: Date;
};

/** Every column that holds a sealed credential. */
export type SealedColumn =
	| "web_sessions.credential_ciphertext"
	| "web_sessions.held_ciphertext"
	| "revocations_owed.ciphertext"
	| "repository_logins.ciphertext"
	| "ai_credentials.ciphertext"
	| "ai_credentials.tokens"
	| "machines.credential_ciphertext"
	| "machine_databases.ciphertext"
	| "machine_databases.candidate_ciphertext";

/**
 * The columns whose values the job that moves stored credentials (`CredentialMoves`) writes with
 * `CredentialFormStore.move`. AI credentials are moved by their own store, which keeps their
 * account binding, and the machine columns, which nothing seals today, never move.
 */
export type MovableColumn =
	| "web_sessions.credential_ciphertext"
	| "web_sessions.held_ciphertext"
	| "revocations_owed.ciphertext"
	| "repository_logins.ciphertext";

/** A sealed value storage keeps: its column, its row's key, and its bytes. */
export type SealedValue = { column: SealedColumn; key: string; bytes: Uint8Array };

/** How many of a column's values the census found, with the keys of the first of their rows. */
export type CensusCount = { column: SealedColumn; count: number; rows: string[] };

/**
 * What still keeps a form from being retired, read in one snapshot (`CredentialFormStore.census`).
 * It certifies the form only with `fencedAt` set and every list empty.
 */
export type CredentialCensus = {
	form: CredentialForm;
	/** When its retirement began (step 1), if it has. */
	retiringSince?: Date;
	/** When it was fenced (step 2), if it was: a census before then certifies nothing. */
	fencedAt?: Date;
	/** Values sealed under it (for `kv:*`, under any Key Vault form), by column. */
	sealed: CensusCount[];
	/** Values whose bytes name no form, by column. */
	unknown: CensusCount[];
	/**
	 * Every form stored values are sealed under now, in every column, `unknown` included, the most
	 * used first: so a form mistyped for the one in use is seen.
	 */
	inUse: { form: CredentialForm; count: number }[];
	/** Custody records under it, the oldest first. */
	custody: CustodyRecord[];
	/** Claims of earlier releases' sessions still open, the oldest first. */
	legacyClaims: LegacyClaim[];
	/** Connections of earlier releases, or other processes, open now. */
	untagged: UntaggedConnection[];
};

/**
 * Retiring a credential form, and the custody records that keep a retirement from losing what an
 * attempt got from a provider. Storage orders every sealed write, every custody record and every
 * claim of a refresh token against each step, whichever release makes them.
 */
export interface CredentialFormStore {
	/**
	 * Records `intent` before its attempt asks the provider anything. Throws `CredentialFormFenced`,
	 * recording nothing, where its form is fenced: the attempt then asks nothing.
	 */
	intend(intent: CustodyIntent): Promise<void>;
	/** Removes `attempt`'s record, by that attempt alone. True where there was one. */
	settle(attempt: string): Promise<boolean>;
	/**
	 * Whether `attempt`'s record still stands: an attempt that lost the answer to its own store reads
	 * whether that store went through, as only it, in the same write, removes its record.
	 */
	standing(attempt: string): Promise<boolean>;
	/**
	 * Marks `attempt`'s record as one whose outcome isn't known: it stays until acknowledged, and what
	 * its attempt got is never stored after (`SessionStore.rotate`). Waits for a write under way that
	 * removes it. True where it stood, and is marked; false where it is gone.
	 */
	unknown(attempt: string): Promise<boolean>;
	/** Every custody record standing, the oldest first. */
	custody(): Promise<CustodyRecord[]>;
	/**
	 * Step 1 of retiring `form`: once every claim of a refresh token under way has committed or
	 * failed, records the retirement. From then on a session that isn't this release's claims none.
	 */
	retire(form: CredentialForm): Promise<Date>;
	/**
	 * Step 2: once every write of a value sealed under `form` under way has committed or failed,
	 * fences it, so storage refuses every later one (`CredentialFormFenced`). Only after step 1, and
	 * only while no claim of an earlier release's session is open: else nothing is fenced and those
	 * claims are returned.
	 */
	fence(form: CredentialForm): Promise<{ fencedAt: Date } | { legacyClaims: LegacyClaim[] }>;
	/** Step 3: what still keeps `form` from being retired, read in one snapshot. */
	census(form: CredentialForm): Promise<CredentialCensus>;
	/**
	 * An operator's acknowledgement that `attempt`'s outcome is unknown and what it got, if anything,
	 * is lost: its record goes, in one write, where its attempt marked it unknown, or where the
	 * operator confirms its process `stopped` and that process neither is connected nor holds the
	 * writer lease it held (`acknowledged`). Otherwise it stays: `running` while its process may still
	 * act, as it may yet store what it got; `unconfirmed` where it doesn't, but nobody confirmed it
	 * stopped, as a process can be cut off from storage for a while; `none` where there is no record.
	 */
	acknowledge(
		attempt: string,
		stopped?: boolean,
	): Promise<"acknowledged" | "running" | "unconfirmed" | "none">;
	/**
	 * An operator's acknowledgement that the earlier release's claims on login `sessionId` are
	 * resolved, as its process is gone: they go. How many went.
	 */
	acknowledgeLegacy(sessionId: string): Promise<number>;
	/**
	 * Resolves every claim of earlier releases' sessions, where no such session is connected now: an
	 * operator calls it once no earlier release runs or can start again. Where one is connected,
	 * nothing is resolved and those connections are returned.
	 */
	quiesced(): Promise<{ resolved: number } | { untagged: UntaggedConnection[] }>;
	/** Ends `form`'s retirement, and lifts its fence: as an operator gives it up. */
	unretire(form: CredentialForm): Promise<void>;
	/** Every form whose retirement has begun (`retire`) and not been given up, the earliest first. */
	retiring(): Promise<CredentialForm[]>;
	/**
	 * Up to `limit` values of `column` sealed under a form one of `forms` covers (`kv:*`, every Key
	 * Vault form), with row keys after `after`, in key order: what the job that moves stored
	 * credentials reads (`CredentialMoves`).
	 */
	unmoved(
		column: SealedColumn,
		forms: readonly CredentialForm[],
		after: string | undefined,
		limit: number,
	): Promise<SealedValue[]>;
	/**
	 * Writes `bytes`, what `value` holds sealed again under another form, in its place, only while its
	 * column still holds exactly `value.bytes`, and changes nothing else of its row: a write that
	 * landed meanwhile stands. With `lease`, only while it is held. True where it wrote it.
	 */
	move(
		value: SealedValue & { column: MovableColumn },
		bytes: Uint8Array,
		lease?: Lease,
	): Promise<boolean>;
}

/** The revocations owed for ended logins (`OwedRevocation`), worked through by the writer. */
export interface RevocationOwedStore {
	/** Up to `limit` owed revocations due by `now`, the oldest first. */
	due(now: Date, limit: number): Promise<OwedRevocation[]>;
	/**
	 * Claims, as `SessionStore.present` does, that an attempt to revoke `sessionId`'s grant presents
	 * its refresh token to GitHub: only while storage owes the `revision` of its credentials the
	 * attempt read, and records no claim. Under the writer lease; true where it recorded it. When it
	 * was recorded is storage's clock: `now` for storage kept in one process, the database's own.
	 * With `intent`, the attempt's custody record is written in the same write, and only with the
	 * claim; where its form is fenced, nothing is and it throws `CredentialFormFenced`.
	 */
	present(
		sessionId: string,
		revision: number,
		claim: Uint8Array,
		lease: Lease,
		now: Date,
		intent?: CustodyIntent,
	): Promise<boolean>;
	/**
	 * Clears `claim` where it is still exactly what `sessionId` records, with the custody record of
	 * `attempt`, its attempt, in the same write.
	 */
	unpresent(sessionId: string, claim: Uint8Array, attempt?: string): Promise<void>;
	/**
	 * Keeps `credentials`, the grant GitHub gave the attempt that recorded `claim`, sealed in place of
	 * what was owed, with no claim, before that grant is revoked: a revocation that fails then is tried
	 * again with it. Only while `claim` is still exactly what is recorded, which only its attempt
	 * made: so with or without the writer lease, as an attempt keeps what it learned though its
	 * process has let the lease go meanwhile. Where it keeps it, the custody record of `attempt`, the
	 * attempt that got it, goes in the same write; with `attempt`, it keeps nothing unless that record
	 * stands unmarked, as `SessionStore.rotate`.
	 */
	restage(
		sessionId: string,
		claim: Uint8Array,
		credentials: SessionCredentials,
		attempt?: string,
	): Promise<boolean>;
	/**
	 * Takes over `from`, a claim on `sessionId`'s refresh token at `revision` that an attempt made and
	 * recorded no outcome of, for `to`, a new attempt's: only while `from` is still exactly what is
	 * recorded, and was recorded at least `olderThanMs` before, both by storage's clock alone, so no
	 * process's clock decides it. Under the writer lease; true where it took it over. With `intent`,
	 * as `present`.
	 */
	reclaim(
		sessionId: string,
		revision: number,
		from: Uint8Array,
		to: Uint8Array,
		olderThanMs: number,
		lease: Lease,
		now: Date,
		intent?: CustodyIntent,
	): Promise<boolean>;
	/** Puts `sessionId` off until `nextAt`, counting the attempt that failed. Under the writer lease. */
	failed(sessionId: string, nextAt: Date, lease: Lease): Promise<void>;
	/** What is owed for `sessionId`'s ended login, if anything. */
	get(sessionId: string): Promise<OwedRevocation | undefined>;
	/**
	 * What was owed for `sessionId` as `covered` describes it, the `revision` of its credentials with
	 * `claim` (none where undefined), is revoked, or nothing is left of it to revoke: removed only
	 * while storage still owes exactly that, so a grant kept in its place since (`restage`), or a
	 * claim made since, stays owed. Under the writer lease; true where it removed it. The custody
	 * record of `attempt`, an attempt whose outcome this settles, goes in the same write.
	 */
	done(
		sessionId: string,
		covered: { revision: number; claim?: Uint8Array },
		lease: Lease,
		attempt?: string,
	): Promise<boolean>;
	/** How many are owed, and since when the oldest. */
	count(): Promise<{ count: number; oldest?: Date }>;
}

export interface SessionStore {
	/** Creates `session`; the custody record of `attempt`, the sign-in that got it, goes with it. */
	create(session: CreateWebSession, attempt?: string): Promise<void>;
	/**
	 * Creates the login `session`, whose authorization GitHub gave by `authorizedAt`, unless GitHub
	 * refused its person at or after then (`GitHubRefusalStore.lastRefusedAt`): checked and created in
	 * one step ordered with a refusal of theirs, so neither misses the other. True where it created it,
	 * and then the custody record of `attempt` goes in the same write.
	 */
	createAuthorized(
		session: CreateWebSession,
		authorizedAt: Date,
		attempt?: string,
	): Promise<boolean>;
	get(id: string, now: Date): Promise<StoredWebSession | undefined>;
	/**
	 * Every login unexpired at `now` whose credentials storage keeps sealed, newest first, but none
	 * of a person GitHub refused since they last signed in (`GitHubRefusalStore`): what a process
	 * that takes the writer lease restores for its people's Planners and background work.
	 */
	sealed(now: Date): Promise<StoredWebSession[]>;
	/**
	 * The newest `limit` logins of `userId` unexpired at `now` whose credentials storage keeps
	 * sealed, newest first, refused or not.
	 */
	sealedOf(userId: string, now: Date, limit: number): Promise<StoredWebSession[]>;
	/**
	 * Whether `userId` has a login unexpired at `now` that no browser signed out of, refused or not.
	 * A login kept after its sign-out for work resting on it (`signOut`) doesn't count.
	 */
	signedIn(userId: string, now: Date): Promise<boolean>;
	/**
	 * Replaces a login's credentials if storage still keeps `expectedRevision` of them. With `lease`, it
	 * does so only while that lease is held, checked in the same transaction; once the lease has passed,
	 * it rotates nothing and throws unavailable. With `createdAt`, the login is taken as made then too,
	 * in the same write: an earlier time than it had, for one a process whose clock ran ahead made.
	 * Where it replaces them, the custody record of `attempt`, the renewal that got them, goes in the
	 * same write; with `attempt`, it replaces nothing unless that record stands unmarked: one marked
	 * unknown, or gone, was let go of (`CredentialFormStore.unknown`).
	 */
	rotate(
		id: string,
		expectedRevision: number,
		credentials: SessionCredentials,
		lease?: Lease,
		createdAt?: Date,
		attempt?: string,
	): Promise<boolean>;
	/**
	 * Stores a login's credentials sealed again, the same tokens as the next revision, as `rotate`
	 * does, but only while no renewal has claimed `expectedRevision`'s refresh token (`present`): a
	 * claim stands until that renewal stores what GitHub gave it, which a write here would refuse, so
	 * the token GitHub spent would stay stored with nothing to stop it being presented again. True
	 * where it stored them; "claimed" where storage keeps `expectedRevision` with a claim, and nothing
	 * changed; false where it keeps that revision no more.
	 */
	reseal(
		id: string,
		expectedRevision: number,
		credentials: SessionCredentials,
	): Promise<boolean | "claimed">;
	/**
	 * Deletes a login as it ends. Unless it has expired by `now` (when given), which isn't its
	 * person's doing, every OAuth grant it approved ends at `now` and it approves none again, in
	 * the same write; `deleteExpired` ends no grant either. With `lease`, it deletes only while that
	 * lease is held, checked in the same transaction, so a process taking the lease over waits for
	 * it and can't restore what it deleted; once the lease has passed, it deletes nothing and throws
	 * unavailable.
	 */
	delete(id: string, lease?: Lease, now?: Date): Promise<boolean>;
	/**
	 * Claims, for a renewal of login `id` at `revision`, that it presents a refresh token to GitHub:
	 * `claim` begins with that token's SHA-256 and is unique to the attempt. Recorded before GitHub is
	 * asked, only while storage keeps that revision and records no claim for it, so a token GitHub may
	 * have spent is never presented again. Cleared as the next revision is stored (`rotate`). True
	 * where it recorded it. When it was recorded is storage's clock: `now` for storage kept in one
	 * process, the database's own; a delete carries it into what is owed. With `intent`, the
	 * renewal's custody record is written in the same write, and only with the claim; where its form
	 * is fenced, nothing is and it throws `CredentialFormFenced`.
	 */
	present(
		id: string,
		revision: number,
		claim: Uint8Array,
		lease: Lease | undefined,
		now: Date,
		intent?: CustodyIntent,
	): Promise<boolean>;
	/**
	 * Clears `claim` where it is still exactly what login `id` records, for an attempt that asked
	 * GitHub nothing after all, or that GitHub refused outright; with the custody record of
	 * `attempt`, that attempt, in the same write.
	 */
	unpresent(id: string, claim: Uint8Array, attempt?: string): Promise<void>;
	/**
	 * Deletes every login of `userId`'s that GitHub's refusal of them covers, begun no later than it
	 * was recorded, only while that refusal still stands, checked in the same transaction, so a
	 * sign-in that ends the refusal meanwhile keeps every login. With `notAfter`, only logins begun by
	 * then too. Returns the ids it deleted, and those of `held` storage keeps no more, as it keeps them
	 * once any write to them under way, such as an earlier delete whose answer was lost, has finished.
	 * With `lease`, only while that lease is held; past it, it deletes nothing and throws unavailable.
	 */
	deleteRefusedOf(
		userId: string,
		held: readonly string[],
		options?: { lease?: Lease; notAfter?: Date },
	): Promise<{ deleted: string[]; absent: string[] }>;
	deleteExpired(now: Date): Promise<number>;
	/**
	 * Records that `work` rests on login `id` for `turn` of an agent session, in one write that first
	 * checks the login is unexpired at `now` and still has its cookie (it isn't held), with the login
	 * read under a lock that a sign-out of it waits on. Every rest of the same agent session's other
	 * turns, on any login, goes in the same write, with any held login it leaves with no rest
	 * (`ended`): a session runs one turn at a time. A login keeps one rest of a `work` per agent
	 * session. Each write of a rest gets a new id (`restId`). Rests of one agent session are written
	 * one at a time. With `lease`, only while it is held; otherwise unavailable.
	 */
	rest(id: string, work: string, turn: RestTurn, now: Date, lease?: Lease): Promise<Rested>;
	/**
	 * Removes the rest on login `id` that the write `restId` made, only while it is still that write;
	 * a held login left with no rest is deleted in the same write. True where the login was deleted.
	 * With `lease`, only while it is held.
	 */
	unrest(id: string, restId: string, lease?: Lease): Promise<boolean>;
	/**
	 * A browser's sign-out of login `id`, in one write: kept, without its cookie, while work rests
	 * on it (`held`, from `now`, or as an earlier sign-out of it kept it), else deleted as `delete`
	 * does. Either way, in the same write, every
	 * OAuth grant the login approved ends and it approves none again. With `lease`, only while it is
	 * held, checked in the same write; once it has passed, nothing changes and it throws unavailable.
	 */
	signOut(id: string, now: Date, lease?: Lease): Promise<SignedOut>;
	/**
	 * Signs `userId` out everywhere at `now`, in one write: deletes every login of theirs, held or
	 * not, ends every OAuth grant of theirs, and keeps their sign-out pending as `operation`, in place
	 * of any pending before it: until that operation finishes it (`finishSignOutEverywhere`), every
	 * launch of theirs is refused (`signedOutEverywhereAt` says `"pending"`). Returns the deleted
	 * logins' ids. With `lease`, only while it is held.
	 */
	deleteForUser(userId: string, now: Date, lease?: Lease, operation?: string): Promise<string[]>;
	/**
	 * Finishes `userId`'s sign-out everywhere pending as `operation`, at `at` or at their last finished
	 * one's time where that is later: from then on, every launch of theirs that started at or before
	 * it is refused, and none after it. False, and nothing changes, where `operation` isn't the one
	 * pending. With `lease`, only while it is held.
	 */
	finishSignOutEverywhere(
		userId: string,
		operation: string,
		at: Date,
		lease?: Lease,
	): Promise<boolean>;
	/**
	 * Every sign-out everywhere pending, by person and the operation that may finish it, as a writer
	 * that stopped before finishing one left it.
	 */
	pendingSignOutsEverywhere(): Promise<Array<{ userId: string; operation: string }>>;
	/**
	 * When `userId` was last signed out everywhere (`deleteForUser`): `"pending"` while that is
	 * being finished, nothing if never.
	 */
	signedOutEverywhereAt(userId: string): Promise<Date | "pending" | undefined>;
	/**
	 * Where `userId` stands against signing out everywhere: when they last were (as
	 * `signedOutEverywhereAt`), and their generation, which grows as each sign-out everywhere is
	 * written (`deleteForUser`) and again as it is finished (`finishSignOutEverywhere`); 0 if never.
	 * A launch keeps the generation it read before its person's sign-in was last checked for it.
	 */
	signOutStanding(userId: string): Promise<{ at?: Date | "pending"; generation: number }>;
	/**
	 * Release all Planner owners; retain only unexpired sessions with encrypted credentials, and of
	 * the held ones only those some work still rests on. A document whose persisted Planner hold
	 * names a retained session keeps that owner.
	 */
	reset(
		now: Date,
		lease: Lease,
		leaseTtlMs: number,
	): Promise<{ deleted: number; lease: Lease }>;
}

/** Paired local agents. Credentials rotate by revision and never outlive revocation. */
export interface MachineStore {
	/**
	 * Throws a conflict for a machine of a `resourceId` that paired before, even as a machine since
	 * revoked, or that was fenced: an Azure VM pairs by its attestation once.
	 */
	create(
		machine: CreateMachine,
		challenge?: PoolImageChallengeUse,
		snapshotEnrollment?: boolean,
	): Promise<void>;
	reservePoolImageChallenge(
		challenge: PoolKeyChallenge,
		now: Date,
	): Promise<PoolImageReservation>;
	poolVmCanPair(resourceId: string): Promise<boolean>;
	/**
	 * Map an Azure VM for pairing, or remove its mapping and fence its UUID, for the scaler whose token
	 * has this digest. The token is checked in the same write: once its revocation is stored, no
	 * mapping or fence of its is (`"unauthorized"`). `scaleSet`, lower-cased, is the Flexible scale set
	 * Azure says the VM belongs to, or none, fixed when the VM is first mapped: a repeat saying another,
	 * or one where the first said none, is refused (`"scale-set-fixed"`). A VM UUID that paired or was
	 * removed is never mapped again (`"vm-used"`), so no machine that ever ran is made a copier.
	 */
	registerPoolVm(
		scaler: Uint8Array,
		resourceId: string,
		vmId: string,
		createdAt?: Date,
		scaleSet?: string,
	): Promise<boolean | "unauthorized" | "vm-used" | "scale-set-fixed">;
	/**
	 * The Flexible scale set the scaler said pool machine `machineId`'s VM belongs to when it mapped it,
	 * for the VM the machine paired as; none where it said none, or the machine paired with no VM.
	 */
	poolVmScaleSet(machineId: string): Promise<string | undefined>;
	removePoolVm(
		scaler: Uint8Array,
		resourceId: string,
		vmId: string,
	): Promise<boolean | "unauthorized">;
	poolImageChallenge(nonce: string, now: Date): Promise<PoolImageChallenge | undefined>;
	bindPoolImageKey(
		machine: Pick<StoredMachine, "id" | "tokenHash">,
		vmId: string,
		publicKey: string,
		challenge: PoolImageChallengeUse,
		now: Date,
	): Promise<boolean>;
	/**
	 * Fence the Azure VM `resourceId` (lower-cased), so it never pairs by its attestation, unless a
	 * live machine paired as it, whose id is returned. One whose machine was revoked or retired
	 * never pairs again either, and reads as fenced. Fencing one fenced already is no change.
	 */
	fenceResource(
		resourceId: string,
		now: Date,
		windows?: boolean,
	): Promise<{ machineId?: string; uuidRequired?: true }>;
	get(id: string): Promise<StoredMachine | undefined>;
	/**
	 * The machine, and GitHub's refusal of `userId` as `GitHubRefusalStore.refusal` and `pending`
	 * read it, read together in one step: for a check that needs both as they were at one moment.
	 * Nothing for a machine there is no record of.
	 */
	getWithRefusal(id: string, userId: string): Promise<MachineWithRefusal>;
	/**
	 * The machine whose token, or pending token, has this hash. Revoked machines are returned too, so
	 * callers can tell revocation apart.
	 */
	byToken(tokenHash: Uint8Array): Promise<StoredMachine | undefined>;
	/** An owner's unrevoked machines, most recently paired first. */
	list(userId: string): Promise<StoredMachine[]>;
	/** Every unrevoked pool machine, most recently paired first. */
	pool(): Promise<StoredMachine[]>;

	/**
	 * Record contact. Each write a machine's token asks for, as this one, takes `tokenHash`, that
	 * token's hash, and writes only while it is still the live machine's token, checked in the same
	 * write, so one that started before the token was replaced never lands after.
	 */
	seen(id: string, now: Date, tokenHash?: Uint8Array): Promise<void>;
	/**
	 * Issue `pending` to replace the live machine's token, in place of any pending before it, while
	 * its token and pending token are still `expected`'s: true only for the one of concurrent calls
	 * that did.
	 */
	issueToken(id: string, expected: MachineTokens, pending: PendingMachineToken): Promise<boolean>;
	/**
	 * The live machine's pending token becomes its token, and the one it replaces stops naming it,
	 * while its tokens are still `expected`'s and its pending token was issued after
	 * `expected.issuedAfter`: true only for the one of concurrent calls that did.
	 */
	replaceToken(
		id: string,
		expected: MachineTokens & { pendingHash: Uint8Array; issuedAfter: Date },
	): Promise<boolean>;
	/**
	 * True only for the call that revoked the owner's live machine. Revoking ends its launches' AI
	 * authority, which only the writer lease's holder counts, so it is written under `lease`, checked
	 * in the same transaction: a process that no longer holds it is refused with a conflict. With
	 * `token`, as the machine revoking itself, only while that is its token, or its pending token
	 * issued after `token.pendingAfter`, checked in the same write.
	 */
	revoke(
		lease: Lease,
		id: string,
		userId: string,
		now: Date,
		token?: { hash: Uint8Array; pendingAfter: Date },
	): Promise<boolean>;
	/**
	 * True only for the call that revoked a live pool machine, as an operator does; written under
	 * `lease`, as `revoke` is, and with `token` as it. Nobody's own `revoke` reaches a pool machine.
	 */
	revokePool(
		lease: Lease,
		id: string,
		now: Date,
		token?: { hash: Uint8Array; pendingAfter: Date },
	): Promise<boolean>;
	/**
	 * Every instance of work whose row names live pool machine `id` (`PoolWork`), as an operator's
	 * inventory names it; none for a machine that isn't one.
	 */
	poolWork(id: string): Promise<PoolWork | undefined>;
	/**
	 * Revoke live pool machine `id`, as `revokePool` does with no token, only while its work, read in
	 * the same transaction with the machine's row held, hashes to `expectWorkHash`; else revoke
	 * nothing and answer the work as it is. With `signer`, its snapshot signer is revoked in that
	 * transaction too, as `revokeSnapshotSigner` does.
	 */
	revokePoolIfWork(
		lease: Lease,
		id: string,
		now: Date,
		expectWorkHash: string,
		signer: boolean,
	): Promise<PoolWorkRevoke>;
	/**
	 * Record why a live machine can't run agents in microVMs, or with none clear it. A revoked
	 * machine keeps what it had.
	 */
	vmProblem(id: string, problem?: MachineVmProblem, tokenHash?: Uint8Array): Promise<void>;
	/**
	 * Record what a live machine's connector reports of its host and the limits it applies, or with
	 * none forget it. A revoked machine keeps what it had.
	 */
	reportResources(id: string, report?: ResourcesReport, tokenHash?: Uint8Array): Promise<void>;
	/**
	 * Record the capability labels a live machine's connector reports, or with none forget them. A
	 * revoked machine keeps what it had.
	 */
	reportCapabilities(id: string, capabilities?: string[], tokenHash?: Uint8Array): Promise<void>;
	/**
	 * Mark a live pool machine draining from `at`, or with none lift the mark; false for anything
	 * else.
	 */
	drain(id: string, at?: Date): Promise<boolean>;
	/**
	 * Lease a live, unleased, unspent pool machine that isn't draining as `runner`'s, from `now`,
	 * written under `lease`:
	 * true only for the call that leased it. False for anything else, and while another machine is
	 * a live (unspent) runner of the same key: a key has one live runner at a time.
	 *
	 * With `within`, its caller waits that many milliseconds at most: storage that hasn't written
	 * the lease by then throws `WriteGivenUp`. Where the write hadn't begun, nothing was written;
	 * otherwise it may still land until its `ended` settles.
	 */
	lease(
		lease: Lease,
		id: string,
		runner: { key: string; document: string; userId: string },
		now: Date,
		within?: number,
	): Promise<boolean>;
	/**
	 * Lease a live, unleased, unspent pool machine that isn't draining, has a registered helper key
	 * and still has `tokenHash` as its token, as the builder of `builder`, written under `lease` with
	 * the builder lease itself: true only for the call that leased it, false for anything else. A
	 * machine leased so is never leased again, as a runner or a builder. The lease runs from storage's
	 * own clock as it writes (the database's; `now` only for storage with no clock of its own), for as
	 * long as `builder` says (none for a length that isn't positive), and `builderLease` reads it back
	 * as stored. Where `everyMs` is given, as for a build a push asked for, not while a builder lease
	 * of the same repository, OS and image started within `everyMs` by storage's own clock (`now`
	 * where it has none).
	 */
	leaseBuilder(
		lease: Lease,
		builder: BuilderLeaseRecord,
		now: Date,
		tokenHash: Uint8Array,
		everyMs?: number,
	): Promise<boolean>;
	/** The builder lease `id`, if one was written. */
	builderLease(id: string): Promise<BuilderLeaseRecord | undefined>;
	/**
	 * Builder lease `id` as storage's own clock finds it (the database's, so no server process's clock
	 * decides it; `now` only for storage with no clock of its own, kept by one process): `recorded`
	 * where a base was recorded for it; else, while it is unexpired and its machine is still its
	 * builder, neither spent nor revoked, the milliseconds it has left; else none. What a restart reads
	 * a builder back by.
	 */
	builderLeaseState(
		id: string,
		now: Date,
	): Promise<{ recorded: true } | { leftMs: number } | undefined>;
	/**
	 * The milliseconds builder lease `id` has left, in one read, while it is open: unexpired by
	 * storage's own clock (`now` only for storage with no clock of its own), its machine still its
	 * builder, unspent and unrevoked, with `tokenHash` still its token, and no base recorded for it.
	 * None otherwise.
	 */
	builderHolds(id: string, tokenHash: Uint8Array, now: Date): Promise<number | undefined>;
	/**
	 * Spend the builder of builder lease `id` at `now`, written under `lease`, only while that lease is
	 * open as `builderHolds` says, with its machine's row held so that a token replaced at the same time
	 * is replaced before or after, never during: true only for the call that spent it. With `too-large`,
	 * its build ended as its pool image helper found the base too large to check, kept with the lease
	 * in the same write (`baseTooLarge`).
	 */
	endBuilder(
		lease: Lease,
		id: string,
		now: Date,
		tokenHash: Uint8Array,
		reason?: "too-large",
	): Promise<boolean>;
	/**
	 * What is left, in milliseconds, of the `retryMs` after the newest builder lease of `key` ended with
	 * no base, by storage's own clock (`now` only for storage with no clock of its own): ended as its
	 * builder reported (`endBuilder`), or as its lease ran out, its machine not spent or revoked while
	 * it was open: such a machine was lost, and its build is asked for again at once (`spend` and the
	 * revocations keep that, by the same clock, as they write). With it, the revision of the wanted
	 * base that build was for, if a push asked for it. None where that lease recorded a base, hasn't
	 * ended, its machine was lost, or the time has passed. Whichever process holds the writer lease
	 * waits it out before asking for that base again.
	 */
	baseRetryLeft(
		key: { repositoryId: string; os: PoolOs; image: string },
		retryMs: number,
		now: Date,
	): Promise<{ leftMs: number; wantedRevision?: number } | undefined>;
	/**
	 * Whether builders on two distinct attested pool VMs (`vmId`) said `key`'s base at `commit` was
	 * too large for their pool image helper to check (`endBuilder`), and no builder lease at that
	 * commit leased since recorded a base. One VM's word, however often it is paired again, never is.
	 */
	baseTooLarge(
		key: { repositoryId: string; os: PoolOs; image: string },
		commit: string,
	): Promise<boolean>;
	/**
	 * Record `base` for its builder lease, written under `lease`, only while that builder lease is
	 * unexpired by storage's own clock as it writes (`now` only for storage with no clock of its own),
	 * its machine is still its
	 * builder, unspent and unrevoked, with `tokenHash` still its token (its row held, as `endBuilder`
	 * holds it, against a token replaced meanwhile), and `base` names the lease's
	 * repository, OS, image, machine and key: `recorded` for the one call that wrote it, `already`
	 * once its lease has a base, `refused` otherwise. One base per builder lease, ever.
	 */
	recordBase(
		lease: Lease,
		base: SnapshotBase,
		now: Date,
		tokenHash: Uint8Array,
	): Promise<BaseRecorded>;
	/**
	 * The base a Planner of `repositoryId` on `os` and `image` starts from: the last recorded with
	 * its repository's setup, else the last recorded as a plain clone; none if none was recorded.
	 */
	currentBase(repositoryId: string, os: PoolOs, image: string): Promise<SnapshotBase | undefined>;
	/**
	 * The current base (`currentBase`), and whether it was recorded `everyMs` or more ago, as
	 * storage's own clock says: the database's, which also stamped it, so no server process's clock
	 * decides when a base is built again. `now` is that clock only for storage that has no clock of
	 * its own, kept by one process.
	 */
	currentBaseDue(
		repositoryId: string,
		os: PoolOs,
		image: string,
		everyMs: number,
		now: Date,
	): Promise<{ base: SnapshotBase; due: boolean } | undefined>;
	/** The base `id`, if it was recorded, whatever base is current now. */
	base(id: string): Promise<SnapshotBase | undefined>;
	/** Every builder lease, with its base if one was recorded, and whether it is open at `now`. */
	baseBuilds(now: Date): Promise<BaseBuild[]>;
	/**
	 * Record, under `lease`, that a Planner asked for `ask`'s base, at the store's time (`ask.askedAt`
	 * where it has no clock of its own): of two asks for a base, the one the store takes later sets
	 * its time and the repository's name, whatever time each process's clock read.
	 */
	baseAsked(lease: Lease, ask: BaseAsk): Promise<void>;
	/**
	 * The bases asked for in the `activeMs` before the store's time (`now` where it has no clock of
	 * its own), of `repositoryId` only where it is given.
	 */
	baseAsks(now: Date, activeMs: number, repositoryId?: string): Promise<BaseAsk[]>;
	/**
	 * Keep `push` for the writer to build from (`takeBasePushes`), by any process, at the store's time
	 * (`push.receivedAt` where it has no clock of its own): `recorded` for the one call that kept it,
	 * `duplicate` where the same push of the repository was kept before (a delivery again, or a
	 * replay), `unasked` where no Planner asked for one of its bases in the `activeMs` before then,
	 * and nothing is kept.
	 */
	basePushed(push: BasePush, activeMs: number): Promise<"recorded" | "duplicate" | "unasked">;
	/**
	 * Under `lease`, in one write, at the store's time (`now` where it has no clock of its own): each
	 * push kept and not taken yet is taken once, and asks for each base of its repository a Planner
	 * asked for in the `activeMs` before then to be built again (`wantedBases`). Taken pushes kept
	 * more than `forgetMs` before then are forgotten. Resolves with how many pushes it took.
	 */
	takeBasePushes(lease: Lease, now: Date, activeMs: number, forgetMs: number): Promise<number>;
	/**
	 * The bases taken pushes ask to be built again, until `fulfilBase`, with how long ago their last
	 * builds started by the store's clock (`now` where it has none).
	 */
	wantedBases(now: Date): Promise<WantedBase[]>;
	/**
	 * Under `lease`, a builder lease was written for a build of `key` that read its repository after
	 * the take of `revision` (as `wantedBases` gave it): the base is no longer wanted, unless a later
	 * take moved its revision on.
	 */
	fulfilBase(
		lease: Lease,
		key: { repositoryId: string; os: PoolOs; image: string },
		revision: number,
	): Promise<void>;
	/** Spend a pool machine at `now`: true only for the call that spent it. Spent is final. */
	spend(lease: Lease, id: string, now: Date): Promise<boolean>;
	/**
	 * Every machine but `exceptId` ever leased under runner key `key`, for a waking runner's fence:
	 * whether it is spent, the writer lease's fencing token it was leased under, and whether its tokens
	 * were recorded ended (`markTokensEnded`).
	 */
	earlierRunners(key: string, exceptId: string): Promise<EarlierRunner[]>;
	/**
	 * Records that every GitHub App token handed to the spent runner `id` has ended, written under
	 * `lease` and only while `lease` is the writer lease the runner was leased under, the one writer
	 * that knows them all: true only for the call that recorded it.
	 */
	markTokensEnded(lease: Lease, id: string): Promise<boolean>;
	/**
	 * The pool scaler says pool machine `id`'s VM is gone: kept once, on storage's clock (`now` where
	 * storage has none), only for a machine retired or spent, and, with `scaler`, only while that
	 * scaler token is live, in the same write. `recorded` then, or where it was kept already;
	 * `not-retired` for a machine neither; `unauthorized` for a scaler token revoked; none for no such
	 * pool machine.
	 */
	markMachineDeleted(
		lease: Lease,
		id: string,
		now: Date,
		scaler?: Uint8Array,
	): Promise<"recorded" | "not-retired" | "unauthorized" | undefined>;
	/**
	 * Writes what storage keeps of a pool machine's Planner (`record`), only while the number of the
	 * turn begun there last is still `ifTurn` (none: no turn recorded yet), so a write decided from an
	 * older record, however late it lands, changes nothing. True only where it was written.
	 */
	plannerRecord(
		lease: Lease,
		id: string,
		record: PlannerRecord,
		ifTurn: number | undefined,
	): Promise<boolean>;
	/**
	 * Reads a document's current snapshot chain, saved snapshot state, and a pool runner's snapshot
	 * eligibility in one lock-free read, for attach preflight and reconnect checks that need not
	 * take the writer lease's exclusive lock.
	 */
	snapshotAttachState(
		document: string,
		machineId: string,
	): Promise<SnapshotAttachState | undefined>;
	editSnapshots<T>(
		lease: Lease,
		document: string,
		machineId: string | undefined,
		change: (view: SnapshotView) => SnapshotChange<T>,
		/** With `credential`, undefined unless it is still live for this machine and document. */
		access?: SnapshotAccess,
	): Promise<T | undefined>;
	revokeSnapshotSigner(lease: Lease, id: string, now: Date): Promise<void>;
	snapshotNoticeDocuments(): Promise<string[]>;
	snapshotPlacement(): Promise<
		{ helpers: string[]; documents: { document: string; chain: string }[] }
	>;
	/**
	 * Begin a collection of a document's prefix in the snapshot store, written under `lease`: none
	 * (`busy`) while a runner lease of the document lives (leased to it, unspent and unrevoked), a lost
	 * runner's last save of it waits to settle, or a collection of it is under way. Begun, it holds back every wake, generation and base pin of the
	 * document (`SnapshotView.collecting`) until `endCollection`. It keeps the generations of the
	 * document's current chain (an archived document's included; none of a deleted one).
	 */
	beginDocumentCollection(
		lease: Lease,
		repositoryId: string,
		document: string,
	): Promise<DocumentCollection | "busy">;
	/**
	 * Begin a collection of a repository's bases, written under `lease`: none (`busy`) while a builder
	 * of the repository is open (its machine still its builder, unspent and unrevoked, with no base
	 * recorded) or a collection of its bases is under way. Begun, no builder of the repository is
	 * leased or records its base, and no chain is pinned to a base of it, until `endCollection`. It
	 * keeps each OS and image's current base, and every base a chain is pinned to or a recorded
	 * generation of a current chain names.
	 */
	beginBasesCollection(lease: Lease, repositoryId: string): Promise<BasesCollection | "busy">;
	/**
	 * Write what collection `epoch` deletes, under `lease`, once, before it deletes anything: false
	 * where the collection has ended or its plan was written.
	 */
	planCollection(lease: Lease, epoch: number, plan: CollectionItem[]): Promise<boolean>;
	/** End collection `epoch`, under `lease`: its scope may be written again. */
	endCollection(lease: Lease, epoch: number): Promise<void>;
	/** Every collection under way, with its plan once written, for a sweep to finish first. */
	unfinishedCollections(): Promise<UnfinishedCollection[]>;
	/** Keep what collection `epoch` found a document's prefix holds, under `lease`. */
	recordSnapshotUsage(lease: Lease, epoch: number, usage: SnapshotUsage): Promise<void>;
	/** What each document's prefix held at its last collection, the largest first. */
	snapshotUsage(): Promise<SnapshotUsage[]>;
	/**
	 * The generations a document's current chain recorded, oldest first, and that chain; none for a
	 * document that doesn't exist.
	 */
	snapshotGenerations(
		document: string,
	): Promise<{ chain: string; generations: SnapshotGeneration[] } | undefined>;
	/** `document`'s current snapshot data key for `purpose`, wrapped: its newest version. */
	snapshotKey(
		document: string,
		purpose: SnapshotKeyPurpose,
	): Promise<StoredSnapshotKey | undefined>;
	/**
	 * Keep `key`, written under `lease`, unless that version of the document's key for that purpose is
	 * kept already: resolves with the one kept, whichever was written first, or none for a document
	 * that doesn't exist.
	 */
	addSnapshotKey(lease: Lease, key: StoredSnapshotKey): Promise<StoredSnapshotKey | undefined>;
	/** The next version of `document`'s memory key to issue: one past every version ever issued or kept. */
	nextMemoryKeyVersion(document: string): Promise<number>;
	/**
	 * Keep the memory key `key` and record, under `lease`, that its version was issued to `machineId` as a
	 * wake's write key, with `issued.snapshotId` (`mem-` and 32 lowercase hex digits), the place in the
	 * document's snapshot storage its image goes to, and `issued.keyId`, the key's ID as the engine reports it
	 * (16 lowercase hex digits): `issued` only where neither was kept before, the place was never issued, and
	 * `machineId` has no version of `document`'s yet, so no version or place is issued twice and a runner has
	 * one. `taken` where one of those was, and `gone` for a document that doesn't exist.
	 */
	issueMemoryWriteKey(
		lease: Lease,
		key: StoredSnapshotKey,
		machineId: string,
		issued: { snapshotId: string; keyId: string },
	): Promise<"issued" | "taken" | "gone">;
	/**
	 * The memory key version issued to `machineId` for `document`, if one was, with the place issued with it and
	 * its key as kept: no key once its image was resumed or the key erased.
	 */
	memoryWriteKeyOf(
		document: string,
		machineId: string,
	): Promise<{ version: number; snapshotId: string; key?: StoredSnapshotKey } | undefined>;
	/**
	 * Every memory key version ever issued for `document`, oldest first, with the place in the snapshot storage
	 * issued with it, the memory file digest of the image recorded under it (null while none is), whether its key
	 * is gone (resumed or erased), and whether that image was consumed by a wake. What a collection of the
	 * document's storage reads to tell images some wake could still resume from the ones none can.
	 */
	memoryImages(document: string): Promise<MemoryImage[]>;
	/**
	 * Delete, under `lease`, every memory key version no wake could still use: one that is neither the key of the
	 * memory image its document's current chain's head was saved with, while some runner could still resume that
	 * image (it reseeds, it was saved with a known CPU profile, and its signer isn't revoked), nor
	 * issued to a runner still leased (unspent, unrevoked), which may yet save its image under it. Resolves with how many were deleted. Their images can't be read again.
	 */
	eraseUnresumableMemoryKeys(lease: Lease): Promise<number>;
	/** Up to `limit` data keys wrapped under any wrapping key but `wrapperId`. */
	snapshotKeysToRewrap(wrapperId: string, limit: number): Promise<StoredSnapshotKey[]>;
	/**
	 * Replace `key`'s wrapping with `next`, under `lease`, only while it is still wrapped as `key`
	 * says: true only where it was replaced.
	 */
	rewrapSnapshotKey(
		lease: Lease,
		key: StoredSnapshotKey,
		next: { wrapperId: string; wrapped: Uint8Array },
	): Promise<boolean>;
	/** The deployment's ID, or none yet, and then whether any base key is kept all the same. */
	snapshotDeployment(): Promise<SnapshotDeployment>;
	/**
	 * The deployment's ID, minted as `id` under `lease` where none is kept, and the one kept where
	 * two mint at once. None where none is kept but snapshot keys are: a new ID would leave every
	 * base key bound to the lost one, so nothing is minted.
	 */
	mintSnapshotDeployment(lease: Lease, id: string): Promise<string | undefined>;
	/** `repositoryId`'s current snapshot base key, wrapped: its newest version. */
	snapshotBaseKey(repositoryId: string): Promise<StoredSnapshotBaseKey | undefined>;
	/**
	 * Keep `key`, written under `lease`, unless that version of the repository's base key is kept
	 * already: resolves with the one kept, whichever was written first.
	 */
	addSnapshotBaseKey(lease: Lease, key: StoredSnapshotBaseKey): Promise<StoredSnapshotBaseKey>;
	/** Up to `limit` base keys wrapped under any wrapping key but `wrapperId`. */
	snapshotBaseKeysToRewrap(wrapperId: string, limit: number): Promise<StoredSnapshotBaseKey[]>;
	/**
	 * Replace `key`'s wrapping with `next`, under `lease`, only while it is still wrapped as `key`
	 * says: true only where it was replaced.
	 */
	rewrapSnapshotBaseKey(
		lease: Lease,
		key: StoredSnapshotBaseKey,
		next: { wrapperId: string; wrapped: Uint8Array },
	): Promise<boolean>;
	/**
	 * Start `document`'s Planner from saved point `generation` of `source`'s current chain, written
	 * under `lease` with both documents' rows held: `forked` once the fork is kept on `document`'s
	 * chain, pinned to that saved point's base; `unknown` where `source`, in `document`'s repository,
	 * recorded no such saved point; `started` where `document`'s Planner keeps saved files already;
	 * `busy` while either's saved files are being collected. None where `document` doesn't exist or
	 * is archived.
	 */
	startFork(
		lease: Lease,
		document: string,
		source: string,
		generation: number,
		options?: { by?: string; sealed?: boolean },
	): Promise<ForkStarted | undefined>;
	/**
	 * Lease pool machine `machineId` as the copier of fork `destination` for `forMs`, by storage's
	 * clock, written under `lease`: `leased` only where the fork waits on its first generation, no copy
	 * of it is open, the machine is unspent, unrevoked, never copied before and never leased as a
	 * runner or a builder, and the saved point's signer is kept and unrevoked. A copy is single use.
	 */
	leaseCopier(
		lease: Lease,
		copy: { id: string; destination: string; machineId: string; forMs: number },
	): Promise<"leased" | "busy">;
	/**
	 * The copy machine `machineId` holds open, the fork it copies for, the milliseconds it has left by
	 * storage's clock (none past its time), and whether the saved point's signer is gone or revoked:
	 * with `tokenHash`, only while that is still the machine's token and it is unrevoked and unspent,
	 * all in one read.
	 */
	openCopy(machineId: string, tokenHash?: Uint8Array): Promise<
		| (ForkCopy & {
			fork: NonNullable<SnapshotState["fork"]>;
			leftMs: number;
			signerRevoked: boolean;
		})
		| undefined
	>;
	/**
	 * Forks whose saved files are sealed, waiting on their first generation with no copy open, whose
	 * saved point's signer is kept and unrevoked.
	 */
	copiesWaiting(): Promise<
		Array<{ destination: string; fork: NonNullable<SnapshotState["fork"]> }>
	>;
	/** The copies open past their time. */
	expiredCopies(now: Date): Promise<ForkCopy[]>;
	/**
	 * End open copy `id` of machine `machineId` under `lease`, spending the machine in the same write,
	 * and say how it ended. `recorded` keeps `head` as the fork's first generation, its fork ended,
	 * only while the copy's time isn't up by storage's clock (else it ends `expired`) and the saved
	 * point's signer is kept and unrevoked (else `failed`). `failed` and `expired` leave the fork
	 * waiting for another copier. None where the copy isn't open, `head` isn't the fork's next
	 * generation, or, with `tokenHash`, that isn't the copier's token, unrevoked, in the same write:
	 * then nothing ends.
	 */
	endCopy(
		lease: Lease,
		id: string,
		machineId: string,
		outcome: "recorded" | "failed" | "expired",
		head?: SnapshotGeneration,
		tokenHash?: Uint8Array,
	): Promise<ForkCopy["outcome"]>;
	/**
	 * Every copy of fork `destination`, in the order they were leased, each with whether its
	 * machine's VM is reported gone.
	 */
	forkCopies(destination: string): Promise<Array<ForkCopy & { erased: boolean }>>;
}

/** What operators keep for the pool: pairing keys, status tokens and per-person caps. */
export interface PoolStore {
	/**
	 * Keep a new pairing key, written under `lease`. Any unused key minted for the same label goes:
	 * only the newest pairs.
	 */
	mintPairingKey(lease: Lease, key: Omit<PoolPairingKey, "usedAt" | "machineId">): Promise<void>;
	/**
	 * Spend the key with this digest, written under `lease`: its id only for the call that found it
	 * unused, unexpired at `now` and minted for `label`, so of two pairings at once one gets through.
	 */
	spendPairingKey(
		lease: Lease,
		digest: Uint8Array,
		label: string,
		now: Date,
	): Promise<string | undefined>;
	/** Record the pool machine a spent key paired. */
	pairedWith(keyId: string, machineId: string): Promise<void>;
	createStatusToken(token: Omit<PoolStatusToken, "revokedAt">): Promise<void>;
	/** True only for the call that revoked a live token. */
	revokeStatusToken(id: string, now: Date): Promise<boolean>;
	/** The live token with this digest. */
	statusToken(digest: Uint8Array): Promise<PoolStatusToken | undefined>;
	createScalerToken(token: Omit<PoolScalerToken, "revokedAt">): Promise<void>;
	/** True only for the call that revoked a live scaler token. */
	revokeScalerToken(id: string, now: Date): Promise<boolean>;
	/** The live scaler token with this digest. */
	scalerToken(digest: Uint8Array): Promise<PoolScalerToken | undefined>;
	/** Whether any scaler token is live: something scales this deployment's pool. */
	scaled(): Promise<boolean>;
	/** Every person's caps an operator set. */
	caps(): Promise<PoolCaps[]>;
	/** Set one person's caps, replacing what was set. */
	setCaps(caps: PoolCaps): Promise<void>;
	/** The size new pool VMs of each OS are made at. */
	sizes(): Promise<Record<PoolOs, PoolSize>>;
	/** An operator sets the size new pool VMs of `os` are made at. */
	setSize(os: PoolOs, cores: number, userId: string, now: Date): Promise<void>;
}

export interface ImageStore {
	/** Idempotent: repeating an upload of the same bytes to a document keeps the first. */
	put(image: PutImage): Promise<void>;
	get(channelId: string, sha256: string): Promise<StoredImage | undefined>;
	/** Every document these bytes were uploaded to, oldest upload first. */
	channels(sha256: string): Promise<string[]>;
}

/** The images and text files people send with Chat messages, kept with the document. */
export interface ChatAttachmentStore {
	/** Keeps an upload as its uploader's own. Refuses a document or user that does not exist. */
	put(attachment: PutChatAttachment): Promise<void>;
	get(channelId: string, id: string): Promise<StoredChatAttachment | undefined>;
	/** What `userId` has uploaded to the document and not sent, to bound what one person can keep. */
	staged(channelId: string, userId: string): Promise<StagedChatAttachments>;
	/**
	 * Sends the uploads with the message `entryId`, in this order, all or none: it holds only when
	 * every id is an upload of `userId` to this document that is still unsent, or already sent
	 * with this same message (so a retried send binds again). Anything else binds nothing.
	 */
	bind(
		input: { channelId: string; userId: string; ids: string[]; entryId: string },
	): Promise<boolean>;
	/** The files of one message in the order they were sent, bytes included. */
	forEntry(channelId: string, entryId: string): Promise<StoredChatAttachment[]>;
	/** Takes back an upload its uploader has not sent. False when it is not theirs or was sent. */
	discard(channelId: string, id: string, userId: string): Promise<boolean>;
	/** Forgets what a deleted message carried. */
	discardEntry(channelId: string, entryId: string): Promise<number>;
	/** Forgets uploads nobody sent that are older than `before`; how many it forgot. */
	prune(before: Date): Promise<number>;
}

/**
 * Saved answers to decisions the Planner left open, one row per document and decision, waiting
 * for one Planner turn to carry them. A delivered row stays marked, so it never runs twice.
 */
export interface DecisionAnswerStore {
	/**
	 * Keeps a decision's newest saved generation: a newer one replaces a waiting, claimed or
	 * delivered row and waits afresh; the same or an older one changes nothing.
	 */
	save(input: SaveDecisionAnswer): Promise<void>;
	/** The document's undelivered answers, oldest saved first. */
	pending(channelId: string): Promise<DecisionAnswer[]>;
	/**
	 * Names the turn that carries these answers, each only while still undelivered, unclaimed and
	 * at that generation. Returns how many it claimed.
	 */
	claim(
		channelId: string,
		turnId: string,
		answers: Array<{ decisionId: string; generation: number }>,
	): Promise<number>;
	/** Returns a turn that never started to waiting, for the next one. */
	release(channelId: string, turnId: string): Promise<void>;
	/** Marks the turn's answers delivered. */
	delivered(channelId: string, turnId: string, at: Date): Promise<void>;
}

/**
 * The Decisions inbox: open cards across documents, read from the summary each commit keeps beside
 * the unanswered count (`sidecarOpenCards`). A document is listed while it is unarchived and, for a
 * child, while its parent is a top-level unarchived document of the same repository.
 */
export interface DecisionInboxStore {
	/**
	 * Open cards of the listed documents in these repositories, newest asked first (cards with no
	 * `askedAt` last), then by card id and document id, both descending; at most `limit` after
	 * `after`, and how many there are in all, read together.
	 */
	page(query: DecisionInboxQuery): Promise<{ cards: DecisionInboxRow[]; total: number }>;
	/**
	 * One document's open cards, in record order, with its storage revision; nothing when the
	 * document is gone, not listed, or not in these repositories.
	 */
	document(
		userId: string,
		channelId: string,
		repositoryIds: string[],
	): Promise<{ revision: number; cards: DecisionInboxRow[] } | undefined>;
	/** Marks cards seen at a generation; a lower one changes nothing, a gone document is skipped. */
	markSeen(input: DecisionSeen): Promise<void>;
	/**
	 * Settled cards (answered, discarded, cancelled, expired) of the listed documents in these
	 * repositories whose title, first prompt, answer, project, document or child's parent holds
	 * every word (`found` in `questions/decision-search.ts`), in the order of `page`: at most
	 * `limit` after `after`.
	 */
	history(query: DecisionHistoryQuery): Promise<DecisionHistoryRow[]>;
	/**
	 * Fills again, in document id order after `after`, up to `limit` summaries an earlier release
	 * left stale (see migration 058); `next` is where to go on, absent once none are left. Run by
	 * the writer lease's holder. A store that derives its summaries as it reads has none to fill.
	 */
	backfill(after: string | undefined, limit: number): Promise<{ repaired: number; next?: string }>;
	/**
	 * Writes again, in document id order after `after`, up to `limit` documents' settled cards that
	 * storage no longer knows to be true (see migration 061), as `backfill` does for open cards.
	 */
	backfillHistory(
		after: string | undefined,
		limit: number,
	): Promise<{ repaired: number; next?: string }>;
}

/** A document's editing sessions, newest first. History is derived; nothing replays it. */
export interface DocumentVersionStore {
	/**
	 * Extend the latest session when it is recent and of the same kind (people's or Chopin's),
	 * otherwise start one. Records nothing for a revision older than the latest session's; for the
	 * latest session's own source it records nothing new but moves its revision on.
	 */
	record(input: RecordDocumentVersion): Promise<DocumentVersion | undefined>;
	/** Sessions newest first by the document's revision, which only grows; clocks may not. */
	list(channelId: string, limit: number): Promise<DocumentVersion[]>;
	get(channelId: string, id: string): Promise<StoredDocumentVersion | undefined>;
	/** The session before `id`, whose source a summary of `id` compares against. */
	previous(channelId: string, id: string): Promise<StoredDocumentVersion | undefined>;
	/** Stores a summary when the session still has that source; reports whether it did. */
	summarize(input: SummarizeDocumentVersion): Promise<boolean>;
}

export interface NavigationStore {
	snapshot(userId: string): Promise<UserNavigationSnapshot>;
	projects(userId: string): Promise<UserProject[]>;
	firstDocument(userId: string, repositoryIds: string[]): Promise<string | undefined>;
	addProject(input: AddUserProject): Promise<AddUserProjectResult>;
	/**
	 * Takes a repository out of a person's projects; false when it wasn't one. Their last
	 * document is forgotten when it is in that repository. Visiting one of its documents adds
	 * the project again.
	 */
	removeProject(userId: string, repositoryId: string, now: Date): Promise<boolean>;
	get(userId: string): Promise<UserNavigation | undefined>;
	setLastDocument(
		userId: string,
		documentId: string | undefined,
		now: Date,
	): Promise<UserNavigation>;
	setLastDocumentIfCurrent(
		userId: string,
		expectedRevision: number | undefined,
		documentId: string | undefined,
		now: Date,
	): Promise<CompareNavigationResult>;
	recordVisit(input: RecordNavigationVisit): Promise<UserNavigation>;
}

export interface ChannelStore {
	/** Creates a top-level channel or one repository-local, non-recursive child. */
	create(input: CreateChannel): Promise<ChannelRecord>;
	get(id: string): Promise<ChannelRecord | undefined>;
	/**
	 * The channels of `ids` that exist, archived ones included, as `get` reads each, in one read. An
	 * id named twice is read once; one that doesn't exist is missing from the answer. Look channels up
	 * by id: the answer's order is not that of `ids`.
	 */
	getMany(ids: readonly string[]): Promise<Map<string, ChannelRecord>>;
	/** Unarchived direct children of one channel, oldest first, at most `limit`. */
	children(parentId: string, limit: number): Promise<ChannelRecord[]>;
	/** Unarchived documents created from `sourceId` (see `ChannelRecord.createdFrom`), oldest first. */
	createdFrom(sourceId: string, limit: number): Promise<ChannelRecord[]>;
	resolve(repositoryId: string, slug: string): Promise<ChannelRecord | undefined>;
	/** Slugs a document had before a rename, which still resolve to it, newest first by first use. */
	earlierSlugs(id: string): Promise<string[]>;
	rename(channel: RenameChannel): Promise<RenameResult>;
	/** Sets Full width. Refused for an archived document, as a rename is. */
	setFullWidth(input: ChannelWidthInput): Promise<RenameResult>;
	/**
	 * Replace the capability labels a document needs; an archived one is refused. Left as they were,
	 * `refused`, where they would change the `os:` labels of a document whose OS is fixed.
	 */
	setNeeds(input: ChannelNeedsInput): Promise<ChannelNeedsResult>;
	/**
	 * Fixes a document's OS from now on (`ChannelRecord.osFixed`), on the one it runs on now; nothing
	 * changes where it is fixed already. An archived one is fixed too.
	 */
	fixOs(input: FixChannelOsInput): Promise<RenameResult>;
	/**
	 * Records that a writer reset the document's Planner at `now`, or a moment after the last reset,
	 * so each reset reads as a new one. A machine removes its Planner's disk made before it.
	 */
	markPlannerReset(id: string, now: Date): Promise<void>;
	/** When the document's Planner was last reset, if ever. */
	plannerReset(id: string): Promise<Date | undefined>;
	/**
	 * Archives a document and ends, for good, the AI placeholders of every launch on it, moving its
	 * archive generation on (see `AiPlaceholderStore.generation`). Written under `input.lease`, as
	 * every cutoff is (see `AiPlaceholderStore.cutoffs`).
	 */
	archive(input: ChannelArchive): Promise<ChannelArchiveResult>;
	restore(input: ChannelArchiveInput): Promise<ChannelArchiveResult>;
	/**
	 * Deletes a top-level document, active or archived, with its children and every row tied to any
	 * of them, in one transaction under `input.lease`: all of it or none. Answers what it deleted,
	 * the document first, or nothing when it is already gone. A child is deleted only with its
	 * parent, so deleting one directly is a conflict. Ends its launches' AI placeholders, a cutoff.
	 */
	delete(input: ChannelDelete): Promise<ChannelRecord[]>;
	publishDescription(input: PublishChannelDescription): Promise<PublishChannelDescriptionResult>;
	list(
		repositoryId: string,
		limit: number,
		after?: {
			updatedAt: Date;
			id: string;
		},
		query?: string,
		includeArchived?: boolean,
	): Promise<ChannelPage>;
	scan(
		repositoryId: string,
		limit: number,
		after?: ChannelScanCursor,
		includeArchived?: boolean,
	): Promise<ChannelScanPage>;
	/** Totals the repository's active catalogue: what `list` returns without archived rows. */
	unansweredDecisions(repositoryId: string): Promise<number>;
	/**
	 * The top-level documents, archived or not, whose latest build is still queued, starting or
	 * running, with the machine it went to where it says, for a starting process to watch: nothing
	 * else brings back a build still waiting for a slot on its machine, since its connector never
	 * claimed it.
	 */
	building(): Promise<Array<{ id: string; machineId?: string }>>;
	/**
	 * Up to `limit` unarchived document IDs updated at or after `since`, most recently updated first.
	 * Advisory hint for standby pre-reading only; callers never rely on `updatedAt` for freshness.
	 */
	recentActive(limit: number, since: Date): Promise<string[]>;
	/** Current counts for the requested channels that belong to the repository, archived or not. */
	unansweredDecisionCounts(
		repositoryId: string,
		channelIds: string[],
	): Promise<ChannelDecisionCount[]>;
	claimAgentOwner(channelId: string, sessionId: string, now: Date): Promise<AgentState>;
	clearAgentOwner(
		channelId: string,
		expectedSessionId: string,
		expectedGeneration: number,
		now: Date,
	): Promise<boolean>;
	updateAgentContext(context: UpdateAgentContext): Promise<AgentState>;
	readAgent(channelId: string, now: Date): Promise<ChannelAgent | undefined>;
}

export interface CollaborationStore {
	/**
	 * A channel's collaborative state. A `lean` load reads the checkpoint's sidecar only where the
	 * channel's own is unsaved (null), the one case opening a document reads it, and gives `null` for
	 * it otherwise: a sidecar holds the whole Chat, so reading both copies doubles what an open waits on.
	 */
	load(channelId: string, now: Date, lean?: boolean): Promise<StoredChannel | undefined>;
	/**
	 * A document's Chat transcript from its own rows, in order, as they are at `revision`: nothing
	 * where the document has moved past it or its rows are behind it (an earlier release wrote its
	 * sidecar alone), and its sidecar's transcript is then the one to read. A lean load that found its
	 * rows current (`StoredChannel.transcriptRows`) reads them with this.
	 */
	transcript(channelId: string, revision: number): Promise<JsonValue[] | undefined>;
	/**
	 * Same revision-guarded read as `transcript`, returning each row's ID, order, content digest,
	 * and entry so a standby pre-read can catch up by reading only changed rows later.
	 */
	transcriptEntries(channelId: string, revision: number): Promise<TranscriptEntryRow[] | undefined>;
	/**
	 * Reconcile a standby pre-read at `cursor` against current storage in one consistent read,
	 * strictly by sequence, revision, and epoch (never by wall clock), and report whether the
	 * document has any waiting Chat queue rows.
	 */
	catchUp(
		channelId: string,
		cursor: PreReadCursor,
		now: Date,
		includeChatQueue?: boolean,
	): Promise<CatchUpResult>;
	commit(input: CommitChannel): Promise<CommitResult>;
	replace(input: ReplaceChannel): Promise<CommitResult>;
	checkpoint(input: SaveCheckpoint): Promise<void>;
	/**
	 * Clear stored conversation state from every child channel. Fenced by the writer
	 * lease, run at startup before any room opens, and idempotent. A child whose
	 * decision records cite its Chat is kept unchanged and reported.
	 */
	dropChildConversations(lease: Lease): Promise<{ cleared: string[]; kept: string[] }>;
}

/**
 * What a message waiting in line for a Planner turn needs to start as its sender's request
 * (`chat/message-queue.ts`), kept apart from the transcript so that no client, and no earlier
 * release, ever reads it. One row per waiting message; the row goes when its turn starts or it is
 * let go, and with its document.
 */
export interface ChatQueueStore {
	/** Written under the writer lease, as a Chat's session state is. */
	put(lease: Lease, row: ChatQueueRow): Promise<void>;
	delete(lease: Lease, channelId: string, thread: string, entryId: string): Promise<void>;
	/** A document's rows, its top-level Chat's (`thread` empty) and its threads', oldest first. */
	list(channelId: string): Promise<ChatQueueRow[]>;
	/** The unarchived top-level documents with a row, for a starting process to open. */
	channels(): Promise<string[]>;
}

/**
 * Build plan presses kept until their document's Planner runs (`tasks/build-holds.ts`), apart from
 * the sidecar so that an earlier release reads it unchanged. One row per document; it goes with its
 * document. Writes are fenced by the writer lease.
 */
export interface BuildHoldStore {
	/**
	 * Keeps `hold` unless the document's hold is live (not ended), which it answers instead; an ended
	 * hold is replaced, the new one's `seq` one more than its.
	 */
	hold(lease: Lease, hold: Omit<BuildHold, "seq">): Promise<BuildHold>;
	get(channelId: string): Promise<BuildHold | undefined>;
	/** Records that the live hold `id`'s draft started at `at`; false when it isn't live. */
	drafting(lease: Lease, channelId: string, id: string, at: Date): Promise<boolean>;
	/**
	 * Ends the live hold `id`: built once its build is queued (no `ended`), else with why. False when
	 * the document's live hold isn't `id`.
	 */
	end(lease: Lease, channelId: string, id: string, at: Date, ended?: string): Promise<boolean>;
	/** The live holds of unarchived top-level documents, for a starting process. */
	live(): Promise<BuildHold[]>;
}

export interface LeaseStore {
	/**
	 * Reads a lease with a plain query: it takes no lock, so it never waits for the holder's writes
	 * or delays them. Undefined when the lease was never taken.
	 */
	peek(name: string): Promise<LeasePeek | undefined>;
	acquire(name: string, owner: string, ttlMs: number): Promise<Lease | undefined>;
	renew(lease: Lease, ttlMs: number): Promise<Lease | undefined>;
	release(lease: Lease): Promise<boolean>;
	/**
	 * Optional advisory wakeup when `name` is released: invokes `onRelease` when a release is
	 * signaled and returns a teardown function. Callers still confirm and acquire through `peek` and
	 * `acquire` (never trusting a notification payload alone).
	 */
	watch?(
		name: string,
		onRelease: () => void,
		signal?: AbortSignal,
		onDrop?: (error: unknown) => void,
	): Promise<() => Promise<void>>;
}

export interface BackgroundJobStore {
	enqueue(input: EnqueueBackgroundJob): Promise<{ job: BackgroundJob; repeated: boolean }>;
	claim(input: ClaimBackgroundJobs): Promise<BackgroundJob[]>;
	renew(input: RenewBackgroundJob): Promise<BackgroundJob>;
	appendProgress(input: AppendBackgroundJobProgress): Promise<BackgroundJob>;
	requeue(input: RequeueBackgroundJob): Promise<BackgroundJob>;
	settle(input: SettleBackgroundJob): Promise<BackgroundJobDetail>;
	pause(input: PauseBackgroundJob): Promise<BackgroundJob>;
	resume(input: ResumeBackgroundJob): Promise<BackgroundJob>;
	fail(input: FailBackgroundJob): Promise<BackgroundJob>;
	cancel(input: CancelBackgroundJob): Promise<BackgroundJob>;
	supersede(input: SupersedeBackgroundJob): Promise<BackgroundJob>;
	list(
		channelId: string,
		limit: number,
		after?: BackgroundJobCursor,
	): Promise<BackgroundJobPage | undefined>;
	get(channelId: string, jobId: string): Promise<BackgroundJobDetail | undefined>;
	/** A job target as it is now, or none where no job was ever enqueued for it. */
	target(channelId: string, targetKey: string): Promise<BackgroundJobTarget | undefined>;
}

export interface ResearchWorkspaceStore {
	create(input: CreateResearchWorkspace): Promise<CreateResearchWorkspaceResult>;
	start(input: StartResearchWorkspace): Promise<StartResearchWorkspaceResult>;
	markReferencePlaced(input: {
		channelId: string;
		workspaceId: string;
		lease: Lease;
	}): Promise<void>;
	listReferenceRecovery(
		limit: number,
		afterId?: string,
		channelId?: string,
	): Promise<ResearchWorkspace[]>;
	listTerminalRecovery(
		limit: number,
		afterId?: string,
		channelId?: string,
	): Promise<ResearchTerminalRecovery[]>;
	confirm(input: ConfirmResearchWorkspace): Promise<ConfirmResearchWorkspaceResult>;
	appendTurn(input: AppendResearchTurn): Promise<AppendResearchTurnResult>;
	linkJob(input: LinkResearchTurnJob): Promise<LinkResearchTurnJobResult>;
	resetInitialAttempt(
		input: ResetInitialResearchAttempt,
	): Promise<ResetInitialResearchAttemptResult>;
	appendAgentMessage(
		input: AppendResearchAgentMessage,
	): Promise<AppendResearchAgentMessageResult>;
	publishInitialReport(
		input: PublishInitialResearchReport,
	): Promise<PublishInitialResearchReportResult>;
	list(
		channelId: string,
		limit: number,
		includePlanner?: boolean,
	): Promise<ResearchWorkspaceSummary[]>;
	listRepository(
		repositoryId: string,
		limit: number,
		includeArchived?: boolean,
		includePlanner?: boolean,
	): Promise<ResearchWorkspaceRepositoryList>;
	get(channelId: string, workspaceId: string): Promise<ResearchWorkspaceDetail | undefined>;
	findByIdempotencyKey(
		channelId: string,
		idempotencyKey: string,
	): Promise<ResearchWorkspaceDetail | undefined>;
	/** The workspace in `channelId` whose report became the child document `publishedChannelId`. */
	findPublished(
		channelId: string,
		publishedChannelId: string,
	): Promise<ResearchWorkspaceDetail | undefined>;
	findTurnByJob(channelId: string, jobId: string): Promise<ResearchTurn | undefined>;
}

/**
 * Each document's remote Planner as its link left it, one row per document, so the process that
 * takes over can rebuild it. Writes are fenced by the writer lease. A hold goes with its owner's
 * login session and with its document; everything else that ends one deletes it.
 */
export interface PlannerLinkHoldStore {
	/** Replaces the document's hold, recording the lease's fencing token. */
	put(lease: Lease, hold: PlannerLinkHold): Promise<void>;
	/**
	 * Replaces multiple documents' holds in one fenced transaction. Validates every row's ownership
	 * shape and checks every named machine against existence and revocation across all input rows;
	 * when `holds` contains multiple entries for the same `channelId`, the last entry wins and its
	 * channel, user, and browser login references are validated on write.
	 */
	putMany(lease: Lease, holds: readonly PlannerLinkHold[]): Promise<void>;
	/** True only for the call that removed a hold. */
	delete(lease: Lease, channelId: string): Promise<boolean>;
	get(channelId: string): Promise<StoredPlannerLinkHold | undefined>;
	/** Every hold, by document id. */
	list(): Promise<StoredPlannerLinkHold[]>;
}

/**
 * The model and thinking level chosen for each document's Planner. Writes are fenced by the writer
 * lease; a row goes with its document.
 */
export interface PlannerModelChoiceStore {
	/** Replaces the document's choice whole. A choice with neither field removes the row. */
	put(lease: Lease, choice: PlannerModelChoice): Promise<void>;
	get(channelId: string): Promise<PlannerModelChoice | undefined>;
}

/**
 * The last models each document's remote Planner reported, kept per account. Writes are fenced by
 * the writer lease and replace the row whole.
 */
export interface PlannerCatalogStore {
	put(lease: Lease, catalog: PlannerCatalog): Promise<void>;
	get(channelId: string, userId: string): Promise<PlannerCatalog | undefined>;
	/** The list last reported for `userId`, on any of the documents their Planner ran for. */
	latest(userId: string): Promise<PlannerCatalog | undefined>;
}

/**
 * Shared Chat threads and session-level fork, context-usage and compaction state, stored in
 * expand-only tables outside the document sidecar so an earlier release reads the sidecar
 * unchanged. Writes are fenced by the writer lease; rows go with their document.
 */
export interface ChatThreadStore {
	putThread(lease: Lease, thread: ChatThreadRecord): Promise<void>;
	getThread(channelId: string, rootId: string): Promise<ChatThreadRecord | undefined>;
	listThreads(channelId: string): Promise<ChatThreadRecord[]>;
	putSessionState(lease: Lease, state: ChatSessionState): Promise<void>;
	getSessionState(channelId: string): Promise<ChatSessionState | undefined>;
}

export interface MachineDatabaseStore {
	get(machineId: string): Promise<StoredMachineDatabase | undefined>;
	claim(record: StoredMachineDatabase): Promise<StoredMachineDatabase>;
	put(record: StoredMachineDatabase): Promise<boolean>;
	settling(dropBefore?: Date): Promise<StoredMachineDatabase[]>;
	/**
	 * The logins that may be on, ordered by machine: neither disabled nor dropped, of machines not
	 * revoked (a revoked machine's are settled instead).
	 */
	active(): Promise<StoredMachineDatabase[]>;
}

/** Launches' logins to their repositories' databases. */
export interface RepositoryLoginStore {
	/**
	 * Keeps a new login unless its slot (`key`) has one, and returns the one kept for the slot;
	 * missing for no such machine, a conflict for a role another slot keeps.
	 */
	claim(lease: Lease, record: StoredRepositoryLogin): Promise<StoredRepositoryLogin>;
	get(role: string): Promise<StoredRepositoryLogin | undefined>;
	bySlot(key: string): Promise<StoredRepositoryLogin | undefined>;
	/**
	 * Replaces the login kept at `revision` (its role kept) with `record`, a later revision, but for
	 * its sealed password, which stays as storage keeps it: a launch's password never changes in
	 * place, and the job that moves stored credentials may have sealed it afresh meanwhile
	 * (`CredentialFormStore.move`). False when it changed meanwhile or is gone. A conflict for a slot
	 * another login keeps.
	 */
	put(lease: Lease, record: StoredRepositoryLogin, revision: number): Promise<boolean>;
	/** False when it isn't kept at `revision`. */
	delete(lease: Lease, role: string, revision: number): Promise<boolean>;
	/** Every kept login, ordered by role. */
	list(): Promise<StoredRepositoryLogin[]>;
}

/** A Planner credential and what it rests on, read together (`PlannerCredentialStore.standing`). */
export type PlannerCredentialStanding = {
	credential: PlannerCredential;
	/** Its machine is live and its token is the one asked about. */
	machineHolds: boolean;
	document?: { archivedAt?: Date; plannerResetAt?: Date };
	/** With `signers` asked about: those of them that aren't there, or whose signature on saved files was revoked. */
	revokedSigners?: string[];
};

/**
 * Credentials a paired machine hands to a Planner backend, by digest. A row is written before
 * its credential is handed out, so a process that starts later accepts it while it lasts.
 */
export interface PlannerCredentialStore {
	/**
	 * Throws a conflict for a digest already stored. With `machineTokenHash`, stores it only while
	 * that is still the live machine's token, and never one whose requester was signed out everywhere
	 * at or after its `createdAt` (`SessionStore.deleteForUser`); with `authorizedBy`, only while that
	 * login of the requester is unexpired and its browser hasn't signed out of it, read under the lock
	 * a sign-out of it takes. Each is checked in the same write; false when it stored nothing.
	 */
	put(credential: PlannerCredential, authorizedBy?: string): Promise<boolean>;
	/**
	 * The credential for this digest while it has not expired at `now`. Each read here leaves out a
	 * credential whose requester was signed out everywhere at or after it was handed out
	 * (`SessionStore.deleteForUser`), and one without a `createdAt` once its requester ever was.
	 * Without `now`, each of these reads judges expiry on the store's own clock as it reads: the
	 * database's, in the same statement, so no time read earlier stands in for it.
	 */
	find(digest: Uint8Array, now?: Date): Promise<PlannerCredential | undefined>;
	/**
	 * The credential for this digest while it has not expired at `now`, read in one step with what
	 * it rests on: whether its machine is live with the token `tokenHash`, and its document's archive
	 * time and last Planner reset (`document` undefined once the document is gone). For handing out
	 * something that can't be taken back on facts read together. It leaves out a credential as `find`
	 * does once its requester was signed out everywhere since it was handed out. With `signers`, which of those
	 * machines' signatures on saved files no longer stand is read in the same step.
	 */
	standing(
		digest: Uint8Array,
		tokenHash: Uint8Array,
		now?: Date,
		signers?: readonly string[],
	): Promise<
		PlannerCredentialStanding | undefined
	>;
	/** One machine's credentials for one document that have not expired at `now`. */
	forDocument(machineId: string, channelId: string, now?: Date): Promise<PlannerCredential[]>;
	/** Every credential that has not expired at `now`, as a starting server finds them. */
	live(now: Date): Promise<PlannerCredential[]>;
	delete(digest: Uint8Array): Promise<boolean>;
	/** Removes one machine's credentials under the writer lease, for one or every document. */
	deleteForMachine(lease: Lease, machineId: string, channelId?: string): Promise<number>;
	/**
	 * Removes credentials from older machine tokens while the writer lease and `tokenHash` hold.
	 * Returns the number removed, or zero if `tokenHash` was replaced again.
	 */
	deleteReplaced(lease: Lease, machineId: string, tokenHash: Uint8Array): Promise<number>;
	deleteExpired(now: Date): Promise<number>;
}

/**
 * The AI providers each person connected, one row per person and provider. Connecting, replacing
 * and removing one are cutoffs, written under the writer lease (see `AiPlaceholderStore.cutoffs`).
 */
export interface AiCredentialStore {
	/** Connects a provider, replacing what the person connected for it before, last use included. */
	put(lease: Lease, record: AiCredentialRecord): Promise<void>;
	get(
		userId: string,
		provider: AiCredentialRecord["provider"],
	): Promise<AiCredentialRecord | undefined>;
	/** A person's connected providers, ordered by provider. */
	list(userId: string): Promise<AiCredentialRecord[]>;
	/** False when the person had not connected it. */
	delete(lease: Lease, userId: string, provider: AiCredentialRecord["provider"]): Promise<boolean>;
	/**
	 * Records that `record`, the credential as it was read, was used `at`. Never moves the time back,
	 * and changes nothing once that credential was replaced or removed: the same connection is one
	 * connected when `record` was, with its sealed secret or the lineage it was read with, which a move
	 * that sealed it again keeps.
	 */
	used(record: AiCredentialRecord, at: Date): Promise<void>;
	/**
	 * Records that `record`'s provider refused it, the key as it was read, as invalid `at`. Changes
	 * nothing once that key was replaced or removed, so a late refusal of a key never marks the one
	 * that replaced it, nor one already marked, and for a sign-in nothing once a refresh saved tokens
	 * newer than those it was read with: storage compares `record`'s lineage, which a move keeps. Returns whether it marked the key; a mark is counted
	 * for its person as `version` counts a replacement, so a launch reading meanwhile reads again.
	 */
	rejected(record: AiCredentialRecord, at: Date): Promise<boolean>;
	/**
	 * Saves `tokens`, a sign-in's refreshed tokens, in place of those `record` was read with, only
	 * while the row keeps the lineage `record` was read with (a move keeps it; any other write of its
	 * values changes it), so a refresh that lost a race never replaces newer tokens and one across a
	 * move still stores. Under the row's lock, `rebind` answers the row as it is then with a new
	 * `account_mac` for it with `tokens`, or none to keep the one it has. Returns whether it saved
	 * them. It is no cutoff: the connection is the same.
	 */
	refreshed(
		lease: Lease,
		record: AiCredentialRecord,
		tokens: Uint8Array,
		attempt?: string,
		rebind?: (current: AiCredentialRecord) => Uint8Array | undefined,
	): Promise<boolean>;
	/**
	 * Connects a sign-in, `record`, in place of `replaced`, the connection stored for its person and
	 * provider when the sign-in began exchanging its code (undefined when none was), only while that is
	 * still the stored connection, refreshed or refused since or not, so a sign-in that finishes after
	 * a newer one was saved, or after the one it began from was removed, saves nothing. Replaces it
	 * whole, as `put` does, and is counted as `put` is. Returns whether it saved it.
	 */
	signedIn(
		lease: Lease,
		record: AiCredentialRecord,
		replaced: AiCredentialRecord | undefined,
		attempt?: string,
		/**
		 * Whether the row as stored, connected when `replaced` was and read under its lock, is still the
		 * connection the sign-in began from, as its caller decides by its verified account once a move
		 * sealed it again; without it, by its sealed secret's bytes.
		 */
		replacing?: (current: AiCredentialRecord) => boolean,
	): Promise<boolean>;
	/**
	 * Moves a credential to another form: `next`'s sealed values, the same secret and tokens sealed
	 * again, with the account the row was read as and its binding over them, in place of `read`'s, only
	 * while the row is still exactly as read, with `tokens_bound` as its caller found it to hold.
	 * Under the writer lease. Keeps its lineage, so a renewal of it under way still stores, and its
	 * time. Returns whether it moved it.
	 */
	moved(
		lease: Lease,
		read: AiCredentialRecord,
		next: {
			ciphertext?: Uint8Array;
			tokens?: Uint8Array;
			account: string;
			accountMac: Uint8Array;
			tokensBound: boolean;
		},
	): Promise<boolean>;
	/**
	 * How many times this process has connected, replaced or removed one of `userId`'s credentials,
	 * each counted once its write settles and before its caller hears so; one process serves a
	 * database at a time, so while it holds the writer lease a count unchanged across a read says
	 * none completed meanwhile.
	 */
	version(userId: string): number;
}

/**
 * The people whose authorization of the GitHub App GitHub refused (it answered a refreshed token
 * of a sign-in of theirs with 401, or ended its refresh token): Chopin vouches for nobody's work
 * through the App for them until they sign in again.
 */
export interface GitHubRefusalStore {
	/**
	 * GitHub refused the sign-in of theirs that began at `signedInAt`: recorded, and true, unless
	 * they signed in after it began, which a refusal of an older sign-in says nothing about. A
	 * recorded refusal ends a pending one. With `lease`, only while that lease is held, checked in the
	 * same transaction; past it, nothing is recorded and it throws unavailable. A refusal recorded
	 * ends every OAuth grant of theirs, and refuses app approvals in every login they have, in the
	 * same write, so signing in again later never brings one back. A refusal standing
	 * already keeps the later of the two times.
	 */
	refuse(userId: string, at: Date, signedInAt: Date, lease?: Lease): Promise<boolean>;
	/** When GitHub refused them, while they haven't signed in since. */
	refusedAt(userId: string): Promise<Date | undefined>;
	/** When GitHub last refused them, whether they signed in since or not. */
	lastRefusedAt(userId: string): Promise<Date | undefined>;
	/** `lastRefusedAt` for many people in one read: those of `userIds` GitHub ever refused, and when. */
	lastRefusedAmong(userIds: readonly string[]): Promise<Map<string, Date>>;
	/**
	 * `refusedAt` and `lastRefusedAt` read together in one step, so a refusal and a sign-in that
	 * lifts it between two reads can't hide from both.
	 */
	refusal(userId: string): Promise<{ refusedAt?: Date; lastRefusedAt?: Date }>;
	/** `refusedAt` for many people at once: those of `userIds` GitHub refused, and when. */
	refusedAmong(userIds: readonly string[]): Promise<Map<string, Date>>;
	/**
	 * They signed in on an authorization GitHub gave them by `at`, when its code began to be
	 * exchanged: a refusal recorded strictly before then ends, and so does a pending one begun
	 * strictly before then; one recorded or begun at or after it stands, as that sign-in may rest on
	 * the authorization GitHub refused (a tie can't tell which came first, so it stands).
	 */
	signedIn(userId: string, at: Date): Promise<void>;
	/**
	 * Chopin couldn't tell whether GitHub refused them, for `cause`, from what it asked at `at`:
	 * recorded as pending, unless they are refused, one is pending already, which stands, or they
	 * signed in, or GitHub was found taking their authorization (`settle`), after `at`. With `lease`,
	 * only while that lease is held; past it, it records nothing and throws unavailable. While it is
	 * pending, no app is approved for them (`OAuthStore.approve`), ordered with an approval as a
	 * refusal is.
	 */
	pend(userId: string, at: Date, cause: string, lease?: Lease): Promise<void>;
	/** Their pending refusal: since when, and why. */
	pending(userId: string): Promise<PendingGitHubRefusal | undefined>;
	/**
	 * `refusedAt` and `pending` in one read, so a pending refusal recorded as a refusal in one write is
	 * seen as one or the other.
	 */
	status(userId: string): Promise<{ refusedAt?: Date; pending?: PendingGitHubRefusal }>;
	/**
	 * GitHub took their authorization when asked at `authorizedAt`: ends a pending refusal begun
	 * before it (one begun at the same moment stays), and one from evidence before it, recorded later,
	 * is never recorded (`pend`). With `lease`, only while that lease is held; past it, it records
	 * nothing and throws unavailable.
	 */
	settle(userId: string, authorizedAt: Date, lease?: Lease): Promise<void>;
	/** Every pending refusal, oldest first. */
	pendingPeople(): Promise<Array<PendingGitHubRefusal & { userId: string }>>;
	/**
	 * Moves back to storage's own clock every time kept here that is later than it (`now` only for
	 * storage with no clock of its own): when a refusal was recorded and last recorded, a sign-in
	 * began, a pending refusal began, and GitHub last took a token of theirs. Such a time was recorded
	 * on the clock of a process that ran ahead, before every one was taken on storage's clock; moved
	 * back, it is no later than any time recorded from now on. A time no later than storage's clock
	 * stays. Returns how many people's were moved.
	 */
	clampFuture(now: Date): Promise<number>;
	/**
	 * Records GitHub refusing them at `at` in place of their pending refusal begun at `since`, if that
	 * one is still pending: true where it was. With `lease`, only while that lease is held, checked in
	 * the same transaction; past it, nothing changes and it throws unavailable. As `refuse`, it ends
	 * every OAuth grant of theirs and refuses app approvals in every login they have, in the same
	 * write.
	 */
	refusePending(userId: string, since: Date, at: Date, lease?: Lease): Promise<boolean>;
	/**
	 * Takes the GitHub webhook delivery `delivery`, GitHub saying `userId` revoked the App, once. The
	 * first time it is kept as taken at `at`, with the refusal in the same write (which ends their
	 * grants), unless it is `stale`: GitHub still takes an authorization of theirs. Again, nothing
	 * changes. Returns the delivery as it was taken, by this call (`first`) or before, or undefined
	 * for a person Chopin doesn't know. With `kept`, the revisions of their newest
	 * `REVOCATION_LOGINS` sealed logins as GitHub was asked about them: where those aren't still so
	 * when it would be taken (one refreshed, or begun), nothing is taken, and it answers `changed`.
	 */
	revoked(
		userId: string,
		delivery: string,
		at: Date,
		stale: boolean,
		kept?: ReadonlyMap<string, number>,
	): Promise<(GitHubRevocation & { first: boolean }) | "changed" | undefined>;
	/** The webhook delivery `delivery` as it was taken, if it was. */
	revocation(delivery: string): Promise<GitHubRevocation | undefined>;
	/** Forgets the webhook deliveries taken before `before`; how many. */
	forgetRevocations(before: Date): Promise<number>;
}

/** How many of a person's newest sealed logins a revocation is checked against. */
export const REVOCATION_LOGINS = 10;

/** A GitHub webhook delivery of a person revoking the App, as Chopin took it. */
export type GitHubRevocation = {
	userId: string;
	/** When it was taken: the sign-ins it ends began no later. */
	at: Date;
	/**
	 * Whether taking it recorded the refusal. Not where it was stale, or the person signed in after
	 * `at`; then it ends nothing.
	 */
	refused: boolean;
};

/** A branch, or a staging ref, by GitHub's repository ID and the full ref name. */
export type RepositoryRef = { repositoryId: string; ref: string };

/**
 * What a hold on a branch is for: a push command the git proxy sends GitHub (a creation, a
 * compare-and-swap update or delete, a fast-forward of a pull-request branch), or a pull-request
 * write that depends on who owns the branch.
 */
export type RefOperation = "create" | "update" | "delete" | "fast-forward" | "pull-request";

/**
 * A hold on a branch for one operation of one document, written before the operation is sent to
 * GitHub. `epoch` is the epoch of the document's record the operation was decided against, where it
 * read one.
 */
export type RefHold = RepositoryRef & {
	holder: string;
	documentId: string;
	operation: RefOperation;
	epoch?: number;
};

/**
 * What Chopin's git proxy decides a push by: which document owns each branch it pushed
 * (`owned(doc, ref)`), and which branches are a document's pull-request branches
 * (`prBranches(doc)`), keyed by repository ID and full ref name (`refs/heads/…`).
 *
 * Every push command, and every pull-request write that depends on who owns a branch, first holds
 * the branch (`take`), recording the operation before it is sent to GitHub. Its outcome is then
 * recorded by its holder alone, once: `created`, `updated`, `deleted` and `addPullRequestBranch`
 * from GitHub's ok, `release` when nothing reached GitHub, `unknown` when the answer was lost. A
 * hold whose holder never recorded an outcome (its process stopped) is settled as unknown by
 * whoever takes the branch after it expires, before they read any claim. An unknown outcome grants
 * nothing and ends every claim it can no longer vouch for, and its hold stays until it expires, so a
 * request still on its way to GitHub can't race the next one.
 *
 * Also the staging refs the proxy uploads packs to before any branch moves, recorded before each
 * upload, so a sweep can delete one a crash left. Writes are fenced by the writer lease.
 */
/** Optional exact hold identity checks enforced inside storage during settlement. */
export type HoldMatch = {
	generation?: number;
	documentId?: string;
	epoch?: number;
	matchEpoch?: boolean;
};

export type StagingSweepClaimResult =
	| { status: "claim"; generation: number; claim: string }
	| { status: "skip" }
	| { status: "claimed" }
	| { status: "gone" };

export interface DocumentRefStore {
	/** The document that owns `ref`, if any. */
	owner(ref: RepositoryRef): Promise<DocumentRefOwner | undefined>;
	/**
	 * Holds `ref` for `hold` until `until`: true, unless another holder has it and their `until` is
	 * still after `now`. Taking it over from an expired hold whose outcome was never recorded
	 * settles that outcome as unknown first. The same holder taking it again for the same document,
	 * operation and epoch, while its hold is unexpired and unsettled, only moves `until` later.
	 */
	take(lease: Lease, hold: RefHold & { now: Date; until: Date }): Promise<boolean>;
	/**
	 * As `take`, returning the server-issued monotonic hold `generation` so later renewal,
	 * settlement, and staging registration can be bound to this exact hold instance.
	 */
	takeHold(
		lease: Lease,
		hold: RefHold & { now: Date; until: Date },
	): Promise<{ generation: number } | undefined>;
	/**
	 * Moves `until` later for `hold`'s holder while it still holds `ref` unbroken: the same document,
	 * operation, epoch, and optional `generation`, unexpired at `now` and by the store's own clock,
	 * and unsettled. Otherwise false, and never takes the branch anew, as `take` would once the hold
	 * was gone, so a hold that lapsed, even for a moment, is never renewed as if it hadn't.
	 */
	renew(
		lease: Lease,
		hold: RefHold & { now: Date; until: Date; generation?: number },
	): Promise<boolean>;
	/** Nothing of the operation reached GitHub, or GitHub refused it: lets the branch go. */
	release(lease: Lease, input: RepositoryRef & { holder: string } & HoldMatch): Promise<void>;
	/**
	 * GitHub said ok to the held creation, at `sha`: its document alone owns the branch from now,
	 * in a new epoch, the branch leaves every other document's pull-request branches, and the hold
	 * ends. Nothing is recorded, and undefined, unless `holder` holds a creation of the branch. If
	 * that document is gone, nobody's claim on the branch stands, and undefined.
	 */
	created(
		lease: Lease,
		input: RepositoryRef & { holder: string; sha: string } & HoldMatch,
	): Promise<DocumentRefOwner | undefined>;
	/**
	 * GitHub said ok to the held compare-and-swap from `old` to `sha`: recorded, and true, only
	 * while its document's record is still `old` in the epoch the hold names. The hold ends.
	 */
	updated(
		lease: Lease,
		input: RepositoryRef & { holder: string; old: string; sha: string } & HoldMatch,
	): Promise<boolean>;
	/**
	 * GitHub said ok to the held delete at `old`: the document's record goes if it is still `old` in
	 * the hold's epoch, the branch leaves the document's own pull-request branches, and the hold
	 * ends.
	 */
	deleted(
		lease: Lease,
		input: RepositoryRef & { holder: string; old: string } & HoldMatch,
	): Promise<void>;
	/**
	 * GitHub's answer to the held operation was lost, so nobody knows whose push set the branch now.
	 * After a creation, no document keeps a claim on the branch: no record and no pull-request
	 * branch. After an update, a delete or a fast-forward, the document keeps none: neither its
	 * record nor its pull-request branches for it. After a pull-request write, claims stay as they
	 * were. The hold stays until its `until`.
	 */
	unknown(lease: Lease, input: RepositoryRef & { holder: string } & HoldMatch): Promise<void>;
	/**
	 * The held pull-request write opened `pullRequest` from the branch: recorded, and true, only
	 * while the hold's document owns the branch in the epoch the hold names. The hold ends.
	 */
	addPullRequestBranch(
		lease: Lease,
		input: RepositoryRef & { holder: string; pullRequest: number },
	): Promise<boolean>;
	/** Forgets `documentId`'s pull request `pullRequest`, whatever its branch. */
	dropPullRequestBranch(
		lease: Lease,
		input: { documentId: string; repositoryId: string; pullRequest: number },
	): Promise<void>;
	/** The branch of `documentId`'s pull request `pullRequest`, while it is still one of its own. */
	pullRequestBranch(
		input: { documentId: string; repositoryId: string; pullRequest: number },
	): Promise<{ ref: string } | undefined>;
	/** Whether `ref` is one of `documentId`'s pull-request branches, or a branch it owns. */
	inPullRequestBranches(input: RepositoryRef & { documentId: string }): Promise<boolean>;
	/** Whether `holder` still has any unsettled, unexpired hold in `repositoryId` at `now`. */
	hasActiveHold(repositoryId: string, holder: string, now: Date): Promise<boolean>;
	/**
	 * Under the writer lease, verifies that `(holdRef, holder, documentId, holdGeneration)` is an
	 * unsettled, unexpired hold in `repositoryId` at `now`, records the staging ref atomically, and
	 * returns its monotonic server-issued staging row `generation` (or undefined if the hold is
	 * absent/mismatched or the staging ref row already exists).
	 */
	recordStagingForHold(
		lease: Lease,
		input: GitStagingRef & {
			holdRef: string;
			holder: string;
			documentId: string;
			holdGeneration: number;
			now: Date;
		},
	): Promise<{ generation: number } | undefined>;
	/**
	 * Under the writer lease, reserves a staging ref recorded before `before` for sweep with `claim`
	 * after rechecking that `holder` holds no active unexpired branch hold in `repositoryId` at
	 * `now`. Returns the claimed row's `generation` and `claim`, `"skip"` when a live hold exists,
	 * `"claimed"` when another active sweep holds the row, or `"gone"` when absent/too fresh.
	 */
	claimStagingSweep(
		lease: Lease,
		input: RepositoryRef & {
			holder?: string;
			now: Date;
			before: Date;
			claim: string;
			claimTtlMs: number;
		},
	): Promise<StagingSweepClaimResult>;
	/**
	 * Under the writer lease, reconfirms at the external GitHub DELETE boundary that this writer
	 * still holds the lease, that the same `(generation, claim)` is still reserved on the staging
	 * row for this writer's fencing token, and that no active hold exists for `holder` at `now`.
	 */
	confirmStagingSweepClaim(
		lease: Lease,
		input: RepositoryRef & { generation: number; claim: string; holder?: string; now: Date },
	): Promise<boolean>;
	/**
	 * Releases a sweep claim on `(generation, claim)` when a remote error or abort keeps the row.
	 * With `backoff`, increments `sweep_attempts` and schedules `next_sweep_at` exponentially so
	 * unconfirmed rows stay preserved without head-of-line blocking later stale refs.
	 */
	releaseStagingSweepClaim(
		lease: Lease,
		input: RepositoryRef & {
			generation: number;
			claim: string;
			backoff?: { now: Date; baseMs: number; maxMs: number };
		},
	): Promise<void>;
	/** Records a staging ref before the proxy uploads a pack to it. */
	staging(lease: Lease, staged: GitStagingRef): Promise<void>;
	/**
	 * The proxy deleted a staging ref, or GitHub doesn't have it. When `generation` and `claim` are
	 * provided (sweep retirement), removes only that exact claimed row; when `generation` alone is
	 * provided (normal push cleanup), removes only that generation while no sweep claim owns it.
	 */
	unstaged(
		lease: Lease,
		ref: RepositoryRef & { generation?: number; claim?: string },
	): Promise<void>;
	/**
	 * Up to `limit` staging refs recorded before `before`, ordered by `COALESCE(next_sweep_at,
	 * created_at), created_at, ref`. When `now` is provided, skips rows backed off until after `now`.
	 */
	stagedBefore(before: Date, limit: number, now?: Date): Promise<GitStagingRef[]>;
}

/** A refusal Chopin couldn't confirm or rule out with GitHub (`GitHubRefusalStore.pend`). */
export type PendingGitHubRefusal = { since: Date; cause: string };

/** A machine with GitHub's refusal of a person, as they were at one moment (`getWithRefusal`). */
export type MachineWithRefusal = {
	machine?: StoredMachine;
	refusedAt?: Date;
	lastRefusedAt?: Date;
	pending?: PendingGitHubRefusal;
};

/** The team each GITHUB_ALLOWED_TEAMS entry is bound to. Writes are fenced by the writer lease. */
export interface AllowedTeamStore {
	list(): Promise<AllowedTeamRecord[]>;
	/** Binds `team.entry` unless it is bound already; the binding that stands. */
	bind(lease: Lease, team: AllowedTeamRecord): Promise<AllowedTeamRecord>;
	forget(lease: Lease, entry: string): Promise<void>;
}

/**
 * Copilot's last answer about each GitHub token people use GitHub Copilot with, by `key` (see
 * `CopilotAnswerRecord`), so a process that starts later relies on it while it lasts. Writes are
 * fenced by the writer lease.
 */
export interface CopilotAnswerStore {
	/** Keeps `answer` in place of the one kept for its key. */
	put(lease: Lease, answer: CopilotAnswerRecord): Promise<void>;
	get(key: string): Promise<CopilotAnswerRecord | undefined>;
	/**
	 * The answer kept for `key` while it is still relied on, with how many milliseconds of it are
	 * `left`: its `expiresAt` after `at`, or, where `at` isn't given, after now by storage's own
	 * clock, which `left` is then counted on too. Undefined once it has lapsed, or where none is kept.
	 */
	lasting(
		key: string,
		at?: Date,
	): Promise<{ answer: CopilotAnswerRecord; left: number } | undefined>;
	delete(lease: Lease, key: string): Promise<void>;
	/** Deletes every answer relied on until before `before`; returns how many went. */
	deleteExpired(before: Date): Promise<number>;
}

/**
 * The placeholders launches were handed, by digest. Rows are written before a placeholder is
 * handed out, so a process that starts later accepts it while its launch lasts.
 */
export interface AiPlaceholderStore {
	/**
	 * One launch's placeholders, together; throws a conflict for a digest already stored. Stores
	 * nothing and returns false when a placeholder's document is archived, or is open in another
	 * archive generation than its `generation`, so a launch prepared before an archive keeps nothing;
	 * or when its machine is revoked, or its `machineTokenHash` is no longer the machine's token.
	 */
	put(placeholders: AiPlaceholder[]): Promise<boolean>;
	/**
	 * A document's archive generation while it is open: how many times it has been archived.
	 * Undefined while it is archived, or once it is gone. Restoring it does not go back.
	 */
	generation(channelId: string): Promise<number | undefined>;
	/** The placeholder for this digest while it has not expired at `now`. */
	find(digest: Uint8Array, now: Date): Promise<AiPlaceholder | undefined>;
	/**
	 * One placeholder of the launch whose own credential has this digest, while it has not expired at
	 * `now`; undefined once the launch ended, whatever ended it.
	 */
	findLaunch(launchDigest: Uint8Array, now: Date): Promise<AiPlaceholder | undefined>;
	/**
	 * Each launch with an owner whose placeholders have not expired at `now`, once: its id, its
	 * owner, its document and its machine, so the writer lease's holder can end those nothing owns
	 * now.
	 */
	owned(
		now: Date,
	): Promise<Array<Pick<AiPlaceholder, "launchId" | "owner" | "channelId" | "machineId">>>;
	/** Ends a launch: its placeholders stop working. Returns how many there were. */
	deleteLaunch(lease: Lease, launchId: string): Promise<number>;
	/**
	 * Ends the launch whose own credential has this digest, when it was handed out on `machineId`,
	 * as `deleteLaunch` does: what the machine that holds a launch ends it by, in any process.
	 */
	deleteHeldLaunch(lease: Lease, launchDigest: Uint8Array, machineId: string): Promise<number>;
	/** Every launch on a machine, as revoking it does; returns how many placeholders went. */
	deleteForMachine(lease: Lease, machineId: string): Promise<number>;
	/**
	 * A machine's placeholders handed out under a token other than `tokenHash`, as replacing its
	 * token ends them; returns how many went.
	 */
	deleteReplaced(lease: Lease, machineId: string, tokenHash: Uint8Array): Promise<number>;
	deleteExpired(now: Date): Promise<number>;
	/**
	 * How many writes this process has committed that end a placeholder's authority before it
	 * expires: a launch ended, a machine revoked or its launches ended, a document archived, and a
	 * credential connected, replaced or removed. Each is counted once its write settles and before
	 * its caller hears so. Each is written under the writer lease, checked in its own transaction, so
	 * a process that no longer holds the lease commits none, and is refused rather than acknowledge
	 * one its successor would not count. One process serves a database at a time, so while it holds
	 * the writer lease a count unchanged across a read says none completed meanwhile. Expiry is not
	 * counted: a reader checks the deadline itself.
	 */
	cutoffs(): number;
}

/**
 * Each request the AI proxy sends, recorded under the writer lease before it is sent and completed
 * once when its answer ends. A request whose process stopped first is marked unknown by the next
 * holder of the lease, never lost or counted twice.
 */
export interface AiUsageStore {
	/** Records a request about to be sent, as pending. An id already stored keeps its first record. */
	begin(lease: Lease, attempt: AiAttemptStart): Promise<void>;
	/**
	 * Completes a pending request with how it ended. Changes nothing, and returns false, for one
	 * already completed or marked unknown, so a completion sent again is never counted twice.
	 */
	complete(lease: Lease, id: string, result: AiAttemptResult): Promise<boolean>;
	/**
	 * Marks unknown, at `at`, every request an earlier holder of `lease` left pending: its process
	 * stopped between sending it and recording how it ended. Returns how many.
	 */
	retire(lease: Lease, at: Date): Promise<number>;
	get(id: string): Promise<AiAttempt | undefined>;
	/**
	 * One person's requests started at or after `since`, by provider and model, most requested
	 * first. Only requests sent and ended (`ok` or `error`) count as requests; pending and unknown
	 * ones are counted apart, and unsent ones not at all.
	 */
	summary(userId: string, since: Date): Promise<AiModelTotals[]>;
	/** Removes requests started before `before` that are no longer pending. Returns how many. */
	deleteBefore(lease: Lease, before: Date): Promise<number>;
}

/** MCP sessions, which a restart no longer ends. Idle ones are swept. */
export interface McpSessionStore {
	/** Idempotent: an id already stored keeps its first record. */
	create(session: McpSession): Promise<void>;
	find(id: string): Promise<McpSession | undefined>;
	/** Records activity; false for an unknown session. Never moves `lastSeenAt` back. */
	touch(id: string, now: Date): Promise<boolean>;
	/** Forgets sessions not seen since `before`; returns how many. */
	deleteIdle(before: Date): Promise<number>;
}

/**
 * `invoke_planner` calls made under an idempotency key, one record per caller, document and key.
 * A call claims its key before its instruction is posted, naming the Chat entry the instruction
 * becomes and the result it answers, then marks the claim invoked once it reached a turn, or
 * uncertain when a running turn did not confirm taking it, or releases a claim under which
 * nothing was posted. Writes are fenced by the writer lease. A record
 * past `expiresAt` counts as absent, and a document's records go with it.
 */
export interface McpInvocationStore {
	/**
	 * Stores `invocation`, not invoked, unless an unexpired record holds its scope. Returns the
	 * record that holds the scope afterwards, and whether it is this one.
	 */
	claim(
		lease: Lease,
		invocation: Omit<McpInvocation, "invokedAt" | "uncertainAt">,
	): Promise<{ record: McpInvocation; claimed: boolean }>;
	/**
	 * Marks the claim naming `entryId` invoked at `at`, optionally updating its stored `result`
	 * atomically; false when no such claim waits for it.
	 */
	complete(
		lease: Lease,
		scope: McpInvocationScope & { entryId: string },
		at: Date,
		result?: McpInvocationResult,
	): Promise<boolean>;
	/** Marks the claim naming `entryId` uncertain at `at`; false when no such claim waits for it. */
	uncertain(
		lease: Lease,
		scope: McpInvocationScope & { entryId: string },
		at: Date,
	): Promise<boolean>;
	/** Removes the claim naming `entryId` unless it is invoked or uncertain; false when there is none. */
	release(lease: Lease, scope: McpInvocationScope & { entryId: string }): Promise<boolean>;
	get(scope: McpInvocationScope): Promise<McpInvocation | undefined>;
	/** Removes records that expired at or before `now`; returns how many. */
	deleteExpired(now: Date): Promise<number>;
}

/**
 * Acknowledged Planner requests whose turn has not started, one row each. Every write is fenced
 * by the writer lease and conditional on the row's state; a write that does not apply changes
 * nothing and says why. The same changes can ride a `collaboration.commit`, which is how a row
 * is made durable no later than the entry that acknowledges it.
 */
/**
 * The rows an earlier release kept for Planner requests that waited for a turn. Nothing waits for a
 * Planner now, so nothing reads or writes them; the table is kept, with its rows, so a rollback
 * finds them as they were, and only closed.
 */
export interface DeferredTurnStore {
	/**
	 * Closes every row still open, under the writer lease: a `waiting` row becomes `cancelled`
	 * and a `started` one `interrupted`, so the message each was kept for stays in its Chat as an
	 * ordinary posted one that no Planner ever took. Returns how many rows it closed. A row already
	 * closed is left as it is, so this can run at every start.
	 */
	retire(lease: Lease, at: Date): Promise<number>;
}

/**
 * The apps people connected to Chopin with OAuth, and their grants. Every change to a grant is
 * conditional on the row as read, so two processes, or two requests, never both move one.
 */
export interface OAuthStore {
	client(id: string): Promise<OAuthClientRecord | undefined>;
	/** Records that the client was approved, redeemed a code or refreshed a token at `at`. */
	useClient(id: string, at: Date): Promise<void>;
	/**
	 * Stores a grant whose code is not redeemed yet (`generation` 0), and its client unless stored
	 * already, in one write that is ordered with `signOut` of its approving login and with a GitHub
	 * refusal of its person, recorded or pending: it stores nothing, and returns false, once that
	 * login has signed out, has expired or is gone, while GitHub's refusal of the person stands or is
	 * pending, or when the login was one the person had when GitHub refused them, even if a later
	 * sign-in has lifted the refusal.
	 */
	approve(grant: OAuthGrantRecord, client: OAuthClientRecord): Promise<boolean>;
	grant(id: string): Promise<OAuthGrantRecord | undefined>;
	/**
	 * Grant `id` and the time on the store's clock, read in one statement: the database's, or
	 * `at`, the caller's, where storage is kept in its process. A grant's 30 and 90 days are judged
	 * as of that time.
	 */
	grantNow(id: string, at: Date): Promise<{ grant: OAuthGrantRecord; now: Date } | undefined>;
	/** The grant whose code has this digest, redeemed or not. */
	byCode(codeHash: Uint8Array): Promise<OAuthGrantRecord | undefined>;
	/**
	 * Redeems the grant's code: generation 0 becomes 1 at `at`, while the code hasn't expired and
	 * the grant hasn't ended, binding the grant to `dpopJkt` when given. Returns whether this call
	 * redeemed it; where it could, `pending`, changing nothing, while a GitHub refusal of the grant's
	 * person is pending (`GitHubRefusalStore.pend`), decided in one step with the grant's state,
	 * ordered with that as an approval is.
	 */
	redeem(id: string, at: Date, dpopJkt?: string): Promise<boolean | "pending">;
	/**
	 * Records a DPoP proof's first use, remembered until `until`: true for the first call with
	 * `digest`, false for every later one, whichever process makes it.
	 */
	spendProof(digest: Uint8Array, until: Date): Promise<boolean>;
	/**
	 * Moves a redeemed grant from generation `from` to `from + 1` at `at`, only while it is at
	 * `from` and hasn't ended. Returns whether this call moved it, or `pending`, as `redeem`.
	 */
	rotate(id: string, from: number, at: Date): Promise<boolean | "pending">;
	/**
	 * Whether the grant is still at `generation` and hasn't ended; where it is, `pending` while a
	 * GitHub refusal of its person is pending, decided in one step as `rotate` is.
	 */
	standsAt(id: string, generation: number): Promise<boolean | "pending">;
	/** Ends the grant at `at`; false when it had ended already or doesn't exist. */
	revoke(id: string, at: Date): Promise<boolean>;
	/**
	 * The browser login `sessionId` is signing out: every grant it approved ends, and an approval
	 * in it that hasn't been stored yet never is. Returns how many grants ended.
	 */
	signOut(sessionId: string, at: Date): Promise<number>;
	/**
	 * Records at `at` that the person saw the redeemed grant, once: false when it was seen already,
	 * has ended, isn't redeemed yet or doesn't exist.
	 */
	acknowledge(id: string, at: Date): Promise<boolean>;
	/** `userId`'s grants that are redeemed and haven't ended, newest first. */
	list(userId: string): Promise<OAuthGrantRecord[]>;
	/**
	 * Stores a new device authorization, unless `limit` are waiting already at its `createdAt`
	 * (started by then and not expired; returns false then). A user code already in use, which a retry with another one avoids,
	 * throws a conflict.
	 */
	startDevice(request: OAuthDeviceRecord, limit: number): Promise<boolean>;
	/** The device authorization whose device code has this digest. */
	device(deviceHash: Uint8Array): Promise<OAuthDeviceRecord | undefined>;
	/** The device authorization whose user code has this digest. */
	deviceByUserCode(userCode: Uint8Array): Promise<OAuthDeviceRecord | undefined>;
	/**
	 * Approves a device authorization in one write: while it is undecided and hasn't expired at
	 * `grant.createdAt`, stores `grant` (whose code is the device code) and its client as `approve`
	 * does, with the same refusals, and records the decision. "decided" when it was decided or had
	 * expired, "refused" when `approve`'s guards refused it; nothing is written in either case.
	 */
	approveDevice(
		deviceHash: Uint8Array,
		grant: OAuthGrantRecord,
		client: OAuthClientRecord,
	): Promise<"approved" | "decided" | "refused">;
	/** Records a denial at `at`, while it is undecided and hasn't expired; whether this call did. */
	denyDevice(deviceHash: Uint8Array, at: Date): Promise<boolean>;
	/**
	 * Records a poll at `at`. One sooner than the interval after the last poll adds 5 seconds to
	 * the interval (RFC 8628 slow_down). Undefined when there is no such authorization.
	 */
	pollDevice(
		deviceHash: Uint8Array,
		at: Date,
	): Promise<{ slowDown: boolean; intervalSeconds: number } | undefined>;
	/**
	 * Forgets grants that ended, codes never redeemed, clients unused for 90 days, sign-outs older
	 * than a day whose login is gone, device authorizations an hour past their expiry, and DPoP
	 * proofs past their time, as of `now`; returns how many rows went.
	 */
	sweep(now: Date): Promise<number>;
}

/**
 * Automatic Planner instructions that wait for a sleeping Planner, one row each, until they are
 * delivered, expire, or their document or focused child is archived. Every write is fenced by
 * the writer lease.
 */
export interface SystemInstructionStore {
	keep(
		lease: Lease,
		input: PendingSystemInstruction,
		limit: number,
	): Promise<{ result: "kept" | "full" | "closed"; expired: boolean }>;
	/** Whether the document holds the instruction `id`, delivered or not, until it expires. */
	seen(channelId: string, id: string, now: Date): Promise<boolean>;
	/** Whether an instruction with request key `key` still waits to be delivered. */
	waiting(channelId: string, key: string, now: Date): Promise<boolean>;
	/** A person's request at `before` lets the instructions queued before it be delivered. */
	allow(lease: Lease, channelId: string, before: Date): Promise<void>;
	/**
	 * Takes the oldest waiting instruction a request let through, unless another claim under this
	 * lease holds it. `sending` says an earlier attempt may have sent its prompt already;
	 * `unsentTries` counts the earlier attempts whose turn ended before it went out.
	 */
	claim(lease: Lease, input: {
		channelId: string;
		now: Date;
		token: string;
		until: Date;
	}): Promise<(PendingSystemInstruction & { sending: boolean; unsentTries: number }) | undefined>;
	/**
	 * Records, before its prompt goes out, that the claim `token` is sending it. False when the
	 * claim, the instruction or its time is gone, and the prompt must not go out.
	 */
	sending(lease: Lease, channelId: string, id: string, token: string, now: Date): Promise<boolean>;
	/**
	 * Ends the claim `token`: `delivered` (sent, may have been sent, or dropped); `waiting` again with
	 * nothing tried; or `unsent`, waiting again after a turn that ended before its prompt went out,
	 * which counts in `unsentTries`.
	 */
	settle(
		lease: Lease,
		channelId: string,
		id: string,
		token: string,
		outcome: "delivered" | "waiting" | "unsent",
	): Promise<void>;
	expire(lease: Lease, now: Date): Promise<readonly string[]>;
}

/** The complete durable boundary. No provider-specific primitive crosses it. */
export interface StorageAdapter {
	readonly experiments: ExperimentStore;
	readonly driver: string;
	readonly users: UserStore;
	readonly sessions: SessionStore;
	readonly revocationsOwed: RevocationOwedStore;
	readonly credentialForms: CredentialFormStore;
	readonly navigation: NavigationStore;
	readonly channels: ChannelStore;
	readonly collaboration: CollaborationStore;
	readonly leases: LeaseStore;
	readonly jobs: BackgroundJobStore;
	readonly research: ResearchWorkspaceStore;
	readonly images: ImageStore;
	readonly chatAttachments: ChatAttachmentStore;
	readonly chatQueue: ChatQueueStore;
	readonly buildHolds: BuildHoldStore;
	readonly decisionAnswers: DecisionAnswerStore;
	readonly decisionInbox: DecisionInboxStore;
	readonly versions: DocumentVersionStore;
	readonly machines: MachineStore;
	readonly pool: PoolStore;
	readonly plannerHolds: PlannerLinkHoldStore;
	readonly plannerModelChoices: PlannerModelChoiceStore;
	readonly plannerCatalogs: PlannerCatalogStore;
	readonly chatThreads: ChatThreadStore;
	readonly plannerCredentials: PlannerCredentialStore;
	readonly machineDatabases: MachineDatabaseStore;
	readonly repositoryLogins: RepositoryLoginStore;
	readonly aiCredentials: AiCredentialStore;
	readonly aiPlaceholders: AiPlaceholderStore;
	readonly copilotAnswers: CopilotAnswerStore;
	readonly allowedTeams: AllowedTeamStore;
	readonly githubRefusals: GitHubRefusalStore;
	readonly documentRefs: DocumentRefStore;
	readonly aiUsage: AiUsageStore;
	readonly mcpSessions: McpSessionStore;
	readonly mcpInvocations: McpInvocationStore;
	readonly oauth: OAuthStore;
	readonly systemInstructions: SystemInstructionStore;
	readonly deferredTurns: DeferredTurnStore;

	/**
	 * The database's clock, which every Chopin process sharing this storage reads alike, whatever
	 * its own clock says. Storage kept in one process has none: its clock is that process's.
	 */
	now?(): Promise<Date>;
	/**
	 * The latest time `now` has answered in this process, by any storage of this kind: no later
	 * reading of a database clock that stepped back is earlier than a launch's start read before it.
	 */
	latestNow?(): Date | undefined;
	migrate(): Promise<void>;
	health(): Promise<void>;
	close(): Promise<void>;
	/**
	 * The same storage, its calls made on a small pool of connections of their own, with what
	 * reopens them (`recycle`): it closes them at once, failing what is under way on them, and makes
	 * later calls on new ones, as for connections that stay stuck while the database answers others.
	 * No other caller's connections, the writer lease's included, are touched. Storage kept in one
	 * process has none.
	 */
	detached?(): { storage: StorageAdapter; recycle(): Promise<void> };
}
