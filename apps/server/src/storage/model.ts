import type { ResourceLimits, ResourcesReport } from "@chopin/protocol/connector";
import type { UnsavedThing } from "@chopin/protocol/reasons";
import { StorageError } from "./errors";

import type { OpenCard } from "../questions/open-cards";
import type { SettledCard } from "../questions/settled-cards";

/** Values storage adapters may persist without knowing their domain schema. */
export type JsonValue =
	| null
	| boolean
	| number
	| string
	| JsonValue[]
	| { [key: string]: JsonValue };

export type UserRecord = {
	id: string;
	login: string;
	avatarUrl: string;
	createdAt: Date;
	updatedAt: Date;
};

export type PutUser = Omit<UserRecord, "createdAt" | "updatedAt"> & {
	now: Date;
};

/** Image bytes uploaded to one document, addressed by their SHA-256. */
export type StoredImage = {
	channelId: string;
	sha256: string;
	mimeType: string;
	bytes: Uint8Array;
	size: number;
	uploadedBy: string;
	createdAt: Date;
};

export type PutImage = Omit<StoredImage, "size" | "createdAt"> & { now: Date };

/**
 * An image or text file uploaded to a document's Chat. It is only the uploader's until a message
 * is sent with it (`entryId` is then that message's id, and `position` its place among the
 * message's files); a person who can read the document reads it from then on.
 */
export type StoredChatAttachment = {
	id: string;
	channelId: string;
	name: string;
	kind: "image" | "file";
	/** What the bytes are, as sniffed on arrival, never what the sender claimed. */
	mimeType: string;
	bytes: Uint8Array;
	size: number;
	uploadedBy: string;
	createdAt: Date;
	entryId?: string;
	position?: number;
	/** What an image was before the browser sent a smaller copy of it, as its sender said. */
	original?: ChatAttachmentOriginal;
};

export type ChatAttachmentOriginal = { size: number; width: number; height: number };

/** A message waiting in line for a Planner turn, as `ChatQueueStore` keeps it. */
export type ChatQueueRow = {
	channelId: string;
	/** The root message id of the thread it waits in; empty for the top-level Chat. */
	thread: string;
	entryId: string;
	/** Its sender, whose request its turn is. */
	userId: string;
	handle: string;
	/** The login session it was sent from, which its turn is run for. */
	sessionId?: string;
	focus?: { channelId: string; title: string };
	/** Set on an instruction another document's orchestration sent: that document. */
	orchestrated?: { source: string; from: string };
	/** An MCP caller's instruction, read as written. */
	invoked?: boolean;
	/**
	 * Set on an MCP caller's instruction kept while a machine starts the document's Planner: what its
	 * start reads again of its caller (`KeptCaller` in `chat/message-queue.ts`).
	 */
	caller?: { asked: string; generation: number; grant: string };
	repository?: { id: string; owner: string; name: string; defaultBranch: string };
	createdAt: Date;
};

/**
 * A Build plan press kept until the document's Planner runs, as `BuildHoldStore` keeps it: one per
 * document. Live until it ends (`endedAt`): built once its build is queued, or without a build
 * (`ended` says why). The ended one stays until the next press replaces it.
 */
export type BuildHold = {
	channelId: string;
	/** The press's own request id: pressing again with it answers this hold. */
	id: string;
	/**
	 * Its place among the document's holds, from 1, one more than the hold it replaced: what tells
	 * an earlier hold from a later one, as no clock does.
	 */
	seq: number;
	/** Who pressed it, whose request its draft and build are. */
	userId: string;
	handle: string;
	repository: { id: string; owner: string; name: string; defaultBranch: string };
	/** The document's revision when it was pressed: the one revision it may build. */
	planRevision: number;
	/**
	 * The document's last build when it was pressed, by id: any build after it in the document's
	 * history, by anyone, is its build. None when the document had none.
	 */
	afterBuild?: string;
	createdAt: Date;
	/** When it gives up waiting for the Planner. */
	expiresAt: Date;
	/** What its request asked for, used when it runs; none for a press made before they were kept. */
	options?: BuildHoldOptions;
	/** When its draft started, so the draft's silence limit applies after a restart too. */
	draftedAt?: Date;
	/** When it ended. */
	endedAt?: Date;
	/** Why it ended without a build, in the words people read; none when its build was queued. */
	ended?: string;
};

/** What a kept build request asked of its build, as `startPlanBuild` takes it. */
export type BuildHoldOptions = {
	requireSettledDecisions?: boolean;
	/** The caller's operation key, recorded on the graph's approval. */
	operationKey?: string;
	/** Whether a stopped or failed build of the same tasks is built again. */
	retry?: boolean;
	/** An agent's request: it starts nothing once its person has no live Chopin sign-in here. */
	signIn?: boolean;
	/**
	 * The Chopin login it was asked under: it runs only while that very login is signed in, so a
	 * sign-out, even one followed by a new sign-in, refuses it for good.
	 */
	sessionId?: string;
	/**
	 * When a Build plan press was made, on the database's clock, as it was kept (ISO 8601): what the
	 * build it leads to counts from, so signing its presser out everywhere after it refuses that build.
	 */
	asked?: string;
	/** Its presser's sign-out generation, read with `asked` (`signOutGeneration`). */
	generation?: number;
};

export type PutChatAttachment =
	& Omit<StoredChatAttachment, "size" | "createdAt" | "entryId" | "position">
	& {
		now: Date;
	};

/** What a person has uploaded to one document and not yet sent. */
export type StagedChatAttachments = { count: number; bytes: number };

/** A saved answer to a decision the Planner left open, waiting for a Planner turn to act on it. */
export type DecisionAnswer = {
	decisionId: string;
	/** The decision's saved generation; a reopened and saved again decision has a newer one. */
	generation: number;
	savedAt: Date;
	/** The turn claimed to carry it, whose notice id it is; absent while it waits for one. */
	turnId?: string;
};

/** Where a Decisions inbox page ends: the last card's sort key. `askedAt` is -1 for none. */
export type DecisionInboxCursor = { askedAt: number; cardId: string; channelId: string };

/** One open card of a listed document, with what the inbox shows of the document. */
export type DecisionInboxRow = {
	channel: Pick<
		ChannelRecord,
		| "id"
		| "repositoryId"
		| "repositoryOwner"
		| "repositoryName"
		| "parentChannelId"
		| "title"
		| "slug"
		| "revision"
	>;
	/** A child's top-level parent. */
	parent?: { id: string; title: string; slug: string };
	card: OpenCard;
	/** The person marked this generation of the card seen, or a later one. */
	seen: boolean;
};

export type DecisionInboxQuery = {
	userId: string;
	repositoryIds: string[];
	limit: number;
	after?: DecisionInboxCursor;
};

/** One settled card of a searchable document that a search found, with its document. */
export type DecisionHistoryRow = Omit<DecisionInboxRow, "card" | "seen"> & { card: SettledCard };

export type DecisionHistoryQuery = {
	repositoryIds: string[];
	/** Lowercased words (`searchWords`), each of which a card or its place must hold. */
	words: string[];
	limit: number;
	after?: DecisionInboxCursor;
};

export type DecisionSeen = {
	userId: string;
	cards: Array<{ channelId: string; cardId: string; generation: number }>;
	now: Date;
};

export type SaveDecisionAnswer = {
	channelId: string;
	decisionId: string;
	generation: number;
	savedAt: Date;
};

/**
 * One editing session in a document's history and the source it left behind.
 * Consecutive edits by the same author within the idle gap extend one session.
 */
/** A person whose edits a version holds. */
export type DocumentVersionAuthor = { id: string; login: string; avatarUrl?: string };

export type DocumentVersion = {
	id: string;
	channelId: string;
	/** The first person whose edits these were; absent when Chopin itself wrote them. */
	authorId?: string;
	authorLogin?: string;
	authorAvatarUrl?: string;
	/** Everyone whose edits these were, in the order of their first edit; empty for Chopin's. */
	authors: DocumentVersionAuthor[];
	revision: number;
	sourceHash: string;
	startedAt: Date;
	updatedAt: Date;
	/** A one-line account of the session, present only while it describes the current source. */
	summary?: string;
};

export type StoredDocumentVersion = DocumentVersion & { source: string };

export type RecordDocumentVersion = {
	channelId: string;
	/** The person whose edits these are; absent when Chopin itself made them. */
	authorId?: string;
	/** Everyone whose edits these are, in the order of their first edit; `[authorId]` if absent. */
	authorIds?: string[];
	revision: number;
	source: string;
	sourceHash: string;
	/** When the first of these edits was made; `now` if absent. */
	startedAt?: Date;
	/** When the last of these edits was made. */
	now: Date;
	/**
	 * Edits closer together than this extend the latest session when they are of the same kind:
	 * people's, whoever made them, or Chopin's own.
	 */
	idleMs: number;
	/** A session that began longer ago than this is not extended; no limit if absent. */
	spanMs?: number;
	/** Never extends the latest session, as for a restore. */
	newSession?: boolean;
};

export type SummarizeDocumentVersion = {
	channelId: string;
	id: string;
	/** The source the summary describes; a session that has moved on since keeps none. */
	sourceHash: string;
	summary: string;
};

export type UserProject = {
	userId: string;
	repositoryId: string;
	repositoryOwner: string;
	repositoryName: string;
	position: number;
	addedAt: Date;
};

export type AddUserProject = Omit<UserProject, "position" | "addedAt"> & { now: Date };

export type AddUserProjectResult = {
	project: UserProject;
	added: boolean;
};

export type RecordNavigationVisit = AddUserProject & {
	documentId: string;
};

export type UserNavigation = {
	userId: string;
	lastDocumentId: string | undefined;
	revision: number;
	updatedAt: Date;
};

export type UserNavigationSnapshot = {
	projects: UserProject[];
	navigation: UserNavigation | undefined;
	lastDocumentRepositoryId: string | undefined;
};

export type CompareNavigationResult = {
	navigation: UserNavigation;
	updated: boolean;
};

/** Public session metadata, also referenced by durable agent ownership. */
export type WebSession = {
	id: string;
	userId: string;
	expiresAt: Date;
	createdAt: Date;
};

/** Opaque authenticated ciphertext; storage never receives plaintext GitHub credentials. */
export type SessionCredentials = {
	secretHash: Uint8Array;
	ciphertext: Uint8Array;
	revision: number;
};

export type StoredWebSession = WebSession & {
	credentials?: SessionCredentials;
	/**
	 * When its browser signed out while work rested on it: it is kept, without its cookie, only for
	 * that work (`rests`), and deleted once none is left.
	 */
	signedOutAt?: Date;
	/** The work resting on it now (`SessionStore.rest`), as storage read it with the login. */
	rests?: LoginRest[];
	/** The SHA-256 of the refresh token a renewal presented for its revision (`SessionStore.present`). */
	presented?: Uint8Array;
};

/**
 * A turn work rests on a login for: its agent session, the turn's id in it, and the AI launch the
 * session held as the turn started, where it held one.
 */
export type RestTurn = { session: string; turn: string; launch?: string };

/**
 * Work resting on a login (`SessionStore.rest`): what it is, the agent session's turn it was written
 * for, and the id this write of it got, which a removal names so it never removes a newer write.
 */
export type LoginRest = { work: string; restId: string; turn: RestTurn };
export type CreateWebSession = WebSession & { credentials?: SessionCredentials };

/**
 * How a browser's sign-out went (`SessionStore.signOut`): the login is kept, without its cookie, for
 * the work resting on it (`held`); it is deleted; or storage had no such login.
 */
export type SignedOut =
	| { outcome: "held"; rests: LoginRest[]; signedOutAt: Date }
	| { outcome: "deleted" }
	| { outcome: "missing" };

/**
 * What a rest's write did: recorded, with its id, or not; and which held logins it left with no rest
 * and deleted.
 */
export type Rested = { restId?: string; ended: string[] };

/** One checkout a paired machine serves. */
export type MachineRepository = {
	repositoryId: string;
	repository: string;
	commit: string;
	branch?: string;
};

/** Opaque authenticated ciphertext of a machine's own GitHub App user token pair. */
export type MachineCredentials = {
	ciphertext: Uint8Array;
	revision: number;
};

/** A token issued to replace a machine's, by its hash, and when it was issued. */
export type PendingMachineToken = { hash: Uint8Array; issuedAt: Date };

/** A machine's token and the one pending to replace it, if any, by their hashes. */
export type MachineTokens = { tokenHash: Uint8Array; pendingHash?: Uint8Array };

/**
 * Who a machine belongs to: the person who paired it, or the server, for a pool machine an operator
 * paired, which every admitted person may use and nobody owns.
 */
export type MachineOwner = { kind: "user"; userId: string } | { kind: "pool" };

/** The person a machine belongs to; none for a pool machine, which nobody owns. */
export function machineUser(machine: { owner: MachineOwner }): string | undefined {
	return machine.owner.kind === "user" ? machine.owner.userId : undefined;
}

/**
 * A local agent paired once by its owner, or a pool machine. Storage holds a hash of its bearer
 * token, never the token, and its GitHub credentials only as ciphertext; a pool machine has none.
 */
export type StoredMachine = {
	id: string;
	owner: MachineOwner;
	label: string;
	repositories: MachineRepository[];
	autoRun: boolean;
	tokenHash: Uint8Array;
	/** When its token was issued, where one replaced the token it was paired with. */
	tokenIssuedAt?: Date;
	/**
	 * A token issued to replace its token, which becomes its token once first used; until then the
	 * token it replaces still works.
	 */
	pendingToken?: PendingMachineToken;
	credentials?: MachineCredentials;
	createdAt: Date;
	lastSeenAt: Date;
	/** GitHub refused its stored authorization; the owner must pair it again. */
	reauthorizeAt?: Date;
	revokedAt?: Date;
	/**
	 * Why its connector said it can't run agents in microVMs, and the fix where there is one, until a
	 * connection that runs them clears it.
	 */
	vmProblem?: MachineVmProblem;
	/**
	 * The CPU and memory limits its owner saved for its agents; one not saved is its default, worked
	 * out from the host its connector last reported.
	 */
	resourceLimits?: ResourceLimits;
	/**
	 * What its connector last reported of its host's size and the limits it applies; none from a
	 * connector from before machine resources.
	 */
	resourceReport?: ResourcesReport;
	/**
	 * The capability labels its connector last reported, such as `os:linux` and `tool:cuda`; none
	 * from a connector that reports none.
	 */
	capabilities?: string[];
	/** When the server marked this pool machine draining: it takes nothing new until the mark goes. */
	drainingAt?: Date;
	/**
	 * The Azure virtual machine a pool machine is, lower-cased, where it paired with that VM's
	 * attestation; a VM pairs so once, so no other machine, even a revoked one, has it.
	 */
	resourceId?: string;
	vmId?: string;
	helperPublicKey?: string;
	snapshotSignerRevokedAt?: Date;
	snapshotMode?: { chain: string; kind: "image" | "legacy" };
	/**
	 * The runner a pool machine is leased as, set once (`MachineStore.lease`): its key
	 * (`runnerKey`), its document, and who asked for the work that leased it, and when.
	 */
	lease?: MachineLease;
	/**
	 * The builder lease a pool machine is leased as instead, set once (`MachineStore.leaseBuilder`):
	 * it runs one base build and no document's work.
	 */
	builder?: { id: string; at: Date };
	/** When this pool machine was spent: it admits nothing again, ever. */
	spentAt?: Date;
	/** When the pool scaler said this machine's VM is gone, once Azure confirmed it. */
	deletedAt?: Date;
	/**
	 * Whether the Planner a pool machine runs as its document's runner has its own last turn saved
	 * (true) or ended it not saved (false): none while that isn't known, from a turn's start until its
	 * client says (`MachineStore.plannerRecord`). Kept while a background job's files aren't saved
	 * (`plannerJobs`), when the Planner as a whole isn't saved, whatever this says, so it is saved
	 * again once the last of them is.
	 */
	plannerSaved?: boolean;
	/** The number of the last turn begun (or Planner placed) there, which `plannerSaved` is of. */
	plannerTurn?: number;
	/** That turn's id, as its link sent it; none for a Planner placed there that has run no turn. */
	plannerTurnId?: string;
	/**
	 * The background jobs of that Planner whose files aren't known saved, by session, each with its
	 * turn begun last: from that turn's start until the job's own word on it says they are saved.
	 */
	plannerJobs?: Record<string, string>;
	/**
	 * What that Planner's client named as not saved when it last said its own last turn isn't
	 * (`flushed: false`): why, and the files, commits or stash it is. None once it says that turn is
	 * saved, or a later turn begins.
	 */
	plannerUnsaved?: UnsavedThing[];
};
/** What storage keeps of the Planner a pool machine runs as its document's runner, written whole. */
export type PlannerRecord =
	& Required<Pick<StoredMachine, "plannerTurn">>
	& Pick<StoredMachine, "plannerTurnId" | "plannerSaved" | "plannerJobs" | "plannerUnsaved">;
/** What a pool machine is leased as: one document's runner. */
export type MachineLease = { key: string; document: string; userId: string; at: Date };

/**
 * What must be identical on the runner that saved a memory image and the runner that resumes it: the
 * virtual machine the image describes, down to its CPU features and devices.
 */
export type RestoreCompatibility = {
	/**
	 * The SHA-256 of the CPU profile the guest was given, the CPUID and MSR values every pool host gives its
	 * guests: a profile has no other name, so this is its whole identity. None until a profile is pinned: an
	 * image whose CPU isn't known never resumes.
	 */
	cpuFeatures: string | null;
	/** The SHA-256 of the virtual machine monitor's binary. */
	vmm: string;
	/** The version of the monitor's snapshot format. */
	snapshotFormat: number;
	/** The SHA-256 of the guest firmware. */
	firmware: string;
	/** The digest of the read-only tools disk attached to the guest; none without one. */
	toolsDisk: string | null;
	/** The SHA-256 of the helper's canonical launch spec of the guest (its devices, CPUs, memory, firmware). */
	devices: string;
	/** The guest's memory size, in bytes. */
	memoryBytes: number;
};

/**
 * Whom a Planner acts for, as Chopin recorded it with a memory image: compared at a wake, besides the
 * live checks every Planner launch passes again (repository access, admission, sign-in, archive).
 */
export type PlannerAuthority = {
	/** The person the runner was leased for (`MachineLease.userId`), whose sign-in its launches rest on. */
	requester: string;
	/** The document's repository, as Chopin records it (`ChannelRecord.repositoryId`). */
	repositoryId: string;
	/** The version of the set of credential kinds a Planner launch is handed. */
	credentialSet: string;
};

/**
 * The memory image a generation was saved with, as Chopin recorded it from the signed checkpoint: what a
 * wake checks before it resumes the Planner's processes from it instead of booting its disk.
 */
export type SnapshotMemory = {
	/** The guest's memory file: its digest (the same scheme as a disk's) and size. */
	memory: { digest: string; bytes: number };
	/** The monitor's saved vCPU and device state: its digest and size. */
	state: { digest: string; bytes: number };
	/** The monitor's configuration as it wrote it, its digest and size: compared at a wake, never trusted. */
	config: { digest: string; bytes: number };
	/** The generation the memory was restored from before this checkpoint; none for a chain's first. */
	parent?: number;
	/**
	 * The document the helper's signed checkpoint named, copied as signed when the generation was
	 * recorded and never derived from a later lease: a wake for another document's lease boots the disk.
	 */
	document: string;
	/**
	 * Whether the helper signed the checkpoint as terminal: taken as the VM slept, which then stopped
	 * without running again. A turn-end checkpoint's VM ran on after it, so its memory never restores.
	 */
	terminal: boolean;
	compatibility: RestoreCompatibility;
	/**
	 * Whether the guest's launcher said, when it was saved, that its VM Generation ID driver is bound, so
	 * it reseeds its random generator on a restore: the guest's own claim, recorded by Chopin.
	 */
	reseeds: boolean;
	authority: PlannerAuthority;
	/** The version of the document's memory key the image is encrypted with. */
	keyVersion: number;
};

export type SnapshotGeneration = {
	generation: number;
	baseId: string;
	digest: string;
	turn: string;
	signerKeyId: string;
	signerMachineId: string;
	recordedAt: number;
	attestationFingerprint: string;
	snapshotId: string;
	/** The SHA-256 of the generation's manifest as Chopin accepted it. */
	manifestSha256: string;
	aliasedFrom?: number;
	/** The memory image saved with it; none for a disk-only save. A rollback carries its generation's. */
	memory?: SnapshotMemory;
};

export type SnapshotAlias = {
	fromGeneration: number;
	generation: number;
	machineId: string;
	contentHash: string;
};

export type SnapshotState = {
	chain: string;
	machineId: string;
	baseId: string;
	baseContent?: { id: string; rawSha256: string; compactSha256: string };
	head?: SnapshotGeneration;
	alias?: SnapshotAlias;
	aliasBlocked?: true;
	issuedTurns?: { turn: string; session?: string }[];
	notices?: { id: string; text: string }[];
	/**
	 * A person asked to restore the Planner's files to a saved point: `record` is that generation as
	 * Chopin recorded it. The next wake restores it and records it again as the next generation.
	 */
	rollback?: { record: SnapshotGeneration };
	/**
	 * The chain's saved files are sealed under the document's data key: set when it starts while
	 * snapshot encryption is on. A chain whose saved files are sealed otherwise than encryption is now
	 * can't be restored.
	 */
	sealed?: true;
	/**
	 * The Planner starts from another document's saved point: `record` is that generation of chain
	 * `chain` of document `document`, as Chopin recorded it there. Its objects stay in that document's
	 * prefix until this chain's first save is recorded, which copies them in, and ends the fork.
	 */
	fork?: {
		document: string;
		chain: string;
		record: SnapshotGeneration;
		/** Who started it, whose access to the source is checked again before a copier reads it. */
		by?: string;
	};
	/** The saved point a fork started this chain from, once its first save was recorded. */
	forkedFrom?: { document: string; generation: number };
	loss?: {
		at: number;
		turn?: string;
		jobs?: string[];
		settled?: true;
	};
};

export type SnapshotView = {
	chain: string;
	state: SnapshotState | undefined;
	machine: StoredMachine | undefined;
	priorLeaseActive: boolean;
	signerRevoked: boolean;
	/**
	 * With the request's Planner credential (`SnapshotAccess.credential`): when it ends, on this
	 * process's monotonic clock (`performance.now()`), as the time storage's own clock gives it left
	 * with every lock of the change held, counted from before storage was asked, so the time its
	 * answer took to arrive is never added to it. What decides whether it is still live when what the
	 * change made is handed out: no server process's wall clock.
	 */
	credentialEnds?: number;
	/** A collection of the document's prefix in the snapshot store is under way. */
	collecting?: true;
	/**
	 * With `SnapshotAccess.pinBase`: whether the chain may be pinned to that base now. It may while it
	 * is its repository's current base for its OS and image, and no collection of the repository's
	 * bases is under way.
	 */
	basePinnable?: boolean;
	/**
	 * The memory key version issued to `machine` for this document, if one was, with the place in the snapshot
	 * storage and the key ID issued with it, and the image first recorded under it (its memory file's digest), if
	 * one was: a version is one image's, so its key opens no other.
	 */
	memoryKey?: { version: number; snapshotId: string; keyId: string; image?: string };
};

/**
 * Snapshot chain, saved state, and pool runner snapshot eligibility read lock-free for attach
 * preflight and reconnect checks that do not mutate snapshot records.
 */
export type SnapshotAttachState = {
	chain: string;
	state: SnapshotState | undefined;
	machine:
		| Pick<StoredMachine, "id" | "owner" | "revokedAt" | "spentAt" | "lease" | "snapshotMode">
		| undefined;
};

/**
 * A memory key version as issued to a runner: its key as kept, and `snapshotId`, the image's place in the
 * document's snapshot storage (`memory/<snapshotId>/`), issued with it.
 */
export type IssuedMemoryKey = { key: StoredSnapshotKey; snapshotId: string };

/** A memory key version issued for a document, as `memoryImages` reads it. */
export type MemoryImage = {
	snapshotId: string;
	keyVersion: number;
	/** The memory file digest of the image recorded under the version, or null while none is. */
	image: string | null;
	/** Its key is gone: deleted when its image was resumed, or erased as no wake could use it. */
	erased: boolean;
	/** A wake consumed the recorded image. */
	consumed: boolean;
};

export type SnapshotChange<T> = {
	result: T;
	state?: SnapshotState;
	planner?: PlannerRecord;
	mode?: "image" | "legacy";
	/**
	 * Consume, in this change's own write under its writer's fence, the memory image whose memory file
	 * has `digest`, for a wake on `machineId`. The edit then resolves with `consumed(true)` only where
	 * this change made the consumption, and `consumed(false)` where the image was consumed before, in
	 * place of `result`. An image is consumed once, ever, whichever generation names it.
	 */
	consume?: {
		digest: string;
		machineId: string;
		/**
		 * The version of the document's memory key the image was written with. Where this change makes the
		 * consumption, that version's key is deleted in the same write (crypto-erasure) and handed to
		 * `consumed` as it was kept, to be opened once; none where no key of that version is kept.
		 */
		keyVersion: number;
		/** The runner that saved the image: its key is handed over only if that version was issued to it. */
		signer: string;
		/** `issued`: that version's key as it was kept, and the place in the snapshot storage issued with it. */
		consumed: (made: boolean, issued?: IssuedMemoryKey) => T;
	};
};

/** A change to a document's snapshot records that consumes no memory image. */
export type SnapshotRecordChange<T> = Omit<SnapshotChange<T>, "consume">;

/**
 * A pool machine's lease to build one repository's base, for one OS and one pool image: the base's
 * id, chosen as it is leased, and the helper key that must sign it. It ends at `expiresAt`.
 */
export type BuilderLeaseRecord = {
	id: string;
	machineId: string;
	baseId: string;
	repositoryId: string;
	/** The repository's owner and name as Chopin last knew them, for its builder to clone it by. */
	repositoryOwner: string;
	repositoryName: string;
	/** The commit it builds: the default branch's head as the App read it when it was leased. */
	commit: string;
	os: PoolOs;
	image: string;
	/** The key ID of the machine's registered helper key. */
	keyId: string;
	leasedAt: Date;
	expiresAt: Date;
	/** The revision of the wanted base a push asked for that its build is for (`WantedBase`). */
	wantedRevision?: number;
};
/**
 * A repository's base, as a builder's helper signed it: a plain clone (`clone-only`, where the
 * repository's setup failed) or a clone with its setup done (`blueprint`).
 */
export type SnapshotBase = {
	id: string;
	builderLease: string;
	repositoryId: string;
	os: PoolOs;
	image: string;
	kind: "blueprint" | "clone-only";
	/** The helper's digest of the base image, as it signed it. */
	digest: string;
	/**
	 * The pool image digest of the guest base its builder's disk came from, as the helper signed it:
	 * always for a Windows base, none for a Linux base made in place. Every wake record of a disk made
	 * from this base carries it, so the helper sets the guest up only on that guest base.
	 */
	guestBase?: string;
	/**
	 * The id the snapshot engine gave the base from its content (`base-<32 hex>`), by which a wake
	 * finds it under the base's prefix. Two builds of the same content share it.
	 */
	contentId: string;
	/** The SHA-256 of the base's image, and of its compact form, as the engine published them. */
	rawSha256: string;
	compactSha256: string;
	machineId: string;
	keyId: string;
	recordedAt: Date;
};
/** What recording a base came to: recorded now, recorded before for its lease, or refused. */
export type BaseRecorded = "recorded" | "already" | "refused";
/**
 * A builder lease and how its build came out: the base recorded for it, if any, and whether it is
 * still open, so its builder may still write under its base's prefix (unexpired, and its machine
 * still its builder, unspent and unrevoked).
 */
export type BaseBuild = { lease: BuilderLeaseRecord; base?: SnapshotBase; open: boolean };
/**
 * A push to a repository's default branch that changed what its bases are made from, as the GitHub
 * App's webhook delivered it: by the commits it moved the branch from and to (`push`,
 * `before..after`, from the signed body).
 */
export type BasePush = {
	repositoryId: string;
	push: string;
	repositoryOwner: string;
	repositoryName: string;
	receivedAt: Date;
};
/**
 * A base a taken push asks the writer to build again: its key, the repository's name, the revision
 * of the latest take that wanted it (`revision`, unique and increasing), when (`wantedAt`), and how
 * long ago, by the store's clock, its last build started, if one did (`sinceStartMs`).
 */
export type WantedBase = {
	repositoryId: string;
	os: PoolOs;
	image: string;
	repositoryOwner: string;
	repositoryName: string;
	revision: number;
	wantedAt: Date;
	sinceStartMs?: number;
};
/** A Planner's last ask for a repository's base on one OS and pool image, and the repository's name then. */
export type BaseAsk = {
	repositoryId: string;
	os: PoolOs;
	image: string;
	repositoryOwner: string;
	repositoryName: string;
	askedAt: Date;
};

/** An earlier runner of a runner key, as a waking runner's fence reads it (`MachineStore.earlierRunners`). */
export type EarlierRunner = {
	id: string;
	/** Whether it is spent, so every credential Chopin's issuers handed it has ended. */
	spent: boolean;
	/**
	 * The writer lease's fencing token it was leased under; none when a release that doesn't record
	 * it leased it.
	 */
	leaseFencing?: number;
	/** Whether the writer that leased it recorded every GitHub App token it handed it ended. */
	tokensEnded: boolean;
};
/**
 * What a collection of the snapshot store deletes in: one document's prefix
 * (`REPOSITORY/DOCUMENT/`), or a repository's bases (`REPOSITORY/_bases/`).
 */
export type CollectionScope =
	| { kind: "document"; repositoryId: string; document: string }
	| { kind: "bases"; repositoryId: string };
/** A blob a collection deletes: its name in the container, and its ETag as it was listed. */
export type CollectionItem = { name: string; etag: string };
/** A recorded generation whose manifest names objects a collection keeps. */
export type KeptGeneration = {
	chain: string;
	generation: number;
	snapshotId: string;
	manifestSha256: string;
};
/**
 * A document collection begun: its `epoch`, and what it keeps. `chain` is the document's current
 * chain (none for a deleted document), whose head file stays; `generations` are its current chain's
 * recorded generations.
 */
export type DocumentCollection = {
	epoch: number;
	chain?: string;
	generations: KeptGeneration[];
	/** The memory key version the current chain's head image was saved under, where it has one. */
	memoryKeyVersion?: number;
};
/** A bases collection begun: its `epoch`, and the ids of the bases it keeps. */
export type BasesCollection = { epoch: number; bases: string[] };
/** A collection a server process began and didn't finish: its plan, once it was written. */
export type UnfinishedCollection = {
	epoch: number;
	scope: CollectionScope;
	plan?: CollectionItem[];
};
/** What a document's snapshot data key encrypts: its disk generations, or its memory images. */
export type SnapshotKeyPurpose = "disk" | "memory";
/**
 * A document's snapshot data key for one purpose, as storage keeps it: only wrapped, under the
 * wrapping key `wrapperId` names, for its document, purpose and version.
 */
export type StoredSnapshotKey = {
	document: string;
	purpose: SnapshotKeyPurpose;
	version: number;
	wrapperId: string;
	wrapped: Uint8Array;
};
/**
 * A repository's snapshot base key, as storage keeps it: only wrapped, under the wrapping key
 * `wrapperId` names, for the deployment, the repository and its version.
 */
export type StoredSnapshotBaseKey = {
	repositoryId: string;
	version: number;
	wrapperId: string;
	wrapped: Uint8Array;
};
/**
 * The deployment's ID, or none yet, and then whether any repository's base key, which is bound to it,
 * is kept all the same. Documents' keys aren't bound to it.
 */
export type SnapshotDeployment = { id: string } | { id?: undefined; baseKeys: boolean };
/**
 * A copy of a fork's saved point, made by a single-use copier machine where saved files are sealed:
 * open until it ends, `recorded` as the fork's first generation, `failed` or `expired`.
 */
export type ForkCopy = {
	id: string;
	destination: string;
	machineId: string;
	leasedAt: Date;
	expiresAt: Date;
	outcome?: "recorded" | "failed" | "expired";
};
/** What starting a document's Planner from another document's saved point came to. */
export type ForkStarted = "forked" | "unknown" | "started" | "busy";
/** What a document's prefix held when its last collection listed it, after that collection's deletes. */
export type SnapshotUsage = {
	document: string;
	repositoryId: string;
	bytes: number;
	objects: number;
	/** When storage's clock says it was measured, as read back; for operators, never judged. */
	measuredAt?: Date;
};
export const POOL_IMAGE_CHALLENGE_CAP = 2_000;
export const POOL_IMAGE_MACHINE_CHALLENGE_CAP = 4;
export const POOL_IMAGE_NONCE_QUARANTINE_MS = (6 * 60 + 5) * 60_000;
export type PoolImageReservation = "reserved" | "collision" | { retryAfter: number };

export type PoolImageChallenge = {
	nonce: string;
	purpose: "pair" | "register-key";
	payload: string;
	issuedAt: Date;
	expiresAt: Date;
};

export type PoolKeyChallenge = PoolImageChallenge & { purpose: "register-key"; machineId: string };

export type PoolImageChallengeUse =
	& Pick<PoolImageChallenge, "nonce" | "purpose" | "payload" | "expiresAt">
	& {
		documentExpiresAt: Date;
	};

export type CreateMachine = Omit<
	StoredMachine,
	| "helperPublicKey"
	| "snapshotSignerRevokedAt"
	| "snapshotMode"
	| "reauthorizeAt"
	| "revokedAt"
	| "vmProblem"
	| "resourceLimits"
	| "resourceReport"
	| "drainingAt"
	| "tokenIssuedAt"
	| "pendingToken"
	| "lease"
	| "spentAt"
	| "plannerSaved"
	| "plannerTurn"
	| "plannerTurnId"
	| "plannerJobs"
	| "plannerUnsaved"
>;
/** The size every new pool VM of an OS is made at: its cores, at 4 GB per core. */
export type PoolSize = { cores: number; updatedAt?: Date; updatedBy?: string };
/** The OSes the pool runs, each with a size of its own. */
export type PoolOs = "linux" | "windows";
/**
 * A one-time key an operator minted to pair one pool machine under `label`, kept only as its
 * SHA-256 digest: spent by the pairing it lets through, and dead once expired or replaced.
 */
export type PoolPairingKey = {
	id: string;
	digest: Uint8Array;
	label: string;
	createdBy: string;
	createdAt: Date;
	expiresAt: Date;
	usedAt?: Date;
	/** The pool machine it paired. */
	machineId?: string;
};
/** A token that reads the pool's status and nothing else, kept only as its SHA-256 digest. */
export type PoolStatusToken = {
	id: string;
	digest: Uint8Array;
	name: string;
	createdBy: string;
	createdAt: Date;
	revokedAt?: Date;
};
/**
 * A token the pool's scaler holds: it reads the pool's demand and drains, undrains and retires pool
 * machines, and nothing else; kept only as its SHA-256 digest.
 */
export type PoolScalerToken = PoolStatusToken;
/** An operator's caps for one person on machines that aren't theirs, in place of the server's. */
export type PoolCaps = { userId: string; planners: number; runs: number };

/** What a connector said a machine lacks to run agents in microVMs, in its own words. */
export type MachineVmProblem = { reason: string; fix?: string };

export type ChannelDescription = {
	value: string;
	revision: number;
	planRevision: number;
	sourceHash: string;
	generatorVersion: 1;
	jobId: string;
	updatedAt: Date;
};

export type ChannelRecord = {
	id: string;
	repositoryId: string;
	repositoryOwner: string;
	repositoryName: string;
	parentChannelId?: string;
	/**
	 * The top-level document whose Planner created this one, in the same repository; absent for one
	 * a person created, and once that document is deleted.
	 */
	createdFrom?: string;
	title: string;
	slug: string;
	createdBy: string;
	revision: number;
	createdAt: Date;
	updatedAt: Date;
	archivedAt?: Date;
	description?: ChannelDescription;
	/** Every block uses the sheet's full width, Notion's Full width. Absent: the readable column. */
	fullWidth?: true;
	/**
	 * Capability labels a machine must have to take a teammate's or pool launch of this document,
	 * such as `os:windows` or `tool:cuda`. Absent: none.
	 */
	needs?: string[];
	/**
	 * Its OS is fixed: its Planner has started (its first Chat message or turn), or an agent made it.
	 * The `os:` labels of `needs` never change from then on (`ChannelStore.setNeeds`). Absent: its OS
	 * may still be chosen.
	 */
	osFixed?: true;
	unansweredDecisions: number;
};

export type ChannelDecisionCount = Pick<ChannelRecord, "revision" | "unansweredDecisions"> & {
	channelId: string;
};

export type InitialChannel = Omit<
	ChannelSnapshot,
	"channelId" | "revision" | "throughSequence" | "createdAt"
>;

export type CreateChannel =
	& Omit<
		ChannelRecord,
		| "slug"
		| "revision"
		| "createdAt"
		| "updatedAt"
		| "archivedAt"
		| "description"
		| "fullWidth"
		| "unansweredDecisions"
	>
	& {
		now: Date;
		/** A complete revision-zero checkpoint published in the channel's creation transaction. */
		initial?: InitialChannel;
		/** A Planner model choice stored in the creation transaction, fenced by the writer lease. */
		modelChoice?: { lease: Lease; choice: Omit<PlannerModelChoice, "channelId"> };
	};

export type RenameChannel = {
	id: string;
	title: string;
	now: Date;
};

/** Turns a document's Full width on or off; a change advances `updatedAt`, as a rename does. */
export type ChannelWidthInput = {
	id: string;
	fullWidth: boolean;
	now: Date;
};

export type ChannelNeedsInput = { id: string; needs: string[] };

/**
 * A document's needs set (`changed`), or left as they were, where they are already those or would
 * change the `os:` labels of a document whose OS is fixed (`refused`).
 */
export type ChannelNeedsResult = RenameResult & { refused?: "os-fixed" };

/**
 * Fixes a document's OS: its needs keep the `os:` labels they have, or take `fallback` (the pool's
 * default ones) where they name none, so the OS it runs on now is the one it keeps.
 */
export type FixChannelOsInput = { id: string; fallback: string[] };

/** The `os:` labels of a document's needs, in order. */
export function osLabels(needs: readonly string[] = []): string[] {
	return needs.filter(value => value.startsWith("os:"));
}

/**
 * Whether `needs` would change the `os:` labels of `channel`, which a document whose OS is fixed
 * never lets them do: the same labels in another order change nothing.
 */
export function changesOs(channel: Pick<ChannelRecord, "needs">, needs: readonly string[]) {
	let key = (labels: readonly string[] | undefined) => osLabels(labels).toSorted().join(",");
	return key(channel.needs) !== key(needs);
}

/**
 * A document's needs once its OS is fixed: as they are, with `fallback`'s `os:` labels where they
 * name none.
 */
export function fixedOsNeeds(needs: readonly string[] = [], fallback: readonly string[]) {
	return osLabels(needs).length ? [...needs] : [...needs, ...osLabels(fallback)];
}

export type RenameResult = {
	channel: ChannelRecord;
	changed: boolean;
};

export type ChannelArchiveInput = {
	id: string;
	now: Date;
};

/**
 * An archive, which ends the AI authority of the document's launches: only the writer lease's holder
 * counts that cutoff, so it is written under `lease`, checked in the same transaction.
 */
export type ChannelArchive = ChannelArchiveInput & { lease: Lease };

export type ChannelArchiveResult = {
	channel: ChannelRecord;
	changed: boolean;
	/**
	 * Authoritative collaboration epoch stored for the channel (rotated atomically when `changed` is
	 * true, or read under the row lock on an idempotent no-op retry when collaboration state exists).
	 */
	epoch?: string;
};

/**
 * A permanent deletion, active or archived, which ends the AI authority of the document's launches
 * as an archive does, so it is written under `lease` too.
 */
export type ChannelDelete = {
	id: string;
	lease: Lease;
};

export type PublishChannelDescription = {
	channelId: string;
	description: string;
	planRevision: number;
	sourceHash: string;
	generatorVersion: 1;
	jobId: string;
	now: Date;
	lease: Lease;
};

export type PublishChannelDescriptionResult = {
	channel: ChannelRecord;
	changed: boolean;
};

export type ChannelCursor = {
	updatedAt: Date;
	id: string;
};

export type ChannelPage = {
	channels: ChannelRecord[];
	next?: ChannelCursor;
};

export type ChannelScanCursor = {
	createdAt: Date;
	id: string;
};

export type ChannelScanPage = {
	channels: ChannelRecord[];
	next?: ChannelScanCursor;
};

export type ChannelSnapshot = {
	channelId: string;
	generation: string;
	revision: number;
	throughSequence: number;
	epoch: string;
	source: string;
	sourceHash: string;
	document: Uint8Array;
	/**
	 * The sidecar as checkpointed. Where the transcript's rows held it at that revision, PostgreSQL
	 * keeps it without its transcript, and a load gives it so: it is read only for a document whose
	 * own sidecar was never saved, which it keeps whole.
	 */
	sidecar: JsonValue;
	createdAt: Date;
};

export type ChannelUpdate = {
	channelId: string;
	sequence: number;
	revision: number;
	epoch: string;
	update: Uint8Array;
};

export type StoredEvent = {
	id: string;
	channelId: string;
	sequence: number;
	ordinal: number;
	kind: string;
	payload: JsonValue;
	createdAt: Date;
};

export type EventInput = Omit<StoredEvent, "channelId" | "sequence" | "ordinal">;

export type AgentStatus = "ready" | "unavailable";

export type AgentState = {
	channelId: string;
	ownerSessionId: string | undefined;
	generation: number;
	summary: string;
	transcriptCursor: number;
	status: AgentStatus;
	updatedAt: Date;
};

export type ChannelAgent = {
	channel: ChannelRecord;
	agent: AgentState | undefined;
};

export type StoredChannel = {
	channel: ChannelRecord;
	latestSequence: number;
	snapshot: ChannelSnapshot | undefined;
	updates: ChannelUpdate[];
	events: StoredEvent[];
	/** The sidecar; without its `transcript` where `transcriptRows` says the rows hold it. */
	sidecar: JsonValue;
	agent: AgentState | undefined;
	/**
	 * A lean load found the transcript's own rows current: `sidecar` is the sidecar less its
	 * transcript, which `collaboration.transcript` reads at the channel's revision.
	 */
	transcriptRows?: true;
	/**
	 * The threads' rows and the sidecar's `revision` and `documentSeq` storage keeps beside it are
	 * true at the channel's revision: a commit may write only the threads it changed
	 * (`CommitChannel.anchors`).
	 */
	threadsCurrent?: true;
};

/** One Chat transcript entry row as stored in `chat_entries`, with its content digest. */
export type TranscriptEntryRow = {
	id: string;
	ord: number;
	digest: string;
	entry: JsonValue;
};

/** Order and content digest of one Chat transcript row, without its JSON payload. */
export type TranscriptEntryMeta = {
	ord: number;
	digest: string;
};

/**
 * Storage coordinates of a standby pre-read (`CollaborationStore.catchUp`). Catch-up decides solely
 * by these sequence, revision, and epoch values, never by wall-clock timestamps.
 */
export type PreReadCursor = {
	revision: number;
	sequence: number;
	epoch: string;
	throughSequence: number;
	transcriptDigests?: ReadonlyMap<string, TranscriptEntryMeta>;
};

/**
 * Incremental diff of row-backed Chat transcript entries against a pre-read digest map: every entry
 * ID in current order, plus the full rows whose content changed or were added.
 */
export type TranscriptDelta = {
	orderedIds: string[];
	changed: TranscriptEntryRow[];
};

/**
 * How many recent `channel_updates` rows behind a checkpoint's `throughSequence` storage retains so
 * standby pre-reads can catch up via `delta` even after intermediate checkpoints advance past the
 * pre-read cursor (2 × `CHECKPOINT_MAX_UPDATES`; cold loads still replay only `sequence > through`).
 */
export const CHECKPOINT_RETAIN_UPDATES = 200;

/** Result of catching up a standby pre-read against storage in one consistent read. */
export type CatchUpResult =
	| { kind: "missing" }
	| {
		kind: "unchanged";
		channel: ChannelRecord;
		latestSequence: number;
		throughSequence: number;
		agent: AgentState | undefined;
		hasChatQueue: boolean;
	}
	| {
		kind: "delta";
		channel: ChannelRecord;
		latestSequence: number;
		throughSequence: number;
		updates: ChannelUpdate[];
		sidecar: JsonValue;
		transcriptRows?: true;
		threadsCurrent?: true;
		transcriptDelta?: TranscriptDelta;
		agent: AgentState | undefined;
		hasChatQueue: boolean;
	}
	| {
		kind: "checkpoint";
		channel: ChannelRecord;
		latestSequence: number;
		snapshot: ChannelSnapshot;
		updates: ChannelUpdate[];
		sidecar: JsonValue;
		transcriptRows?: true;
		threadsCurrent?: true;
		transcriptDelta?: TranscriptDelta;
		agent: AgentState | undefined;
		hasChatQueue: boolean;
	}
	| {
		kind: "full";
		loaded: StoredChannel;
		hasChatQueue: boolean;
	};

export type CommitChannel = {
	/** Finalize the new rewrite receipt using this transaction's canonical slug. */
	finalizeTitleReceipt?: boolean;
	/** Authored title committed with the document delta; absent for sidecar-only callers. */
	title?: string;
	channelId: string;
	lease: Lease;
	expectedRevision: number;
	operationId: string;
	epoch: string;
	update?: Uint8Array;
	sidecar?: JsonValue;
	/**
	 * Instead of `sidecar`, for a commit that changes the sidecar only in some threads' passages and
	 * results and in its `revision` and `documentSeq`, as typing does: storage keeps the rest of the
	 * sidecar it holds, and writes these threads, by `id`, and these two. Only while the threads'
	 * rows are true (`StoredChannel.threadsCurrent`, or any commit since); storage refuses it
	 * otherwise.
	 */
	anchors?: { threads: JsonValue[]; revision: number; documentSeq: number };
	/**
	 * The sidecar's `transcript` is the one storage holds: storage keeps its own and writes the rest of
	 * the sidecar. A document edit's commit says so, since only Chat's own saves change Chat.
	 */
	transcriptKept?: true;
	/** The sidecar's open-card summary, when its caller computed it; storage computes it if not. */
	openCards?: OpenCard[];
	events: EventInput[];
	now: Date;
	/** Browser Research reference changes that must remain authorized at commit time. */
	researchProjections?: ResearchProjectionChange[];
	/** Lifecycle and shutdown maintenance may persist after document archival. */
	allowArchived?: boolean;
	/**
	 * The person whose standing what it records rests on, read in its own transaction: refused with
	 * `StandingEnded`, writing nothing, while `userId`'s sign-out everywhere is pending, once their
	 * sign-out generation grew past `generation`, or, with none, once they were signed out
	 * everywhere at or after `since`. Read under a share lock, so a sign-out everywhere commits
	 * wholly before the commit, which then refuses, or after it.
	 */
	standing?: CommitStanding;
};

/**
 * Whose standing a commit rests on, as of when they asked for what it records, and their sign-out
 * generation read then (`signedOutSince`).
 */
export type CommitStanding = { userId: string; since: Date; generation?: number };

/** A commit refused because the person its record rests on was signed out everywhere since. */
export class StandingEnded extends StorageError {
	constructor(userId: string) {
		super("conflict", `${userId} was signed out everywhere since this was asked for`);
		this.name = "StandingEnded";
	}
}

export type ResearchProjectionChange = { id: string; action: "add" | "remove" };

/** A rejected browser projection is an invalid batch, not a storage outage. */
export class ResearchProjectionConflict extends StorageError {
	constructor(id: string) {
		super("conflict", `research projection ${id} is no longer authorized`);
		this.name = "ResearchProjectionConflict";
	}
}

export type CommitResult = {
	sidecar?: JsonValue;
	/** Present when the operation synchronizes an authored title. */
	channel?: ChannelRecord;
	revision: number;
	sequence: number;
	repeated: boolean;
	/**
	 * The threads storage keeps beside the sidecar are true at this revision: the next commit may
	 * write only the threads it changed (`CommitChannel.anchors`).
	 */
	threadsCurrent?: true;
};

export type SaveCheckpoint = Omit<ChannelSnapshot, "channelId"> & {
	channelId: string;
	lease: Lease;
	expectedRevision: number;
};

/** Atomically rotate a channel to a complete new Yjs epoch. */
export type ReplaceChannel = {
	title?: string;
	channelId: string;
	lease: Lease;
	expectedRevision: number;
	operationId: string;
	generation: string;
	epoch: string;
	source: string;
	sourceHash: string;
	document: Uint8Array;
	sidecar: JsonValue;
	/** The sidecar's open-card summary, when its caller computed it; storage computes it if not. */
	openCards?: OpenCard[];
	now: Date;
};

export type UpdateAgentContext = {
	channelId: string;
	ownerSessionId: string;
	generation: number;
	summary: string;
	transcriptCursor: number;
	status: AgentStatus;
	now: Date;
};

export type BackgroundJobOrigin = "scheduler" | "planner" | "user";

export const BACKGROUND_JOB_PROGRESS_LIMIT = 32;
export const BACKGROUND_JOB_PROGRESS_LABEL_LIMIT = 160;

export type BackgroundJobProgressState = "started" | "completed" | "interrupted";

export type BackgroundJobProgress = {
	revision: number;
	attempt: number;
	stage: string;
	label: string;
	state: BackgroundJobProgressState;
	reason?: string;
	createdAt: Date;
};

export type BackgroundJobState =
	| "pending"
	| "paused"
	| "running"
	| "completed"
	| "failed"
	| "cancelled"
	| "superseded";

const BACKGROUND_JOB_STATES = new Set<BackgroundJobState>([
	"pending",
	"paused",
	"running",
	"completed",
	"failed",
	"cancelled",
	"superseded",
]);

export function isBackgroundJobState(value: unknown): value is BackgroundJobState {
	return typeof value === "string" && BACKGROUND_JOB_STATES.has(value as BackgroundJobState);
}

export type ResearchAttemptDisposition = "active" | "retryable" | "settled";

/** One canonical retry policy, rechecked by storage while its job rows are locked. */
export function researchAttemptDisposition(
	states: readonly BackgroundJobState[],
): ResearchAttemptDisposition {
	if (states.some(state => state === "pending" || state === "paused" || state === "running")) {
		return "active";
	}
	if (
		states.length === 0
		|| states.some(state => state === "failed" || state === "cancelled" || state === "superseded")
	) return "retryable";
	return "settled";
}

export type BackgroundJob = {
	id: string;
	channelId: string;
	type: string;
	version: number;
	origin: BackgroundJobOrigin;
	targetKey: string;
	targetGeneration: number;
	idempotencyKey: string;
	fingerprint: string;
	input: JsonValue;
	state: BackgroundJobState;
	revision: number;
	attempts: number;
	failures: number;
	claimGeneration: number;
	claimOwner: string | undefined;
	claimBinding: JsonValue | undefined;
	claimExpiresAt: Date | undefined;
	availableAt: Date;
	reason: string | undefined;
	progress: BackgroundJobProgress[];
	createdAt: Date;
	updatedAt: Date;
};

export type BackgroundJobTarget = {
	channelId: string;
	targetKey: string;
	generation: number;
};

export type BackgroundJobArtifact = {
	jobId: string;
	revision: number;
	value: JsonValue;
	createdAt: Date;
};

export type BackgroundJobSummary =
	& Omit<
		BackgroundJob,
		"claimBinding" | "fingerprint" | "idempotencyKey" | "input"
	>
	& { subject?: string };

export type BackgroundJobCursor = {
	createdAt: Date;
	id: string;
};

export type BackgroundJobPage = {
	revision: number;
	jobs: BackgroundJobSummary[];
	next?: BackgroundJobCursor;
};

export type BackgroundJobDetail = {
	revision: number;
	target: BackgroundJobTarget;
	job: BackgroundJob;
	artifact: BackgroundJobArtifact | undefined;
};

export type EnqueueBackgroundJob = {
	id: string;
	channelId: string;
	type: string;
	version: number;
	origin: BackgroundJobOrigin;
	targetKey: string;
	idempotencyKey: string;
	fingerprint: string;
	input: JsonValue;
	availableAt: Date;
	now: Date;
	lease: Lease;
	/**
	 * Where set, the job is enqueued only while its target's latest generation is still this one, in
	 * the same write, so a retry never supersedes a newer request's job: otherwise nothing is written
	 * and enqueue rejects with `TargetMovedOn`. A repeat of the same key answers as ever.
	 */
	whileGeneration?: number;
};

export type ClaimBackgroundJobs = {
	channelId?: string;
	claimOwner: string;
	count: number;
	ttlMs: number;
	now: Date;
	lease: Lease;
};

export type ClaimedBackgroundJob = {
	channelId: string;
	jobId: string;
	claimOwner: string;
	claimGeneration: number;
	now: Date;
	lease: Lease;
};

export type RenewBackgroundJob = ClaimedBackgroundJob & {
	expectedRevision: number;
	ttlMs: number;
	claimBinding: JsonValue | undefined;
};

export type AppendBackgroundJobProgress = ClaimedBackgroundJob & {
	stage: string;
	label: string;
	state: BackgroundJobProgressState;
	reason?: string;
};

export type SettleBackgroundJob = ClaimedBackgroundJob & {
	artifact: JsonValue;
};

export type RequeueBackgroundJob = ClaimedBackgroundJob & {
	availableAt: Date;
	reason: string;
	countFailure: boolean;
};

export type FailBackgroundJob = ClaimedBackgroundJob & {
	reason: string;
};

export type ControlBackgroundJob = {
	channelId: string;
	jobId: string;
	expectedRevision: number;
	now: Date;
	lease: Lease;
};

export type CancelBackgroundJob = Omit<ControlBackgroundJob, "expectedRevision"> & {
	allowArchived?: boolean;
};

export type PauseBackgroundJob = ControlBackgroundJob & { reason: string };
export type ResumeBackgroundJob = ControlBackgroundJob & { availableAt: Date };
export type SupersedeBackgroundJob = ControlBackgroundJob & { reason?: string };

export type ResearchWorkspaceOrigin = "inline" | "sidebar" | "planner";

export type ResearchWorkspace = {
	id: string;
	channelId: string;
	publishedChannelId: string | undefined;
	title: string;
	proposedQuestion: string;
	confirmedQuery: string | undefined;
	origin: ResearchWorkspaceOrigin;
	originMessageId: string | undefined;
	/** Present only for Planner requests that must be placed in the parent document. */
	inlineReference?: "pending" | "placed";
	createdBy: string;
	confirmedBy: string | undefined;
	revision: number;
	idempotencyKey: string;
	fingerprint: string;
	createdAt: Date;
	updatedAt: Date;
};

export type ResearchWorkspaceSummary = ResearchWorkspace;

export type ResearchTerminalRecovery = {
	id: string;
	channelId: string;
	jobId: string;
};

export const RESEARCH_REPOSITORY_CHANNEL_LIMIT = 1_000;
export const RESEARCH_REPOSITORY_WORKSPACE_LIMIT = 500;
export const RESEARCH_REPOSITORY_CHANNEL_WORKSPACE_LIMIT = 100;

export type ResearchWorkspaceRepositoryChannel = Pick<
	ChannelRecord,
	"id" | "repositoryId" | "repositoryOwner" | "repositoryName" | "title" | "slug"
>;

export type ResearchWorkspaceRepositoryGroup = {
	channel: ResearchWorkspaceRepositoryChannel;
	workspaces: ResearchWorkspaceSummary[];
};

export type ResearchWorkspaceRepositoryList = {
	channels: ResearchWorkspaceRepositoryGroup[];
	truncated: boolean;
};

export type ResearchTurnKind = "initial" | "follow-up" | "search-more";

export type ResearchTurn = {
	id: string;
	workspaceId: string;
	ordinal: number;
	kind: ResearchTurnKind;
	requestId: string;
	fingerprint: string;
	question: string;
	requestedBy: string;
	evidenceJobId: string | undefined;
	answerJobId: string | undefined;
	createdAt: Date;
	updatedAt: Date;
};

export function researchProjectionAllowed(
	channelId: string,
	change: ResearchProjectionChange,
	workspace:
		| Pick<ResearchWorkspace, "id" | "channelId" | "origin" | "publishedChannelId">
		| undefined,
	initial:
		| Pick<
			ResearchTurn,
			"id" | "workspaceId" | "kind" | "evidenceJobId" | "answerJobId"
		>
		| undefined,
	job: Pick<BackgroundJob, "channelId" | "type" | "targetKey" | "state"> | undefined,
): boolean {
	if (!workspace || workspace.id !== change.id || workspace.channelId !== channelId) return false;
	if (!initial || initial.kind !== "initial" || initial.workspaceId !== change.id) return false;
	if (change.action === "add" && workspace.origin !== "inline") return false;
	let role = initial.answerJobId ? "answer" : "evidence";
	let jobId = initial.answerJobId ?? initial.evidenceJobId;
	if (
		jobId && (
			!job || job.channelId !== channelId || job.type !== `research-${role}`
			|| job.targetKey !== `research-${role}:workspace:${change.id}:turn:${initial.id}:${role}`
		)
	) return false;
	let terminal = job && ["failed", "cancelled", "superseded"].includes(job.state);
	return change.action === "add"
		? !!job && !workspace.publishedChannelId
			&& ["pending", "paused", "running", "completed"].includes(job.state)
		: !!workspace.publishedChannelId || !!terminal || !jobId;
}

export type ResearchMessageAuthorKind = "member" | "agent" | "system";

export type ResearchMessage = {
	id: string;
	workspaceId: string;
	sequence: number;
	turnId: string | undefined;
	authorKind: ResearchMessageAuthorKind;
	userId: string | undefined;
	userHandle: string | undefined;
	text: string;
	sourceJobId: string | undefined;
	createdAt: Date;
};

export type ResearchWorkspaceDetail = {
	workspace: ResearchWorkspace;
	turns: ResearchTurn[];
	messages: ResearchMessage[];
};

export type CreateResearchWorkspace = {
	id: string;
	channelId: string;
	title: string;
	proposedQuestion: string;
	origin: ResearchWorkspaceOrigin;
	originMessageId?: string;
	createdBy: string;
	idempotencyKey: string;
	fingerprint: string;
	now: Date;
	lease: Lease;
};

export type CreateResearchWorkspaceResult = {
	workspace: ResearchWorkspace;
	repeated: boolean;
};

export type StartResearchWorkspace = {
	id: string;
	channelId: string;
	title: string;
	question: string;
	origin: Extract<ResearchWorkspaceOrigin, "inline" | "planner">;
	originMessageId?: string;
	inlineReference?: "pending";
	createdBy: string;
	createdByHandle?: string;
	turnId: string;
	messageId: string;
	requestId: string;
	idempotencyKey: string;
	fingerprint: string;
	now: Date;
	lease: Lease;
};

export type StartResearchWorkspaceResult = {
	workspace: ResearchWorkspace;
	turn: ResearchTurn;
	message: ResearchMessage;
	repeated: boolean;
};

export type ConfirmResearchWorkspace = {
	channelId: string;
	workspaceId: string;
	turnId: string;
	messageId: string;
	requestId: string;
	fingerprint: string;
	confirmedQuery: string;
	confirmedBy: string;
	confirmedByHandle?: string;
	now: Date;
	lease: Lease;
};

export type ConfirmResearchWorkspaceResult = {
	workspace: ResearchWorkspace;
	turn: ResearchTurn;
	message: ResearchMessage;
	repeated: boolean;
};

export type AppendResearchTurn = {
	channelId: string;
	workspaceId: string;
	turnId: string;
	messageId: string;
	kind: Exclude<ResearchTurnKind, "initial">;
	requestId: string;
	fingerprint: string;
	question: string;
	requestedBy: string;
	requestedByHandle?: string;
	now: Date;
	lease: Lease;
};

export type AppendResearchTurnResult = ConfirmResearchWorkspaceResult;

export type ResearchJobRole = "evidence" | "answer";

export type LinkResearchTurnJob = {
	channelId: string;
	workspaceId: string;
	turnId: string;
	role: ResearchJobRole;
	jobId: string;
	now: Date;
	lease: Lease;
};

export type LinkResearchTurnJobResult = {
	workspace: ResearchWorkspace;
	turn: ResearchTurn;
	repeated: boolean;
};

export type ResetInitialResearchAttempt = {
	channelId: string;
	workspaceId: string;
	expectedEvidenceJobId: string | undefined;
	expectedAnswerJobId: string | undefined;
	now: Date;
	lease: Lease;
};

export type ResetInitialResearchAttemptResult = LinkResearchTurnJobResult;

export type AppendResearchAgentMessage = {
	channelId: string;
	workspaceId: string;
	id: string;
	turnId: string;
	userId?: string;
	userHandle?: string;
	text: string;
	sourceJobId: string;
	now: Date;
	lease: Lease;
};

export type AppendResearchAgentMessageResult = {
	workspace: ResearchWorkspace;
	message: ResearchMessage;
	repeated: boolean;
};

export type PublishInitialResearchReport = {
	channelId: string;
	workspaceId: string;
	answerJobId: string;
	title: string;
	initial: InitialChannel;
	now: Date;
	lease: Lease;
};

export type PublishInitialResearchReportResult = {
	workspace: ResearchWorkspace;
	channel: ChannelRecord;
	repeated: boolean;
};

export type Lease = {
	name: string;
	owner: string;
	fencing: number;
	expiresAt: Date;
};

/**
 * A lease as a plain read finds it, without taking it or queueing behind its holder. `free` is
 * judged on the storage's own clock: the lease was released or its time ran out. `leftMs` is how
 * long it has left on that clock, 0 once free, whatever the reader's clock says.
 */
export type LeasePeek = { lease: Lease; free: boolean; leftMs: number };

/**
 * A question a remote Planner's client still waits on, as a restart keeps it: the kind of request
 * and the decisions it asked, which is what its answer is built from in the process that takes over.
 */
export type PlannerAskedInput = {
	request: string;
	method: "questionnaire" | "confirm" | "select" | "input" | "editor";
	decisions: string[];
};

/** What one session of a remote Planner's client keeps across a link that dropped. */
export type PlannerHeldSession = {
	id: string;
	/** Request ids of the questions the client still waits on. */
	waiting: string[];
	/** What each of those whose decisions exist needs to be answered again after a restart. */
	asked?: PlannerAskedInput[];
	/** Answers the client has not acknowledged. */
	owed: JsonValue[];
	/**
	 * Always empty: an earlier release kept here the Stops of workflow runs pressed while the link
	 * was down, and reads the field when it rebuilds a hold.
	 */
	stops: JsonValue[];
	/**
	 * The AI launch the client holds for the session, so the next process ends it with the session
	 * or replaces it when the client resumes. An id, not a credential.
	 */
	aiLaunchId?: string;
	/**
	 * Whose AI accounts `aiLaunchId` is for: the person who caused the session's last turn, so the
	 * next process renews it for them alone. A hold an earlier release wrote names none, and its
	 * launch ends with the client's return.
	 */
	aiUserId?: string;
	/**
	 * A turn the client was running when the process restarted and was told to keep running
	 * (`turn-handover`): what the next process needs to adopt it once, or to end it honestly. Consumed
	 * by the process that rebuilds the hold, which rewrites the row without it before anything else.
	 */
	turn?: PlannerHeldTurn;
};

/** A write host call of a handed-over turn and what came of it, as its client is to be told. */
export type PlannerDecidedCall = {
	/** The client's id for the call. */
	toolCallId: string;
	/** The id Chat files the call's row under. */
	call: string;
	toolName: string;
	output: JsonValue;
	isError?: boolean;
};

/** A read host call of a handed-over turn whose result may not have reached its client. */
export type PlannerOwedRead = {
	toolCallId: string;
	call: string;
	toolName: string;
	input: string;
};

export type PlannerHeldTurn = {
	/** The link turn's id, as the client knows it. */
	id: string;
	/** The last frame of the turn the process applied. */
	after: number;
	/** How long the client was told to keep the turn for after the close. */
	withinMs: number;
	/** Every write the turn called, with its outcome, those an earlier process decided included. */
	decided: PlannerDecidedCall[];
	/** Reads to run again on adoption: their results may not have reached the client. */
	rerun: PlannerOwedRead[];
	/** Every host call id the turn used, so a frame sent again cannot run one twice. */
	hostIds: string[];
	/** The client's own tools the turn offered, and the calls of them it made. */
	own: string[];
	ownCalls: string[];
	/** Host tools whose input the client streamed and had not called yet: the input's id and tool. */
	inputs?: [string, string][];
	/** What Chat needs to go on with the turn (`chat/handover.ts`): ids and small values only. */
	chat?: JsonValue;
	/**
	 * Armed as it started (`turn-reattach`), and kept here while it runs rather than handed over: its
	 * client sends every frame again from the first, so the process that takes it back runs it again
	 * from the start, answering each write in `decided` from what it came to as its call comes again.
	 */
	armed?: true;
	/**
	 * Writes the armed turn began whose outcome was not kept, by the client's id: each may or may not
	 * have applied. The process that takes the turn back never runs one again; it answers it as not
	 * known to have applied.
	 */
	pending?: string[];
	/**
	 * Writes in `decided` a process before this one made whose calls the turn's client has not sent
	 * again since, by the client's id: a turn taken back to be run again from its first frame and
	 * handed on before its client sent all of it again. The process that takes the turn answers each
	 * from `decided` once its call comes again, never runs it again, and doesn't send its result
	 * before.
	 */
	unasked?: string[];
};

/**
 * A document's remote Planner as its link left it, for the process that takes over to rebuild.
 * Holds no secret: the owner's login is a session id. Nothing a person typed either, but for a
 * handed-over turn's write results (`PlannerHeldTurn.decided`), which may quote the document and
 * go as the next process takes the turn.
 */
export type PlannerLinkHold = {
	channelId: string;
	userId: string;
	login: string;
	/**
	 * The browser login session that owns the document's Planner; the hold goes with it. Absent
	 * for a paired machine's hold, whose delegated login lasts only as long as one process: the
	 * machine's next attach makes a new one, and the hold goes with the machine.
	 */
	ownerSessionId?: string;
	/** The stored Planner owner's generation the hold was made under. */
	generation: number;
	/** The paired machine whose delegated login owns the document, by id and label. */
	machineId?: string;
	machine?: string;
	/** Empty for a link that was live with nothing to resume. */
	sessions: PlannerHeldSession[];
	suspendedAt: Date;
	/** Set when a cut closed the link: until then a returning client is not shown as gone. */
	handoverUntil?: Date;
};

export type StoredPlannerLinkHold = PlannerLinkHold & {
	/** The writer lease the hold was last written under. */
	fencing: number;
};

/**
 * The model and thinking level somebody chose for a document's Planner, one row per document and
 * shared by everyone who opens it. A field left out means the Planner's own default. Nothing
 * checks the strings here: the server resolves them against the catalog the harness reports at
 * the turn that uses them, and a model that has gone stays stored until somebody chooses again.
 */
export type PlannerModelChoice = {
	channelId: string;
	model?: string;
	/** The catalog's name for the chosen model, when known. */
	modelName?: string;
	thinkingLevel?: string;
	/** Who chose it last. */
	userId: string;
	updatedAt: Date;
};

/**
 * The last models a document's remote Planner reported for one account: what the composer shows,
 * marked as the last known list, to that account alone while no Planner of the document has said
 * what it offers now. One row per document and account; a row goes with its document or account.
 */
export type PlannerCatalog = {
	channelId: string;
	/** The account the reporting Planner ran for. */
	userId: string;
	catalog: import("@chopin/protocol").Chat.ModelCatalog;
	reportedAt: Date;
};

export type EntryForkPoint = {
	atomicLeafId?: string | null;
	remote?: { session: string; turn?: string };
};

export type ChatThreadForkState = {
	/** Transcript entries of top-level Chat up to and including the root message at fork time. */
	bootstrapEntries: import("@chopin/protocol").Chat.Entry[];
	summary?: string;
	/** Serialized Atomic `FileEntry[]` for this thread's branched session. */
	atomicEntries?: JsonValue[];
	atomicLeafId?: string | null;
	/** Remote session and turn to branch from on the first turn, or continue from. */
	remoteFrom?: { session: string; turn?: string };
};

export type ChatThreadRecord = {
	channelId: string;
	rootId: string;
	root: import("@chopin/protocol").Chat.Entry;
	forkedAt: number;
	createdBy: string;
	entries: import("@chopin/protocol").Chat.Entry[];
	/**
	 * The last sequence the thread gave out (`Entry.seq`), which taking entries out moves past.
	 * Absent on a thread saved before it existed, whose entries' own sequences are all it gave.
	 */
	lastSeq?: number;
	compactions: import("@chopin/protocol").Chat.CompactionRecord[];
	usage?: import("@chopin/protocol").Chat.ContextUsage;
	forkState: ChatThreadForkState;
	/** Decision cards this thread's Planner asked: the only cards it may tell the Chat's Planner about. */
	askedQuestions?: string[];
	updatedAt: Date;
};

/** What a thread's Planner told the document's Chat Planner a person decided in the thread. */
export type ChatThreadNote = {
	id: string;
	/** The thread's root message id. */
	rootId: string;
	/** Who wrote the root message, and its opening words, when the note was sent. */
	root: { author: string; excerpt: string };
	decision: string;
	decidedBy: string[];
	/** The answered Decision card the note is about; one card is noted at most once. */
	question?: string;
	ts: number;
};

export type ChatSessionState = {
	channelId: string;
	compactions: import("@chopin/protocol").Chat.CompactionRecord[];
	usage?: import("@chopin/protocol").Chat.ContextUsage;
	atomicEntries?: JsonValue[];
	atomicLeafId?: string | null;
	entryForks: Record<string, EntryForkPoint>;
	/** Notes from threads that the Chat Planner has not read yet, oldest first. */
	threadNotes?: ChatThreadNote[];
	/** Every Decision card a thread's Planner has sent a note for, read or not. */
	notedQuestions?: string[];
	/** The notes the Chat Planner's latest turn for a message was given, for a Retry of it. */
	givenNotes?: { entryId: string; notes: ChatThreadNote[] };
	updatedAt: Date;
};

export type MachineDatabaseState = "pending" | "ready" | "failed" | "disabled" | "dropped";

export type StoredMachineDatabase = {
	machineId: string;
	role: string;
	revision: number;
	ciphertext: Uint8Array;
	candidate?: { revision: number; ciphertext: Uint8Array };
	state: MachineDatabaseState;
	failure?: string;
	connectorProblem?: string;
	updatedAt: Date;
	disabledAt?: Date;
	droppedAt?: Date;
};

/**
 * What one repository login is for: a Planner of a document, or a run. A run's `attempt` counts the
 * times it started under its ID, as an investigation starts again when it is retried; a build, which
 * never starts again, has none.
 */
export type RepositoryLoginSlot =
	| { kind: "planner"; documentId: string }
	| { kind: "run"; documentId: string; runId: string; attempt?: number };

/**
 * One launch's login to its repository's database, kept from before the role is made until after
 * it is dropped, so Chopin always finds a role it made, after a restart too. A slot has one login
 * for as long as it lasts: asking again gets the same role and password, which `ciphertext` seals.
 */
export type StoredRepositoryLogin = {
	role: string;
	database: string;
	repositoryId: string;
	machineId: string;
	slot: RepositoryLoginSlot;
	/** `planner:<machine>:<document>` or `run:<run>`: one login each. */
	key: string;
	ciphertext: Uint8Array;
	/** Counts changes from 1: a change is kept only over the revision it read. */
	revision: number;
	/** `withdrawn`: Chopin stopped running its Planner on its machine, and its role is gone. */
	state: "live" | "dropping" | "withdrawn";
	expiresAt: Date;
	createdAt: Date;
};

/** A paired machine's Planner credential, known by the digest of its token and never the token. */
/**
 * What a snapshot edit checks in its own transaction: the machine that signed the document's base,
 * the Planner credential the request came with, still live for this machine and document, and the
 * base a new chain would be pinned to (`SnapshotView.basePinnable`).
 */
export type SnapshotAccess = {
	baseSignerId?: string;
	credential?: PlannerCredential;
	pinBase?: Pick<SnapshotBase, "id" | "os" | "image">;
};

export type PlannerCredential = {
	/** SHA-256 of the credential. */
	digest: Uint8Array;
	machineId: string;
	channelId: string;
	expiresAt: Date;
	/**
	 * The person a teammate's Planner on the machine runs for, whose request placed it there; none for
	 * the machine's owner's own Planner.
	 */
	requester?: string;
	/**
	 * The hash of the machine token it was handed out under: once the machine's token is replaced it
	 * works no more. None on one handed out before machine tokens were replaced.
	 */
	machineTokenHash?: Uint8Array;
	/**
	 * When it was handed out, which a sign-out everywhere of its requester at or after refuses. None
	 * on one handed out before this was kept: it counts as handed out before any such sign-out.
	 */
	createdAt?: Date;
	/**
	 * Its requester's sign-out generation, read as it was handed out, before their sign-in was read
	 * for it (`signOutGeneration`): once theirs has grown it stands no more, whatever any clock says.
	 * None on one handed out before this was kept, which `createdAt` judges.
	 */
	signOutGeneration?: number;
};

/**
 * A provider a person connected for their launches' agents. `ciphertext` holds their key, encrypted
 * by the server, and `suffix` its last four characters, to tell keys apart; a GitHub sign-in has
 * neither, as Chopin reads the sign-in it already holds. `lastUsedAt` is when a launch last sent a
 * request with this credential, since it was connected, and `rejectedAt` when its provider answered
 * a request with it that the key itself is invalid, after which no launch is given it until it is
 * connected again.
 */
export type AiCredentialRecord = {
	userId: string;
	provider: import("@chopin/protocol/ai-credentials").AiProvider;
	kind: import("@chopin/protocol/ai-credentials").AiCredentialKind;
	/**
	 * The secret as it was connected, encrypted: a key, or a sign-in's tokens. Every connect makes it
	 * anew, so it names the connection.
	 */
	ciphertext?: Uint8Array;
	/** A sign-in's tokens as its latest refresh returned them, encrypted; absent until one has. */
	tokens?: Uint8Array;
	suffix?: string;
	updatedAt: Date;
	lastUsedAt?: Date;
	rejectedAt?: Date;
	/**
	 * The id a launch's grants name this connection by, written with it by a release that binds it
	 * (`accountMac`); absent for one written before.
	 */
	account?: string;
	/**
	 * An HMAC binding `account` to the row's person, provider, sealed values and `tokensBound`, under a
	 * key of the deployment's own: `account` is the connection's identity only where it verifies over
	 * the row as it is (`ai/credential-binding.ts`).
	 */
	accountMac?: Uint8Array;
	/** Whether its secret and refreshed tokens were written as one pair by a connection that bound it. */
	tokensBound?: boolean;
	/**
	 * What storage gives each write that changes the sealed secret or tokens, except a move: a renewal
	 * stores only on the lineage it read. Absent on a record not read from storage.
	 */
	lineage?: number;
};

/**
 * Copilot's last answer about one GitHub token people use GitHub Copilot with, kept so a restart
 * need not ask Copilot again while it lasts. `key` is a SHA-256 of the token and the Copilot account
 * it was asked for, in hex, never the token. `access` is whether Copilot took the token, with the
 * account's model list it answered with (`models`), or said the account can't use Copilot (`none`);
 * it is relied on until `expiresAt`, and is the answer that stands, after that, while Copilot can't
 * be asked.
 */
/**
 * The team a GITHUB_ALLOWED_TEAMS entry (`org/team-slug`, in lowercase) admits through: GitHub's ids
 * for the team its slug named the first time Chopin used the entry. A slug is free again once its
 * team is renamed or deleted, so a team made later with it never takes the entry over.
 */
/**
 * The document that owns a branch it pushed through Chopin's git proxy: the commit GitHub said the
 * branch holds after that document's last push (`sha`), and the epoch of the creation its ownership
 * began with. Every creation the proxy sees succeed starts a new epoch, so a record a push decided
 * against is never moved after anyone else created the branch again, even at the same commit.
 */
export type DocumentRefOwner = { documentId: string; sha: string; epoch: number };

/**
 * A ref the git proxy pushes a pack to before any branch moves (`refs/chopin/staging/…`), kept
 * from before the push until the proxy deletes the ref, so a sweep can delete one a crash left.
 */
export type GitStagingRef = {
	repositoryId: string;
	owner: string;
	name: string;
	ref: string;
	createdAt: Date;
};

export type AllowedTeamRecord = {
	entry: string;
	organizationId: number;
	teamId: number;
	boundAt: Date;
};

export type CopilotAnswerRecord = {
	key: string;
	access: "access" | "none";
	models?: { list: unknown; baseUrl: string };
	answeredAt: Date;
	expiresAt: Date;
};

/**
 * A placeholder one launch was handed for one provider, known by its digest and never the
 * placeholder itself. It stands for the credential of the person the launch runs for.
 */
export type AiPlaceholder = {
	/** SHA-256 of the placeholder. */
	digest: Uint8Array;
	launchId: string;
	/** SHA-256 of the credential the launch's runner presents beside the placeholder. */
	launchDigest: Uint8Array;
	userId: string;
	provider: import("@chopin/protocol/ai-credentials").AiProvider;
	/** The paired machine the launch runs on, whose revocation ends it. */
	machineId?: string;
	/**
	 * The hash of the machine token it was handed out under: once the machine's token is replaced it
	 * works no more. None on one handed out before machine tokens were replaced.
	 */
	machineTokenHash?: Uint8Array;
	/** The document the launch works on, whose archiving or deletion ends it. */
	channelId?: string;
	/**
	 * With `channelId`, the document's archive generation the launch was prepared in: how many times
	 * it had been archived. A placeholder is stored only while the document is open in that
	 * generation, so one prepared before an archive is never stored after it, a restore included.
	 */
	generation?: number;
	/**
	 * What the launch is for, whose end ends it: `run:<id>` for a run on a paired machine,
	 * `session:<id>` for a Planner session, or `link:<id>` for an attached link's catalog launch,
	 * which lists models and runs none. Absent on a launch prepared before owners were kept.
	 */
	owner?: string;
	/**
	 * Which of the person's connections of `provider` the launch's grant named (`accountId` in
	 * `ai/credentials.ts`, an HMAC and never a credential). A link's catalog launch is served only
	 * while the person's connection of the provider is still that one. Absent on a placeholder
	 * stored before it was kept.
	 */
	account?: string;
	expiresAt: Date;
	/**
	 * When it was handed out, which a sign-out everywhere of its person at or after refuses. None on
	 * one handed out before this was kept: it counts as handed out before any such sign-out.
	 */
	createdAt?: Date;
	/**
	 * Its person's sign-out generation, read as it began, before their sign-in was read for it
	 * (`signOutGeneration`): once theirs has grown it is refused, whatever any clock says. None on
	 * one handed out before this was kept, which `createdAt` judges.
	 */
	signOutGeneration?: number;
};

/**
 * The token counts a provider reported for one request: `input` is what was read without the
 * cache, `cacheRead` what was read from it and `cacheWrite` what was written to it. A count the
 * provider didn't report is absent.
 */
export type AiTokenCounts = {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
};

/**
 * Where a proxied request stands: `pending` from before it is sent until its answer ends, `ok` or
 * `error` once it was sent and has ended, `unsent` when the proxy refused it, or couldn't record or
 * check it, before the send, and `unknown` when the process that recorded it stopped before
 * recording how it ended.
 */
export type AiAttemptOutcome = "pending" | "ok" | "error" | "unsent" | "unknown";

/** What a proxied request is recorded with before it is sent. */
export type AiAttemptStart = {
	id: string;
	launchId: string;
	userId: string;
	provider: import("@chopin/protocol/ai-credentials").AiProvider;
	/** The model the request named, when it named one. */
	model?: string;
	startedAt: Date;
};

/** How a proxied request ended: the provider's status, if it answered, and a short error code. */
export type AiAttemptResult = {
	outcome: "ok" | "error" | "unsent";
	status?: number;
	error?: string;
	tokens: AiTokenCounts;
	completedAt: Date;
};

export type AiAttempt = AiAttemptStart & {
	outcome: AiAttemptOutcome;
	status?: number;
	error?: string;
	tokens: AiTokenCounts;
	completedAt?: Date;
};

/**
 * One person's requests to one provider's model since a time: those sent that ended (`ok` or
 * `error`), those of them that ended in an error, those still pending and those whose end is
 * unknown, which are not among the sent, and the tokens the providers reported.
 */
export type AiModelTotals = {
	provider: import("@chopin/protocol/ai-credentials").AiProvider;
	model?: string;
	requests: number;
	errors: number;
	pending: number;
	unknown: number;
	tokens: Required<AiTokenCounts>;
};

export type McpSession = {
	id: string;
	userId: string;
	clientName: string;
	clientVersion: string;
	createdAt: Date;
	lastSeenAt: Date;
};

export type PendingSystemInstruction = {
	channelId: string;
	id: string;
	key: string;
	queuedAt: Date;
	expiresAt: Date;
	/** It follows from work a person already asked for, so it waits for no later request. */
	eligible?: true;
	instruction: {
		userId: string;
		handle: string;
		text: string;
		focus?: { channelId: string; title: string };
	};
};

/** One caller's idempotency key for one document's `invoke_planner` calls. */
export type McpInvocationScope = {
	userId: string;
	channelId: string;
	key: string;
};

/** What an `invoke_planner` call answers once its instruction's turn starts. */
export type McpInvokePlannerResult = {
	document: { id: string; title: string; description?: string; url: string };
};

/** What a keyed MCP call answers once settled, given again to every retry. */
export type McpInvocationResult = McpInvokePlannerResult | { [key: string]: unknown };

export type McpInvocation = McpInvocationScope & {
	fingerprint: string;
	/** The Chat entry, or system notice, the instruction is posted as. */
	entryId: string;
	/** Fixed when the key is claimed, so a retry is given what the first call was. */
	result: McpInvocationResult;
	createdAt: Date;
	expiresAt: Date;
	/**
	 * Set once the instruction reached a turn, before the call answers. Until then the
	 * instruction may be posted or not, which only the document's Chat says.
	 */
	invokedAt?: Date;
	/**
	 * Set instead when the instruction was given to a running turn that did not confirm taking it:
	 * it may have been read, so it is never delivered again under the key.
	 */
	uncertainAt?: Date;
};

/**
 * An app someone approved, by its `client_id`: the name and redirect URIs it registered with
 * (RFC 7591), stored when a person first approves it.
 */
export type OAuthClientRecord = {
	id: string;
	/** The name it registered, as shown on the consent page. */
	name: string;
	/** Where an authorization may send its answer: HTTPS or loopback, matched exactly. */
	redirectUris: string[];
	createdAt: Date;
	/** When it was last approved, redeemed a code or refreshed a token. */
	usedAt: Date;
};

/**
 * One person's approval of one app acting for them at one resource with named scopes. It holds
 * no GitHub token. Its code is kept as a SHA-256 digest only, and stays after it is redeemed so a
 * second redemption is recognised. Refresh tokens are not stored: each is derived from the grant
 * and its `generation`.
 */
export type OAuthGrantRecord = {
	id: string;
	userId: string;
	clientId: string;
	resource: string;
	scopes: string[];
	/** The browser login that approved it: that login's sign-out ends it. */
	sessionId: string;
	createdAt: Date;
	codeHash: Uint8Array;
	/** The PKCE S256 challenge its code was issued against. */
	codeChallenge: string;
	redirectUri: string;
	codeExpiresAt: Date;
	/** 0 until its code is redeemed; then the generation of its newest refresh token. */
	generation: number;
	/** When its newest refresh token was issued. */
	rotatedAt?: Date;
	/** When its code was redeemed or a token refreshed. */
	usedAt: Date;
	/** When it ended: revoked, signed out of, refused at GitHub or past its lifetimes. */
	endedAt?: Date;
	/**
	 * When the person first saw it, in the new-app notice or on Connected apps; until then every
	 * browser session of theirs shows the notice. Nothing that decides what the app can do reads it.
	 */
	acknowledgedAt?: Date;
	/**
	 * The thumbprint of the key whose DPoP proof came with its code (RFC 9449): every refresh then
	 * needs a proof by that key. Set only when the code is redeemed, and never changed.
	 */
	dpopJkt?: string;
};

/** A grant ends this long after its code was redeemed or a token refreshed. */
export const OAUTH_GRANT_IDLE_MS = 30 * 24 * 60 * 60_000;
/** A grant ends this long after its approval, used or not. */
export const OAUTH_GRANT_MAX_MS = 90 * 24 * 60 * 60_000;
/** A registered client is forgotten this long after it was last used. */
export const OAUTH_CLIENT_IDLE_MS = 90 * 24 * 60 * 60_000;
/** A browser login's sign-out is remembered this long, refusing an approval begun in it. */
export const OAUTH_SIGN_OUT_KEPT_MS = 24 * 60 * 60_000;

/**
 * A device authorization (RFC 8628): what a client without a browser asked for, waiting for a
 * person to enter its user code and decide. Its device code is kept as a SHA-256 digest and its
 * user code as a keyed digest, never as typed. Once approved, its grant's code is the device code.
 */
export type OAuthDeviceRecord = {
	/** SHA-256 of the device code, which only the client holds. */
	deviceHash: Uint8Array;
	/** A keyed digest of the user code, in the form `normalUserCode` gives. */
	userCode: Uint8Array;
	clientId: string;
	/** The name the client registered, kept to show on the consent page. */
	clientName: string;
	resource: string;
	scopes: string[];
	createdAt: Date;
	/** Nothing is approved or redeemed from this moment on. */
	expiresAt: Date;
	/** How long the client must wait between polls; each poll that came too soon adds 5. */
	intervalSeconds: number;
	/** When the client last polled. */
	polledAt?: Date;
	/** A person's decision, recorded once and never changed. */
	decision?: "approved" | "denied";
	decidedAt?: Date;
	/** The grant an approval made, whose code is the device code. */
	grantId?: string;
};

/** A device authorization is forgotten this long after it expired. */
export const OAUTH_DEVICE_KEPT_MS = 60 * 60_000;
