import {
	displayTitle,
	documentTitleText,
	normalizeDocumentTitleTree,
	serialize,
	validDocumentTitleChange,
	validDocumentTitleText,
	withDocumentTitle,
} from "@chopin/dialect";
import { locksEditing, releaseEndedRun, restoreBuilds, restoreLive } from "../tasks/builds";
import { restorePlanSources } from "../tasks/plan-source";
import { restorePlanState } from "../tasks/plan-state";
import { childSidecarWithoutConversation } from "../storage/child-conversation";
import {
	announceImplementation,
	implementationStatus,
	rememberImplementationLock,
} from "../tasks/notifications";
import type { BuildRequest } from "@chopin/protocol/implementation";
/**
 * The plan, as a room offers it.
 *
 * Sits between sockets and the authoritative document: batches incoming
 * updates, decides whether they may be applied, acknowledges the sender and
 * relays to everyone else, and keeps the disk snapshot current.
 *
 * Acknowledgement is the contract worth being careful about. A client is told
 * its update was accepted only once the document has taken it and still
 * validates, because an ack is what lets the client stop holding the bytes.
 */

import * as Y from "yjs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { assertIntroducedUrls, parse } from "@chopin/dialect";
import { MENTION } from "@chopin/protocol/address";
import * as Question from "@chopin/question";

import { validateSource } from "../conversation-plan/sources";
import { restoreState as restoreConversationPlan } from "../conversation-plan/domain";
import { assertEventCapacity } from "../conversation-plan/events";
import { assertOptionCapacity } from "../conversation-plan/option-capacity";
import { type Effect, restoreEffectOutbox } from "../conversation-plan/effects";
import { savedJobs } from "../conversation-plan/job-reasons";
import { restorePendingCardActions } from "../questions/card-actions";
import { validateNotice, validateScopedNotices } from "./notice-validation";

import * as presence from "./presence";
import * as edit from "./edit";
import * as room from "./room";
import * as Chat from "../chat/service";
import { handedTurn } from "../harness/remote/handed-turns";
import { validateReactions } from "../chat/reactions";
import { restoreReferences } from "../chat/references";
import { savedImages, savedRefusals } from "../chat/images";
import { entriesForStorage, mergePointers } from "../chat/stored-pointers";
import * as Comments from "../comments/service";
import * as Questions from "../questions/service";
import { sidecarOpenCards } from "../questions/open-cards";
import type { OpenCard } from "../questions/open-cards";
import { sidecarUnansweredDecisions } from "../questions/unanswered";
import { claim, restore as restoreGraph, restoreRun } from "../tasks/graphs";
import { claimEligibility, restoreLifecycle, transition } from "../tasks/lifecycle";
import { broadcast, broadcastRepository, fail, relay, reply, tell } from "../wire";
import { documentUrl } from "../channels/document-url";
import { documentPath } from "@chopin/protocol/document-url";

import type { Server } from "bun";
import type { ConversationPlan, Plan as Wire, Request, Sidebar } from "@chopin/protocol";
import type { Socket, SocketData } from "../wire";
import type { Presence } from "./presence";
import type { Titling } from "../channels/document-title";
import type { Document } from "./room";
import type { Block } from "./edit";
import type { Brief, CreationOrigin } from "../mcp";
import {
	type CommitStanding,
	researchProjectionAllowed,
	ResearchProjectionConflict,
	StandingEnded,
} from "../storage/model";
import {
	ChannelArchived,
	ChannelEpochChanged,
	ChannelMissing,
	StorageUnreachable,
} from "../storage/errors";
import { finalizeTitleReceipt } from "../storage/title";
import type {
	AgentState,
	CatchUpResult,
	ChannelRecord,
	ChatQueueRow,
	InitialChannel,
	JsonValue,
	Lease,
	PreReadCursor,
	ResearchProjectionChange,
	StoredChannel,
	TranscriptDelta,
	TranscriptEntryMeta,
	TranscriptEntryRow,
} from "../storage/model";
import type { StorageAdapter } from "../storage/port";
import type { PendingCardAction } from "../questions/card-actions";
import type { ClaimInput, ClaimResult, Graph, Run } from "../tasks/graphs";
import type { LiveBuild } from "../tasks/builds";
import type { BuildNotice } from "../tasks/build-notices";
import type { PlanSource } from "../tasks/plan-source";
import type { PlanState } from "../tasks/plan-state";
import type { Lifecycle, LifecycleInput, LifecycleResult } from "../tasks/lifecycle";

/** Updates are grouped for this long before being applied together. */
const GROUP_MS = 5;

/** Per-connection ceiling, generous enough that typing never reaches it. */
const RATE_LIMIT = 200;
const RATE_WINDOW_MS = 1_000;
/**
 * Consecutive windows over the limit before the connection is closed.
 *
 * A dropped update strands every later one from the same client, because Yjs
 * holds an update until its predecessor arrives. A current client resends what
 * was never acknowledged; an older bundle only replays its outbox when it
 * reopens, so closing is what gets its edits through.
 */
const RATE_STRIKES = 3;

/** Invalid batches tolerated from one connection before it is disconnected. */
const INVALID_LIMIT = 3;
const INVALID_WINDOW_MS = 10 * 60 * 1_000;

/** Close code for a client that keeps sending updates the document rejects. */
const ABUSIVE = 4003;

/** Close code for a client that keeps sending updates, or frames, faster than the limit. */
export const TOO_FAST = 4429;

type Queued = {
	ws: Socket;
	rid: string;
	id: string;
	epoch: string;
	update: Uint8Array;
};

type Meter = {
	/** Timestamps of recent updates, for the rate limit. */
	recent: number[];
	/** Timestamps of recent rejections, for the strike count. */
	invalid: number[];
	/** When the current window of dropped updates began. */
	limitedAt?: number;
	/** Consecutive windows in which updates were dropped. */
	limitedWindows?: number;
};

export type Backend = {
	/** Product documents enforce a leading title; standalone domain rooms remain generic. */
	documentTitles?: boolean;
	/**
	 * Whether the Planner's harness keeps the agent's session, so a reply cut off after it called a
	 * write can be gone on with (`Chat.RestoreOptions.continues`).
	 */
	continuesCutTurns?: boolean;
	/**
	 * A document's room has opened: a rebuilt remote Planner hold waits again, for its client, for
	 * the answers to the questions it left open there.
	 */
	rejoinPlannerQuestions?: (plan: Plan, server: Server<SocketData>) => void;
	storage: StorageAdapter;
	lease: () => Lease;
	/**
	 * Whether this process holds the writer lease now. A save the database dropped is tried again
	 * only while it does; without it, or once it ends, the save fails and `fatal` runs.
	 */
	writer?: () => boolean;
	fatal: (error: unknown) => void;
	onDocumentPersisted?: (target: DocumentTarget) => void;
	onChannelRenamed?: (channel: ChannelRecord) => void;
	/** A build, `buildId`, reached a terminal state after its stop was persisted. */
	onBuildStopped?: (channelId: string, buildId: string) => void;
	/** A document's editing lock was released and announced. */
	onEditingUnlocked?: (channelId: string) => void;
	/**
	 * A build opened a pull request or ended, after it was persisted: post the line in Chat, and hand
	 * a build that stopped before it finished to the Planner. Called once per notice for each open
	 * plan; the notice's ID keeps a repeat to one line.
	 */
	onBuildNotice?: (channelId: string, notice: BuildNotice) => void;
	/**
	 * A document's in-memory plan was discarded after storage refused a write as archived, missing, or
	 * stale-epoch: detach it from the active rooms map, reset only sockets in `refusedSockets` whose
	 * batch was refused, and close every connected socket so the next open reloads cleanly from storage.
	 */
	onDiscard?: (
		channelId: string,
		reason: DiscardReason,
		refusedSockets?: ReadonlySet<Socket>,
	) => void;
};

export type DocumentTarget = {
	channelId: string;
	revision: number;
	source: string;
	sourceHash: string;
	/** The person whose update this was, when one person's edit caused it. */
	editor?: string;
	/** With `editor`: the source before this update, so a reader can tell what they changed. */
	previousSource?: string;
	/**
	 * Who to credit in the document's history: the editor, or the person whose MCP client
	 * rewrote it. Absent when Chopin itself wrote the change.
	 */
	author?: string;
	/** Starts a new history session, so a restore never overwrites the session before it. */
	newSession?: boolean;
	/**
	 * Who caused this revision, whose AI accounts the work it sets off runs on: its `author`, or,
	 * for a change Chopin wrote, the person who caused the Planner turn that wrote it. Null for one
	 * nobody caused (an edit made as nobody, or in a turn nobody caused), which sets off no work on
	 * anyone's accounts; absent where a commit said nothing of it. In memory only.
	 */
	cause?: string | null;
};

/** Durable MCP context for a document created through the hosted surface. */
export type CreationMetadata = {
	brief: Brief;
	origin: CreationOrigin;
};

/** Marks a child as the page of one decision record in its parent. */
export type QuestionPage = { recordId: string };

/** A decision page holds Notes, never decisions: those live in its parent. */
export function isQuestionPage(plan: Pick<Plan, "questionPage">): boolean {
	return plan.questionPage !== undefined;
}

export const QUESTION_PAGE_REFUSAL = "Decisions live in the parent document";

function questionPage(value: JsonValue | undefined): QuestionPage | undefined {
	if (value === undefined) return undefined;
	if (
		!value || typeof value !== "object" || Array.isArray(value)
		|| Object.keys(value).length !== 1 || typeof value.recordId !== "string"
		|| !value.recordId.trim()
	) throw new Error("hosted channel has an invalid question page marker");
	return { recordId: value.recordId };
}

/** Durable result of one accepted MCP document rewrite. */
export type McpUpdateRecord = {
	idempotencyKey: string;
	fingerprint: string;
	fromRevision: number;
	client: { name: string; version: string };
	document: {
		source: string;
		revision: number;
		title: string;
		url: string;
		description?: string;
	};
};

type Persistence = Backend & {
	channelId: string;
	repositoryId: string;
	channel: ChannelRecord;
	committedUnanswered: number;
	/** The open-card summary storage holds for the document (`sidecarOpenCards`), as JSON. */
	committedOpenCards: string;
	committedTitle: string;
	pendingChannel?: ChannelRecord;
	revision: number;
	sequence: number;
	/** The text of what storage holds of the sidecar (`sidecarKey`), to spot a save that changes nothing. */
	lastSidecar: string;
	/** The Chat storage holds, which a document edit's commit keeps (`commit`); unknown until it is read. */
	storedChat?: ChatPart;
	checkpointTimer: ReturnType<typeof setTimeout> | undefined;
	committedEpoch: string;
	committedSource: string;
	/**
	 * The document as committed: its last Yjs state written out whole, what each commit since changed
	 * in it, and the state vector of the last commit's document, which a staged copy's change is taken
	 * from (`changedSince`).
	 */
	committed: { base: Uint8Array; since: Uint8Array[]; vector: Uint8Array };
	/** What the live document changed since its last commit (`follow`). */
	changes?: Changes;
	/** What typing may commit alone (`Anchored`), as of the last commit that left it so. */
	anchored?: Anchored;
	committedSidecar: JsonValue;
	/** The revision and sequence this process last wrote a checkpoint for. */
	checkpointed?: { revision: number; sequence: number };
	/** Set once a per-document archived/missing/epoch-changed refusal discards this plan's live state. */
	discarded?: DiscardReason;
	/** Ensures live document/presence/question resources are torn down at most once. */
	destroyed?: boolean;
	/** The last sequence the stored checkpoint covers: the journal holds what follows it. */
	journalFrom: number;
	/** When the first commit the stored checkpoint doesn't cover was made (`performance.now()`). */
	uncheckpointedSince?: number;
	closing: boolean;
	/** The member whose batch is committing, for derived work that follows their edit. */
	editor?: string;
	/** The person an MCP rewrite is committing for; credited in history but not an editor. */
	author?: string;
	/**
	 * Who caused the change committing, credited nowhere (`publish`, `publishStaged`): the person
	 * whose Planner turn or own action made it. Null, or absent, when nobody did.
	 */
	cause?: string | null;
	/** The committing rewrite is a restore, which history keeps as its own session. */
	newSession?: boolean;
};

type Captured = {
	finalizeTitleReceipt?: boolean;
	title?: string;
	revision: number;
	epoch: string;
	source: string;
	/**
	 * The document's Yjs state: whole where the caller stores it whole (`capture`'s `whole`), and
	 * otherwise what changed in it since the last commit (`changed`, none when nothing did), with its
	 * state vector now.
	 */
	document?: Uint8Array;
	changed?: Uint8Array;
	vector: Uint8Array;
	/** For the live document: its changes this takes, up to `through` (`Changes.from`). */
	taken?: { changes: Changes; through: number };
	sidecar: JsonValue;
	/** `sidecarKey` of `sidecar`. */
	sidecarText: string;
	/** `sidecar`'s Chat. */
	chat: ChatPart;
	/** `chat` is the Chat storage holds, which the commit keeps (`CommitChannel.transcriptKept`). */
	transcriptKept?: true;
	/**
	 * For typing's commit, in place of `sidecar` (then null): the threads it moved and the counters,
	 * which storage writes beside the rest of the sidecar it keeps (`CommitChannel.anchors`).
	 */
	anchors?: { threads: JsonValue[]; revision: number; documentSeq: number };
	/** What `Persistence.anchored` becomes once this is committed, where storage says it may. */
	anchored: Anchored;
};

/**
 * What typing may commit alone (`CommitChannel.anchors`): each thread as committed, its record (by
 * identity: one typing leaves alone is the same record) and the text of all of it but its passage
 * and result (`fixed`), which a record written in place since cannot change; the rest of the core as
 * committed, less its threads, counters and Planner jobs, as text (`restOf`); and those jobs, by
 * identity, as the jobs module only ever replaces them whole.
 */
type Anchored = {
	threads: Map<string, { record: Comments.Record; fixed: string }>;
	rest: string;
	jobs: ConversationPlan.Job[];
};

/** The text of what a plan would store, less what typing changes and the jobs it replaces whole. */
function restOf(plan: Plan, chat: ChatView = plan.chat): string {
	let {
		threads: _threads,
		revision: _revision,
		documentSeq: _seq,
		conversationPlanJobs: _jobs,
		...rest
	} = state(plan, chat);
	return JSON.stringify(rest);
}

function anchoredOf(plan: Plan, chat?: ChatView): Anchored {
	return {
		threads: new Map(
			[...plan.threads].map(([id, record]) => [id, { record, fixed: fixed(record) }]),
		),
		rest: restOf(plan, chat),
		jobs: plan.conversationPlanJobs,
	};
}

/** The text of all of a thread but what typing moves: its passage and result. */
function fixed(record: Comments.Record): string {
	return JSON.stringify({ ...record, passage: undefined, result: undefined });
}

/**
 * What a typing batch's commit stores, where the batch changed nothing storage keeps beside the
 * sidecar but some threads' passages and results and the counters: those, alone. Otherwise nothing,
 * and the commit stores the whole sidecar (`capture`).
 */
function captureAnchors(plan: Plan): Captured | undefined {
	let durable = plan.persistence;
	let held = durable.anchored;
	if (
		!held || plan.transcriptPending || durable.committedEpoch !== plan.document.epoch
		|| !durable.changes
		|| plan.conversationPlanJobs !== held.jobs || plan.threads.size !== held.threads.size
	) return undefined;
	let threads: JsonValue[] = [];
	// Copied only where typing moved a thread: what most batches do is type where none is.
	let placed: Anchored["threads"] | undefined;
	for (let [id, record] of plan.threads) {
		let before = held.threads.get(id);
		if (before?.record === record) continue;
		// Typing moves a thread; anything else about it, even written in place since, saves it whole.
		if (!before || fixed(record) !== before.fixed) return undefined;
		threads.push(JSON.parse(JSON.stringify(record)) as JsonValue);
		placed ??= new Map(held.threads);
		placed.set(id, { record, fixed: before.fixed });
	}
	if (restOf(plan) !== held.rest) return undefined;
	let source = room.project(plan.document);
	return {
		...(plan.document.titleKey !== undefined
			? { title: displayTitle(room.titleText(plan.document) ?? "") }
			: {}),
		revision: plan.revision,
		epoch: plan.document.epoch,
		source,
		...changedSince(plan),
		vector: Y.encodeStateVector(plan.document.doc),
		sidecar: null,
		sidecarText: "",
		chat: durable.storedChat ?? chatPart([]),
		anchors: { threads, revision: plan.revision, documentSeq: plan.document.seq },
		anchored: placed ? { ...held, threads: placed } : held,
	};
}

export type Plan = {
	builds: BuildRequest[];
	id: string;
	/** Set when this is a child document, which has no Chat of its own. */
	readonly parentChannelId?: string;
	/** Context retained for plans created through MCP. */
	creation?: CreationMetadata;
	/** Set when this child is a decision's page; its decisions live in the parent. */
	questionPage?: QuestionPage;
	/** Idempotent MCP rewrites retained so later edits do not change a replay. */
	mcpUpdates: McpUpdateRecord[];
	server: Server<SocketData>;
	document: Document;
	presence: Presence;
	/** Open questionnaires and their shared answer drafts. */
	questions: Questions.Questions;
	/** Resolutions in flight and who is typing. Nothing durable. */
	comments: Comments.Threads;
	/** The conversation driving the agent. */
	chat: Chat.Chat;
	/** Replayable conversation-derived cards and durable inference queue. */
	conversationPlan: ConversationPlan.State;
	/** Durable request IDs for explicit analysis retries. */
	conversationPlanRetries: Array<{ id: string; messageId: string }>;
	/** Background Planner work retained across restarts. */
	conversationPlanJobs: ConversationPlan.Job[];
	/** Completed delivery keys and unfinished durable conversation work. */
	conversationPlanEffects: string[];
	conversationPlanPendingEffects: Effect[];
	/** Card actions waiting to be mirrored into their conversation thread. */
	pendingCardActions: PendingCardAction[];
	/** The title a Planner last drafted; any other non-generated title is a person's to keep. */
	plannerTitle?: string;
	/** A person renamed the document or edited its title; no drafted title replaces theirs. */
	titleChosen?: true;
	/** Who is renaming the document right now; a drafted title waits for them. */
	titling?: Titling;

	/**
	 * Every questionnaire this plan has ever held, answered or not.
	 *
	 * Kept beside the document rather than in it: the plan shows a decision,
	 * this owns it. An agent rewriting the prose cannot change what was decided.
	 */
	records: Map<string, Questions.Record>;
	/**
	 * Every comment thread this plan has ever held.
	 *
	 * Beside the document for the same reason a questionnaire record is: a
	 * comment must not be undoable with the plan, and the agent must not be
	 * able to rewrite what somebody said about its work.
	 */
	threads: Map<string, Comments.Record>;
	/** Bumped on every committed change; the agent's concurrency token. */
	revision: number;
	/** Implementation work, stored beside rather than inside the plan. */
	graph?: Graph;
	/** The external implementation run that freezes this plan. */
	execution?: Run;
	/** Mutable task progress and prior runs, separate from claim identity. */
	lifecycle: Lifecycle;
	/** The finished build this living document was last delivered from. */
	live?: LiveBuild;
	/** Where recent revisions' files were pushed, oldest first; a build starts from one. */
	planSources: PlanSource[];
	/** Whether the plan is a draft or ready to build; never set, it builds as before. */
	planState?: PlanState;
	/**
	 * A one-click Build plan waiting for its tasks, kept until the build starts or is cancelled so
	 * the click outlives a decision the draft raised and a reload. In memory only (prototype).
	 */
	buildRequested?: { by: string; revision: number };
	/** A claim has closed mutation ingress while accepted work drains. */
	claiming: boolean;
	/**
	 * Block outlines by revision.
	 *
	 * Kept so a batch aimed at a revision that has moved can be told which
	 * blocks moved, rather than only that it is too late.
	 */
	outlines: Map<number, Block[]>;
	queue: Queued[];
	/** Browser batch currently awaiting `commitHosted`, so `discardPlan` fails senders before closing sockets. */
	committing?: Queued[];
	timer: ReturnType<typeof setTimeout> | undefined;
	/** Repeats the agent's cursor while it has one, so peers do not drop it. */
	attention: ReturnType<typeof setInterval> | undefined;
	/** Serialises commits so two batches cannot interleave. */
	flushing: Promise<void>;
	meters: WeakMap<Socket, Meter>;
	persistence: Persistence;
	/**
	 * Set while the document is open but its Chat transcript is still being read from its own rows
	 * (`open`): its Chat is not the stored one yet, so nothing of it may be saved.
	 */
	transcriptPending?: true;
};

function decode(value: string): Uint8Array {
	return new Uint8Array(Buffer.from(value, "base64"));
}

function encode(value: Uint8Array): string {
	return Buffer.from(value).toString("base64");
}

function recent(stamps: number[], window: number): number[] {
	let cutoff = Date.now() - window;
	return stamps.filter(at => at > cutoff);
}

type Sidecar = {
	builds?: BuildRequest[];
	version: 1;
	revision: number;
	documentSeq: number;
	creation?: CreationMetadata;
	questionPage?: QuestionPage;
	graph?: Graph;
	execution?: Run;
	lifecycle?: Lifecycle;
	live?: LiveBuild;
	planSources?: PlanSource[];
	planState?: PlanState;
	mcpUpdates?: McpUpdateRecord[];
	questions: Questions.Record[];
	openQuestions: Questions.StoredOpen[];
	threads: Comments.Record[];
	transcript: Chat.Chat["entries"];
	/** The last sequence Chat gave out, which taking entries out moves past (`chat/chronology.ts`). */
	transcriptSeq?: number;
	conversationPlan?: ConversationPlan.State;
	conversationPlanRetries?: Array<{ id: string; messageId: string }>;
	conversationPlanJobs?: ConversationPlan.Job[];
	conversationPlanEffects?: string[];
	conversationPlanPendingEffects?: Effect[];
	pendingCardActions?: PendingCardAction[];
	initiativePaused?: boolean;
	plannerTitle?: string;
	titleChosen?: true;
};

type ChatView = Pick<Chat.Chat, "entries" | "initiativePaused" | "lastSeq">;

/** What a plan would store now, less its Chat (`ChatPart`). */
function state(
	plan: Plan,
	chat: ChatView = plan.chat,
): Omit<Sidecar, "transcript" | "transcriptSeq"> {
	return {
		version: 1,
		revision: plan.revision,
		documentSeq: plan.document.seq,
		...(plan.creation ? { creation: plan.creation } : {}),
		...(plan.questionPage ? { questionPage: plan.questionPage } : {}),
		...(plan.graph ? { graph: plan.graph } : {}),
		...(plan.builds.length ? { builds: plan.builds } : {}),
		...(plan.execution ? { execution: plan.execution } : {}),
		...(plan.lifecycle.events?.length || plan.lifecycle.history.length > 0
			? { lifecycle: plan.lifecycle }
			: {}),
		...(plan.live ? { live: plan.live } : {}),
		...(plan.planSources.length ? { planSources: plan.planSources } : {}),
		...(plan.planState ? { planState: plan.planState } : {}),
		...(plan.mcpUpdates.length > 0 ? { mcpUpdates: plan.mcpUpdates } : {}),
		questions: [...plan.records.values()],
		openQuestions: Questions.dump(plan.questions),
		conversationPlan: plan.conversationPlan,
		...(plan.conversationPlanRetries.length
			? { conversationPlanRetries: plan.conversationPlanRetries }
			: {}),
		...(plan.conversationPlanJobs.length
			? { conversationPlanJobs: plan.conversationPlanJobs }
			: {}),
		...(plan.conversationPlanEffects.length
			? { conversationPlanEffects: plan.conversationPlanEffects }
			: {}),
		...(plan.conversationPlanPendingEffects.length
			? { conversationPlanPendingEffects: plan.conversationPlanPendingEffects }
			: {}),
		...(plan.pendingCardActions.length ? { pendingCardActions: plan.pendingCardActions } : {}),
		...((chat.initiativePaused ?? plan.chat.initiativePaused) ? { initiativePaused: true } : {}),
		...(plan.plannerTitle !== undefined ? { plannerTitle: plan.plannerTitle } : {}),
		...(plan.titleChosen ? { titleChosen: true as const } : {}),
		// Last, where storage keeps an empty list in place of the threads it holds in their rows: so a
		// sidecar reads back in the order it is written, and compares as written (`keyOf`).
		threads: [...plan.threads.values()],
	};
}

/**
 * Chat's last sequence, saved only when its entries do not say it: after a Retry took out the
 * entries that held it. An earlier release refuses a sidecar with it, so it is written only then.
 */
function transcriptSeqOf(chat: ChatView, live?: number): { transcriptSeq?: number } {
	let seq = Math.max(chat.lastSeq ?? 0, live ?? 0);
	return seq > (chat.entries.at(-1)?.seq ?? 0) ? { transcriptSeq: seq } : {};
}

/**
 * A sidecar's Chat: its transcript, and Chat's last sequence where it is saved (`transcriptSeqOf`),
 * with the text they are written as. Kept apart from the rest of a sidecar: only Chat's own saves
 * change it, so a document edit's commit carries it as storage holds it, unwritten and unread.
 */
type ChatPart = { transcript: JsonValue; transcriptSeq?: number; text: string };

/**
 * The Chat `transcript` and `transcriptSeq` hold, copied, as `ChatPart`; or `stored`, the Chat
 * storage holds, where they read as it does, which nothing then copies again.
 */
function chatPart(
	transcript: JsonValue | undefined,
	transcriptSeq?: JsonValue,
	stored?: ChatPart,
): ChatPart {
	let text = JSON.stringify([transcript ?? [], transcriptSeq ?? null]);
	if (text === stored?.text) return stored;
	let [copied, seq] = JSON.parse(text) as [JsonValue, number | null];
	return { transcript: copied, ...(seq !== null ? { transcriptSeq: seq } : {}), text };
}

/** The Chat a sidecar holds. */
function chatOf(sidecar: JsonValue): ChatPart {
	let fields = sidecar && typeof sidecar === "object" && !Array.isArray(sidecar)
		? sidecar as Record<string, JsonValue>
		: {};
	return chatPart(fields.transcript, fields.transcriptSeq);
}

/**
 * The text a sidecar is compared by: the rest of it, then its Chat (`ChatPart.text`), so a Chat
 * carried as it is stored is never written out again to compare it.
 */
function sidecarKey(core: string, chat: ChatPart): string {
	return `${core}\u0000${chat.text}`;
}

/** `sidecarKey` of a whole sidecar, or of its core paired with an already-captured `ChatPart`. */
function keyOf(sidecar: JsonValue, chat?: ChatPart): string {
	let { transcript: _transcript, transcriptSeq: _seq, ...core } =
		sidecar && typeof sidecar === "object"
			&& !Array.isArray(sidecar)
			? sidecar as Record<string, JsonValue>
			: {};
	return sidecarKey(JSON.stringify(core), chat ?? chatOf(sidecar));
}

/**
 * What a plan would store now: its sidecar, with Chat as `chat` says, or with `kept`, the Chat storage
 * holds, untouched.
 */
function jsonState(
	plan: Plan,
	chat: ChatView = plan.chat,
	kept?: ChatPart,
): { value: JsonValue; text: string; chat: ChatPart } {
	let core = JSON.stringify(state(plan, chat));
	let part = kept ?? chatPart(
		entriesForStorage(Chat.storedChatEntries(chat.entries)) as unknown as JsonValue,
		transcriptSeqOf(chat, plan.chat.lastSeq).transcriptSeq,
		plan.persistence?.storedChat,
	);
	let value = {
		...JSON.parse(core) as Record<string, JsonValue>,
		transcript: part.transcript,
		...(part.transcriptSeq !== undefined ? { transcriptSeq: part.transcriptSeq } : {}),
	};
	return { value, text: sidecarKey(core, part), chat: part };
}

/**
 * The live document's changes since its last commit, one Yjs update per transaction, as Yjs reports
 * them: each holds what its transaction added and deleted, and nothing the document held before.
 * `from` counts the changes already taken by commits and let go.
 */
type Changes = { doc: Y.Doc; from: number; updates: Uint8Array[]; stop(): void };

/**
 * Keeps the live document's changes from now on (`Changes`), for its commits to take: the document's
 * state as last committed is what it held when this started.
 */
function follow(plan: Plan): void {
	plan.persistence.changes?.stop();
	let doc = plan.document.doc;
	let take = (update: Uint8Array) => changes.updates.push(update);
	let changes: Changes = { doc, from: 0, updates: [], stop: () => doc.off("update", take) };
	doc.on("update", take);
	plan.persistence.changes = changes;
}

/** Lets go of the live document's changes a successful commit took. */
function dropTaken(durable: Persistence, taken: Captured["taken"]): void {
	let changes = durable.changes;
	if (!taken || taken.changes !== changes) return;
	let count = taken.through - changes.from;
	if (count <= 0) return;
	changes.updates.splice(0, count);
	changes.from = taken.through;
}

/**
 * What a document changed since its last commit. The live document's changes are kept as they are
 * made (`follow`); a staged copy of it, which nothing follows, is compared with the committed state
 * vector, which also writes out every deletion it holds: a staged change is an agent's, and rare.
 */
function changedSince(plan: Plan): Pick<Captured, "changed" | "taken"> {
	let { changes, committed } = plan.persistence;
	if (changes?.doc !== plan.document.doc) {
		return { changed: Y.encodeStateAsUpdate(plan.document.doc, committed.vector) };
	}
	let { updates } = changes;
	return {
		...(updates.length > 0
			? { changed: updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates) }
			: {}),
		taken: taking(changes),
	};
}

/** Every change the live document has made so far, for a commit to take. */
function taking(changes: Changes): NonNullable<Captured["taken"]> {
	return { changes, through: changes.from + changes.updates.length };
}

/** `projected`, when given, is the canonical MDX of the document as it is now. */
/**
 * What a plan would store now. `opening` is what an opening takes as stored: it is checked as an
 * open always checked it, and carries no title, which nothing it is used for reads.
 */
function capture(
	plan: Plan,
	chat?: ChatView,
	projected?: string,
	opening = false,
	kept?: ChatPart,
	whole = false,
): Captured {
	// Saving a Chat that has not been read yet would store it empty.
	if (plan.transcriptPending) throw new Error(`${plan.id}'s Chat is still being read`);
	assertEventCapacity(plan.conversationPlan, plan.pendingCardActions.length);
	if (plan.persistence && !opening) assertOptionCapacity(plan);
	let sidecar = jsonState(plan, chat, kept);
	let source = projected ?? room.project(plan.document);
	return {
		...(plan.document.titleKey !== undefined && !opening
			? {
				title: displayTitle(
					(projected === undefined
						? room.titleText(plan.document)
						: documentTitleText(parse(source))) ?? "",
				),
			}
			: {}),
		revision: plan.revision,
		epoch: plan.document.epoch,
		source,
		// Written out whole only where a caller stores it whole, or the document is not the one last
		// committed. A commit keeps what changed since the last one: never the whole history again.
		...(whole || plan.persistence?.committedEpoch !== plan.document.epoch
				|| !plan.persistence.changes
			? {
				document: Y.encodeStateAsUpdate(plan.document.doc),
				...(plan.persistence?.changes?.doc === plan.document.doc
					? { taken: taking(plan.persistence.changes) }
					: {}),
			}
			: changedSince(plan)),
		vector: Y.encodeStateVector(plan.document.doc),
		sidecar: sidecar.value,
		sidecarText: sidecar.text,
		chat: sidecar.chat,
		// Chat as storage holds it, which a commit then keeps rather than writing it again.
		...(kept || sidecar.chat === plan.persistence?.storedChat
			? { transcriptKept: true as const }
			: {}),
		anchored: anchoredOf(plan, chat),
	};
}

function objects(value: JsonValue[], label: string): Array<Record<string, JsonValue>> {
	let seen = new Set<string>();
	return value.map(entry => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			throw new Error(`hosted channel has an invalid ${label}`);
		}
		let item = entry as Record<string, JsonValue>;
		if (typeof item.id !== "string" || !item.id || seen.has(item.id)) {
			throw new Error(`hosted channel has an invalid or duplicate ${label} id`);
		}
		seen.add(item.id);
		return item;
	});
}

function strings(value: JsonValue | undefined): string[] | undefined {
	return Array.isArray(value) && value.every(item => typeof item === "string")
		? value
		: undefined;
}

function creation(value: JsonValue | undefined): CreationMetadata | undefined {
	if (value === undefined) return undefined;
	if (
		!value
		|| typeof value !== "object"
		|| Array.isArray(value)
	) throw new Error("hosted channel has invalid creation metadata");
	let metadata = value as Record<string, JsonValue>;
	if (
		Object.keys(metadata).length !== 2
		|| !Object.hasOwn(metadata, "brief")
		|| !Object.hasOwn(metadata, "origin")
		|| !metadata.brief
		|| typeof metadata.brief !== "object"
		|| Array.isArray(metadata.brief)
		|| !metadata.origin
		|| typeof metadata.origin !== "object"
		|| Array.isArray(metadata.origin)
	) throw new Error("hosted channel has invalid creation metadata");
	let brief = metadata.brief as Record<string, JsonValue>;
	let origin = metadata.origin as Record<string, JsonValue>;
	let briefKeys = [
		"constraints",
		"goal",
		"openQuestions",
		"repositoryFindings",
		"settledDecisions",
	];
	let originKeys = [
		"baseBranch",
		"baseCommit",
		"fingerprint",
		"idempotencyKey",
		"repository",
		"title",
	];
	let constraints = strings(brief.constraints);
	let settledDecisions = strings(brief.settledDecisions);
	let openQuestions = strings(brief.openQuestions);
	let repositoryFindings = strings(brief.repositoryFindings);
	if (
		Object.keys(brief).sort().some((key, index) => key !== briefKeys[index])
		|| Object.keys(brief).length !== briefKeys.length
		|| typeof brief.goal !== "string"
		|| !brief.goal.trim()
		|| !constraints
		|| !settledDecisions
		|| !openQuestions
		|| !repositoryFindings
		|| Object.keys(origin).sort().some((key, index) => key !== originKeys[index])
		|| Object.keys(origin).length !== originKeys.length
		|| originKeys.some(key => typeof origin[key] !== "string" || !origin[key].trim())
	) throw new Error("hosted channel has invalid creation metadata");
	return {
		brief: {
			goal: brief.goal,
			constraints,
			settledDecisions,
			openQuestions,
			repositoryFindings,
		},
		origin: origin as CreationOrigin,
	};
}

function legacyCreation(
	brief: JsonValue | undefined,
	origin: JsonValue | undefined,
): CreationMetadata | undefined {
	if (brief === undefined && origin === undefined) return undefined;
	if (brief === undefined || origin === undefined) {
		throw new Error("hosted channel has invalid creation metadata");
	}
	return creation({ brief, origin });
}

function definitionShape(value: Question.Definition) {
	return value.questions.map(question => [
		question.id,
		question.header,
		question.question,
		question.description,
		question.multiple,
		question.response,
		question.options.map(option => [option.id, option.label, option.description, option.preview]),
	]);
}

/**
 * A stored sidecar, checked, as a document opens with it. `later` restores one whose transcript is
 * read after the document's reply (its own rows, `chat_entries`): it has none yet, and what can only
 * be checked against the transcript (sources, notices, the analysis's messages) is checked when it
 * is restored again with it.
 */
function restoredState(
	value: JsonValue,
	pristine: boolean,
	scope?: { channelId: string; repositoryId: string },
	later = false,
): Sidecar {
	if (value === null && pristine) {
		return {
			version: 1,
			revision: 0,
			documentSeq: 0,
			questions: [],
			openQuestions: [],
			threads: [],
			transcript: [],
		};
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("hosted channel has an invalid sidecar");
	}
	let item = later
		? { ...value, transcript: [] } as Record<string, JsonValue>
		: value as Record<string, JsonValue>;
	let keys = Object.keys(item).sort();
	let legacy = item.creation === undefined
		&& (item.brief !== undefined || item.origin !== undefined);
	let created = item.creation === undefined
		? legacyCreation(item.brief, item.origin)
		: creation(item.creation);
	let page = questionPage(item.questionPage);
	let graph = restoreGraph(item.graph);
	let expected = [
		"documentSeq",
		"openQuestions",
		"questions",
		"revision",
		"threads",
		"transcript",
		"version",
	];
	if (created) expected.push(...(legacy ? ["brief", "origin"] : ["creation"]));
	if (page) expected.push("questionPage");
	if (Object.hasOwn(item, "builds")) expected.push("builds");
	let builds = restoreBuilds(item.builds, scope?.repositoryId);
	if (Object.hasOwn(item, "graph")) expected.push("graph");
	if (Object.hasOwn(item, "execution")) expected.push("execution");
	if (Object.hasOwn(item, "lifecycle")) expected.push("lifecycle");
	if (Object.hasOwn(item, "live")) expected.push("live");
	if (Object.hasOwn(item, "planSources")) expected.push("planSources");
	if (Object.hasOwn(item, "planState")) expected.push("planState");
	if (Object.hasOwn(item, "mcpUpdates")) expected.push("mcpUpdates");
	if (Object.hasOwn(item, "conversationPlan")) expected.push("conversationPlan");
	if (Object.hasOwn(item, "conversationPlanRetries")) expected.push("conversationPlanRetries");
	if (Object.hasOwn(item, "conversationPlanJobs")) expected.push("conversationPlanJobs");
	if (Object.hasOwn(item, "conversationPlanEffects")) expected.push("conversationPlanEffects");
	if (Object.hasOwn(item, "conversationPlanPendingEffects")) {
		expected.push("conversationPlanPendingEffects");
	}
	if (Object.hasOwn(item, "pendingCardActions")) expected.push("pendingCardActions");
	// The run cards Chat showed, which an earlier release saved: nothing reads them now.
	if (Object.hasOwn(item, "workflowRuns")) expected.push("workflowRuns");
	if (Object.hasOwn(item, "initiativePaused")) expected.push("initiativePaused");
	if (Object.hasOwn(item, "plannerTitle")) expected.push("plannerTitle");
	if (Object.hasOwn(item, "titleChosen")) expected.push("titleChosen");
	if (Object.hasOwn(item, "transcriptSeq")) expected.push("transcriptSeq");
	expected.sort();
	if (
		keys.length !== expected.length
		|| keys.some((key, index) => key !== expected[index])
		|| item.version !== 1
		|| typeof item.revision !== "number"
		|| !Number.isSafeInteger(item.revision)
		|| item.revision < 0
		|| typeof item.documentSeq !== "number"
		|| !Number.isSafeInteger(item.documentSeq)
		|| item.documentSeq < 0
		|| !Array.isArray(item.questions)
		|| !Array.isArray(item.openQuestions)
		|| !Array.isArray(item.threads)
		|| !Array.isArray(item.transcript)
		|| (Object.hasOwn(item, "initiativePaused") && typeof item.initiativePaused !== "boolean")
		|| (Object.hasOwn(item, "plannerTitle") && typeof item.plannerTitle !== "string")
		|| (Object.hasOwn(item, "titleChosen") && item.titleChosen !== true)
		|| (Object.hasOwn(item, "transcriptSeq")
			&& !(Number.isSafeInteger(item.transcriptSeq) && (item.transcriptSeq as number) >= 0))
	) throw new Error("hosted channel has an invalid sidecar");
	let execution = Object.hasOwn(item, "execution")
		? restoreRun(item.execution, graph, item.revision)
		: undefined;
	if (Object.hasOwn(item, "execution") && !execution) {
		throw new Error("hosted channel has an invalid implementation run");
	}
	let hasLifecycle = Object.hasOwn(item, "lifecycle");
	let restoredLifecycle = graph
		? restoreLifecycle(hasLifecycle ? item.lifecycle : { history: [] }, graph, execution)
		: undefined;
	if (graph && !restoredLifecycle || hasLifecycle && !graph) {
		throw new Error("hosted channel has an invalid implementation lifecycle");
	}
	let lifecycle = hasLifecycle ? restoredLifecycle : undefined;
	// A run whose build ended before a release that returns it then is returned as it opens.
	if (graph && execution && restoredLifecycle) {
		let released = releaseEndedRun({ graph, execution, lifecycle: restoredLifecycle }, builds);
		if (!released.execution) {
			graph = released.graph;
			execution = undefined;
			lifecycle = released.lifecycle;
		}
	}
	let live = Object.hasOwn(item, "live")
		? restoreLive(item.live, builds, lifecycle, graph, item.revision)
		: undefined;
	let planSources = restorePlanSources(item.planSources, item.revision);
	let planState = restorePlanState(item.planState, item.revision);
	let questions = objects(item.questions, "question record");
	let records = questions.map(question => Questions.normalizeRecord(question));
	let openQuestions = objects(item.openQuestions, "open questionnaire");
	let recordIds = new Set(records.map(record => record.id));
	let openIds = new Set(openQuestions.map(entry => entry.id as string));
	let definitions = new Map(
		records.map(record => [record.id, Question.identified(record.definition)]),
	);
	if (
		[...openIds].some(id => !recordIds.has(id))
		|| records.some(record => Questions.isOpenStatus(record.status) !== openIds.has(record.id))
		|| openQuestions.some(entry => {
			let record = definitions.get(entry.id as string);
			if (!record) return true;
			let draft = Question.identified(entry.definition);
			return JSON.stringify(definitionShape(record))
				!== JSON.stringify(definitionShape(draft));
		})
	) {
		throw new Error("hosted channel question records disagree with their drafts");
	}
	let threads = objects(item.threads, "comment thread");
	for (let thread of threads) {
		if (
			!["open", "resolved", "accepted", "dismissed"].includes(thread.status as string)
			|| !thread.passage
			|| typeof thread.passage !== "object"
			|| Array.isArray(thread.passage)
			|| !Array.isArray(thread.notes)
		) throw new Error("hosted channel has an invalid comment thread");
	}
	let transcript = objects(item.transcript, "transcript entry");
	let savedMessages = new Map(transcript.map(entry => [entry.id, entry]));
	for (let record of later ? [] : records) {
		for (let origin of Object.values(record.optionOrigins)) {
			if (!origin.source) continue;
			let message = savedMessages.get(origin.source.messageId);
			if (!message) throw new Error("hosted channel has option source without a message");
			try {
				validateSource(origin.source, message as Chat.Chat["entries"][number]);
			} catch (err) {
				throw new Error("hosted channel has invalid option source", { cause: err });
			}
		}
	}
	let referenceIds = new Set<string>();
	for (let entry of transcript) {
		if (
			typeof entry.text !== "string"
			|| typeof entry.ts !== "number"
			|| !entry.author
			|| typeof entry.author !== "object"
			|| Array.isArray(entry.author)
		) throw new Error("hosted channel has an invalid transcript entry");
		validateNotice(entry, savedMessages);
		mergePointers(entry);
		if (
			(Object.hasOwn(entry, "images") || Object.hasOwn(entry, "refusedImages"))
				&& (entry.author as Record<string, JsonValue>).kind !== "agent"
			|| Object.hasOwn(entry, "images") && !savedImages(entry.images)
			|| Object.hasOwn(entry, "refusedImages") && !savedRefusals(entry.refusedImages)
		) throw new Error("hosted channel has an invalid transcript image");
		if (Object.hasOwn(entry, "references")) {
			let author = entry.author as Record<string, JsonValue>;
			if (author.kind !== "member") {
				throw new Error("hosted channel has a non-member transcript reference");
			}
			try {
				entry.references = restoreReferences(
					entry.references,
					entry.text,
					referenceIds,
					scope,
				) as never;
			} catch (err) {
				throw new Error("hosted channel has an invalid transcript reference", { cause: err });
			}
		}
		try {
			Chat.validateDelivery(entry as unknown as Chat.Chat["entries"][number]);
		} catch (err) {
			throw new Error("hosted channel has invalid chat delivery metadata", { cause: err });
		}
		validateReactions(entry as unknown as Chat.Chat["entries"][number]);
	}
	let mcpUpdates = restoreMcpUpdates(item.mcpUpdates);
	let conversationPlan = restoreConversationPlan(
		item.conversationPlan,
		later ? undefined : transcript as unknown as Chat.Chat["entries"],
	);
	if (!later) {
		validateScopedNotices(transcript as unknown as Chat.Chat["entries"], conversationPlan, records);
	}
	for (let record of records) {
		for (let [optionId, origin] of Object.entries(record.optionOrigins)) {
			if (
				origin.origin === "chat" && origin.source
				&& !conversationPlan.events.some(event =>
					event.type === "option.added"
					&& (event.threadId === record.threadId || conversationPlan.threads.some(thread =>
						thread.id === record.threadId && thread.contributions.some(contribution =>
							contribution.kind === "option" && contribution.id === optionId
							&& contribution.sources.some(source =>
								isDeepStrictEqual(source, origin.source)
							)
						)
					))
					&& event.contribution.id === optionId
					&& isDeepStrictEqual(event.source, origin.source)
				)
			) {
				throw new Error("hosted channel has option source outside its card thread or evidence");
			}
			if (origin.source?.role !== "question") continue;
			let thread = conversationPlan.threads.find(item =>
				item.id === record.threadId && item.questionnaireId === record.id
			);
			let option = record.definition.questions.flatMap(item => item.options)
				.find(item => item.id === optionId);
			if (
				!Questions.matchesQuestionSource(origin.source, thread)
				|| !option || !Questions.questionMentionsOption(origin.source.quote, option.label)
			) {
				throw new Error(
					"hosted channel has option question source outside its card thread or evidence",
				);
			}
		}
	}
	let conversationPlanRetries = restoreConversationPlanRetries(item.conversationPlanRetries);
	let conversationPlanJobs = savedJobs(item.conversationPlanJobs);
	let outbox = restoreEffectOutbox(
		item.conversationPlanPendingEffects,
		item.conversationPlanEffects,
	);
	let pendingCardActions = restorePendingCardActions(item.pendingCardActions);
	let messageIds = new Set(transcript.map(entry => entry.id as string));
	if (
		!later && (
			conversationPlan.queue.some(entry => !messageIds.has(entry.messageId))
			|| conversationPlan.analysis.some(entry => !messageIds.has(entry.messageId))
			|| conversationPlanRetries.some(entry => !messageIds.has(entry.messageId))
		)
	) throw new Error("hosted channel has conversation analysis without a source message");
	return {
		version: 1,
		revision: item.revision,
		documentSeq: item.documentSeq,
		...(created ? { creation: created } : {}),
		...(page ? { questionPage: page } : {}),
		...(graph ? { graph } : {}),
		...(builds.length ? { builds } : {}),
		...(execution ? { execution } : {}),
		...(lifecycle ? { lifecycle } : {}),
		...(live ? { live } : {}),
		...(planSources.length ? { planSources } : {}),
		...(planState ? { planState } : {}),
		...(mcpUpdates.length > 0 ? { mcpUpdates } : {}),
		questions: records,
		openQuestions: openQuestions as unknown as Questions.StoredOpen[],
		threads: threads as never[],
		transcript: transcript as unknown as Chat.Chat["entries"],
		...(typeof item.transcriptSeq === "number" ? { transcriptSeq: item.transcriptSeq } : {}),
		conversationPlan,
		...(conversationPlanRetries.length ? { conversationPlanRetries } : {}),
		...(conversationPlanJobs.length ? { conversationPlanJobs } : {}),
		...(outbox.receipts.length ? { conversationPlanEffects: outbox.receipts } : {}),
		...(outbox.pending.length ? { conversationPlanPendingEffects: outbox.pending } : {}),
		...(pendingCardActions.length ? { pendingCardActions } : {}),
		...(item.initiativePaused === true ? { initiativePaused: true } : {}),
		...(typeof item.plannerTitle === "string" ? { plannerTitle: item.plannerTitle } : {}),
		...(item.titleChosen === true ? { titleChosen: true as const } : {}),
	};
}

function restoreConversationPlanRetries(
	value: JsonValue | undefined,
): Array<{ id: string; messageId: string }> {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 4096) {
		throw new Error("hosted channel has invalid conversation analysis retries");
	}
	let seen = new Set<string>();
	return value.map(raw => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			throw new Error("hosted channel has invalid conversation analysis retry");
		}
		let item = raw as Record<string, JsonValue>;
		if (
			Object.keys(item).sort().join(",") !== "id,messageId"
			|| typeof item.id !== "string" || !item.id || item.id.length > 250
			|| typeof item.messageId !== "string" || !item.messageId || item.messageId.length > 200
			|| seen.has(item.id)
		) throw new Error("hosted channel has invalid conversation analysis retry");
		seen.add(item.id);
		return { id: item.id, messageId: item.messageId };
	});
}

function restoreMcpUpdates(value: JsonValue | undefined): McpUpdateRecord[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error("hosted channel has invalid MCP updates");
	let seen = new Set<string>();
	return value.map(entry => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			throw new Error("hosted channel has invalid MCP updates");
		}
		let item = entry as Record<string, JsonValue>;
		let document = item.document;
		if (
			!document
			|| typeof document !== "object"
			|| Array.isArray(document)
			|| typeof item.idempotencyKey !== "string"
			|| !item.idempotencyKey.trim()
			|| seen.has(item.idempotencyKey)
			|| typeof item.fingerprint !== "string"
			|| !item.fingerprint.trim()
			|| typeof item.fromRevision !== "number"
			|| !Number.isSafeInteger(item.fromRevision)
			|| item.fromRevision < 0
			|| !item.client
			|| typeof item.client !== "object"
			|| Array.isArray(item.client)
		) throw new Error("hosted channel has invalid MCP updates");
		seen.add(item.idempotencyKey);
		let client = item.client as Record<string, JsonValue>;
		let recorded = document as Record<string, JsonValue>;
		if (
			typeof client.name !== "string"
			|| !client.name.trim()
			|| typeof client.version !== "string"
			|| !client.version.trim()
			|| typeof recorded.source !== "string"
			|| typeof recorded.revision !== "number"
			|| !Number.isSafeInteger(recorded.revision)
			|| recorded.revision < 0
			|| typeof recorded.title !== "string"
			|| typeof recorded.url !== "string"
			|| (recorded.description !== undefined && typeof recorded.description !== "string")
		) throw new Error("hosted channel has invalid MCP updates");
		return {
			idempotencyKey: item.idempotencyKey,
			fingerprint: item.fingerprint,
			fromRevision: item.fromRevision,
			client: { name: client.name, version: client.version },
			document: {
				source: recorded.source,
				revision: recorded.revision,
				title: recorded.title,
				url: recorded.url,
				...(recorded.description ? { description: recorded.description } : {}),
			},
		};
	});
}

export function sourceHash(source: string): string {
	return `sha256:${createHash("sha256").update(source).digest("hex")}`;
}

/**
 * `target` with its `sourceHash` worked out when first read. A commit tells every document change
 * to readers that take the hash of only some of them (the last of a history window, a summary when
 * it runs), and hashing the whole document on every commit costs more as it grows.
 */
function hashedWhenRead(target: Omit<DocumentTarget, "sourceHash">): DocumentTarget {
	let hash: string | undefined;
	return Object.defineProperty(target, "sourceHash", {
		enumerable: true,
		get: () => hash ??= sourceHash(target.source),
	}) as DocumentTarget;
}

/** Build the complete revision-zero state published with a newly created channel. */
export async function initial(
	source: string,
	creation?: CreationMetadata,
	title?: string,
	page?: QuestionPage,
): Promise<InitialChannel> {
	// A new document has no stored links to spare from the newer URL rules.
	assertIntroducedUrls([], parse(source).children);
	if (
		!validDocumentTitleChange({ type: "root", children: [] }, parse(source))
		|| title !== undefined && !validDocumentTitleText(title)
	) {
		throw new Error("Document title contains control characters or damaged Unicode text");
	}
	let document = await room.create(source);
	if (title !== undefined) room.enableTitle(document, title);
	try {
		let canonical = room.project(document);
		let sidecar: Sidecar = {
			version: 1,
			revision: 0,
			documentSeq: document.seq,
			...(creation ? { creation } : {}),
			...(page ? { questionPage: page } : {}),
			questions: [],
			openQuestions: [],
			threads: [],
			transcript: [],
		};
		return {
			generation: crypto.randomUUID(),
			epoch: document.epoch,
			source: canonical,
			sourceHash: sourceHash(canonical),
			document: Y.encodeStateAsUpdate(document.doc),
			sidecar: JSON.parse(JSON.stringify(sidecar)) as JsonValue,
		};
	} finally {
		document.doc.destroy();
	}
}

/** The pause before a save the database dropped runs again: doubling from 100 ms, up to 2 s. */
const SAVE_RETRY_FIRST_MS = 100;
const SAVE_RETRY_LONGEST_MS = 2_000;

/**
 * Runs `save`, and runs it again each time the database can't be reached or drops the connection,
 * for as long as this process is the writer: a database failover takes it away for seconds to
 * minutes. Storage fences every attempt by the writer lease, so no second process writes through
 * one. `save` is told its attempt, counting from 1.
 */
async function saving<T>(
	durable: Persistence,
	save: (attempt: number) => Promise<T>,
): Promise<T> {
	let pause = SAVE_RETRY_FIRST_MS;
	let started = Date.now();
	for (let attempt = 1;; attempt++) {
		try {
			let saved = await save(attempt);
			if (attempt > 1) {
				console.info(
					`[plan] saved ${durable.channelId} on try ${attempt}, ${
						Date.now() - started
					} ms after the database first dropped it`,
				);
			}
			return saved;
		} catch (err) {
			if (!(err instanceof StorageUnreachable) || !durable.writer?.()) throw err;
			if (attempt === 1) {
				console.warn(
					`[plan] the database dropped a save of ${durable.channelId} (${err.reason}); trying again while this process is the writer`,
				);
			}
			await new Promise(resolve => setTimeout(resolve, pause));
			pause = Math.min(pause * 2, SAVE_RETRY_LONGEST_MS);
			if (!durable.writer()) throw err;
		}
	}
}

/**
 * Whether a save that ran again found its own first attempt committed, its answer lost with the
 * connection: storage answers `repeated`, at the revision after the one this save expected. A
 * repeat at any other revision is an operation committed before this save began.
 */
function landedEarlier(
	durable: Persistence,
	result: { repeated: boolean; revision: number },
	retried: boolean,
): boolean {
	return retried && result.repeated && result.revision === durable.revision + 1;
}

/**
 * When a document is checkpointed while it is edited. Its journal already holds every update it
 * acknowledged, so a checkpoint only bounds what an opening replays; and each one writes the whole
 * document again (its source, Yjs state and sidecar). So it waits for edits to pause, or for the
 * journal to grow old or long, instead of following every batch twice a second while people type.
 */
export const CHECKPOINT_IDLE_MS = 2_000;
export const CHECKPOINT_MAX_AGE_MS = 30_000;
export const CHECKPOINT_MAX_UPDATES = 100;

/**
 * How long after a commit its document is checkpointed: `journal` updates follow the stored
 * checkpoint, the first of them `age` ms ago.
 */
export function checkpointDelay(journal: number, age: number): number {
	if (journal >= CHECKPOINT_MAX_UPDATES) return 0;
	return Math.max(0, Math.min(CHECKPOINT_IDLE_MS, CHECKPOINT_MAX_AGE_MS - age));
}

/** `changed`: the commit added to the journal; one that didn't never puts off a checkpoint. */
function scheduleCheckpoint(plan: Plan, changed = true): void {
	let durable = plan.persistence;
	if (durable.discarded || durable.closing || !changed && durable.checkpointTimer) return;
	let now = performance.now();
	durable.uncheckpointedSince ??= now;
	if (durable.checkpointTimer) clearTimeout(durable.checkpointTimer);
	durable.checkpointTimer = setTimeout(() => {
		durable.checkpointTimer = undefined;
		let checkpoint = () =>
			checkpointIfStale(plan).catch(err => {
				if (err instanceof ChannelMissing || err instanceof ChannelEpochChanged) return;
				throw err;
			});
		plan.flushing = plan.flushing.then(checkpoint, checkpoint);
	}, checkpointDelay(durable.sequence - durable.journalFrom, now - durable.uncheckpointedSince));
}

/** `sidecar` as committed with typing's `anchors`: those threads, by id, and the counters. */
function anchoredSidecar(
	sidecar: JsonValue,
	anchors: NonNullable<Captured["anchors"]>,
): JsonValue {
	let whole = sidecar as Record<string, JsonValue>;
	let placed = new Map(anchors.threads.map(thread => [(thread as { id: string }).id, thread]));
	return {
		...whole,
		threads: (whole.threads as JsonValue[]).map(thread =>
			placed.get((thread as { id: string }).id) ?? thread
		),
		revision: anchors.revision,
		documentSeq: anchors.documentSeq,
	};
}

type DiscardReason = ChannelArchived | ChannelMissing | ChannelEpochChanged;

function isDiscardReason(err: unknown): err is DiscardReason {
	return err instanceof ChannelArchived
		|| err instanceof ChannelMissing
		|| err instanceof ChannelEpochChanged;
}

/**
 * Refusals scoped to one document's state where storage wrote nothing and the writer lease and
 * other documents remain healthy: never escalate into a writer-wide fatal step-down.
 */
function isPerDocumentRefusal(err: unknown): boolean {
	return err instanceof ResearchProjectionConflict
		|| err instanceof StandingEnded
		|| isDiscardReason(err);
}

/** Release live Yjs, presence, and question resources at most once. */
function destroyResources(plan: Plan): void {
	let persistence = plan.persistence;
	if (persistence?.destroyed) return;
	if (persistence) persistence.destroyed = true;
	try {
		Questions.shutdown(plan.questions);
	} finally {
		try {
			presence.destroy(plan.presence);
		} finally {
			plan.document.doc.destroy();
		}
	}
}

/**
 * Drop a document's live in-memory state after storage refused a write as archived, missing, or
 * stale-epoch, without saving, flushing, or checkpointing it, and mark it so later save/close paths
 * skip it.
 */
function discardPlan(plan: Plan, reason: DiscardReason): void {
	let persistence = plan.persistence;
	if (persistence.discarded) return;
	persistence.discarded = reason;
	persistence.closing = true;
	if (plan.timer) clearTimeout(plan.timer);
	plan.timer = undefined;
	clearInterval(plan.attention);
	plan.attention = undefined;
	if (persistence.checkpointTimer) clearTimeout(persistence.checkpointTimer);
	persistence.checkpointTimer = undefined;
	persistence.changes?.stop();
	let committing = plan.committing;
	plan.committing = undefined;
	// Queued updates never reached storage: drop them without failing or resetting their senders
	// so unaffected editors keep their unacknowledged outbox across reconnect.
	plan.queue = [];
	let refusedSockets = new Set<Socket>();
	if (committing && committing.length > 0) {
		let message = reason instanceof ChannelArchived
			? "document is archived"
			: "document is unavailable";
		for (let item of committing) {
			refusedSockets.add(item.ws);
			fail(item.ws, item.rid, message);
		}
	}
	try {
		persistence.onDiscard?.(plan.id, reason, refusedSockets);
	} finally {
		destroyResources(plan);
	}
}

/** Whether this plan's live state was discarded after a per-document refusal. */
export function discarded(plan: Plan): boolean {
	return plan.persistence.discarded !== undefined;
}

/**
 * Adopt a collaboration epoch rotated atomically in storage (such as across archive or restore)
 * onto an open plan and reset connected clients so stale optimistic outboxes are dropped.
 */
export function adoptEpoch(plan: Plan, epoch: string): void {
	if (plan.persistence.discarded || plan.document.epoch === epoch) return;
	if (plan.queue.length > 0) {
		plan.queue = plan.queue.filter(item => item.epoch === epoch);
	}
	plan.document.epoch = epoch;
	plan.persistence.committedEpoch = epoch;
	broadcast(plan.server, plan.id, {
		kind: "plan:reset",
		ts: 0,
		epoch,
		reason: "rebuilt",
	});
}

/**
 * Reconcile an open plan's collaboration epoch against storage after an archive or restore
 * transition, including a no-op retry (`changed: false`) or a post-commit reply loss.
 */
export async function syncEpoch(plan: Plan, now: Date, rotated?: string): Promise<void> {
	if (plan.persistence.discarded) return;
	let epoch = rotated;
	if (!epoch) {
		let stored = await plan.persistence.storage.collaboration.load(plan.id, now, true);
		epoch = stored?.snapshot?.epoch ?? stored?.updates.at(-1)?.epoch;
	}
	if (epoch) adoptEpoch(plan, epoch);
}

async function commitHosted(
	plan: Plan,
	update: Uint8Array | undefined,
	operationId: string,
	captured: Captured,
	allowArchived = false,
	researchProjections: ResearchProjectionChange[] = [],
	notifyDocumentPersisted = true,
	/** Whose standing the commit rests on (`CommitChannel.standing`). */
	standing?: CommitStanding,
): Promise<void> {
	let durable = plan.persistence;
	if (durable.discarded) throw durable.discarded;
	if (
		!update && captured.sidecarText === durable.lastSidecar
		&& (captured.title === undefined || captured.title === durable.committedTitle)
	) {
		scheduleCheckpoint(plan, false);
		return;
	}
	try {
		let previousSource = durable.committedSource;
		let sourceChanged = captured.source !== previousSource;
		let wasInSync = durable.committedSource === plan.live?.baseSource;
		let anchors = captured.anchors;
		let openCards = anchors ? undefined : sidecarOpenCards(captured.sidecar);
		// What the commit stores of the sidecar: typing's threads and counters, or the whole of it.
		let stored = anchors ? { anchors } : {
			sidecar: captured.sidecar,
			...(captured.transcriptKept ? { transcriptKept: true as const } : {}),
			openCards: openCards!,
		};
		let retried = false;
		// Each attempt sends the same save: the same operation, at the same time.
		let now = new Date();
		let result = await saving(durable, attempt => {
			retried = attempt > 1;
			return durable.storage.collaboration.commit({
				channelId: durable.channelId,
				lease: durable.lease(),
				expectedRevision: durable.revision,
				operationId,
				epoch: captured.epoch,
				...(!allowArchived && captured.title !== undefined ? { title: captured.title } : {}),
				...(update ? { update } : {}),
				...stored,
				...(captured.finalizeTitleReceipt ? { finalizeTitleReceipt: true } : {}),
				events: [],
				now,
				...(researchProjections.length > 0 ? { researchProjections } : {}),
				...(allowArchived ? { allowArchived: true } : {}),
				...(standing ? { standing } : {}),
			});
		});
		let landed = landedEarlier(durable, result, retried);
		// A save that landed with its answer lost finalized its receipt with the title it committed, which
		// storage names again; a repeat answers no sidecar, so the receipt is finalized here the same way.
		let sidecar =
			landed && captured.finalizeTitleReceipt && result.sidecar === undefined && result.channel
				? finalizeTitleReceipt(captured.sidecar, result.channel)
				: result.sidecar;
		if (!result.repeated || landed) {
			durable.revision = result.revision;
			durable.sequence = result.sequence;
		}
		if (result.repeated && !landed && (anchors || captured.sidecarText !== durable.lastSidecar)) {
			let stateOperation = `state:${crypto.randomUUID()}`;
			let stateNow = new Date();
			let stateResult = await saving(durable, () =>
				durable.storage.collaboration.commit({
					channelId: durable.channelId,
					lease: durable.lease(),
					expectedRevision: durable.revision,
					operationId: stateOperation,
					epoch: captured.epoch,
					...(!allowArchived && captured.title !== undefined ? { title: captured.title } : {}),
					...stored,
					events: [],
					now: stateNow,
					...(allowArchived ? { allowArchived: true } : {}),
					...(standing ? { standing } : {}),
				}));
			durable.revision = stateResult.revision;
			durable.sequence = stateResult.sequence;
			result = { ...result, threadsCurrent: stateResult.threadsCurrent };
		}
		if (sidecar !== undefined) {
			captured.sidecar = sidecar;
			captured.sidecarText = keyOf(sidecar);
			captured.chat = chatOf(sidecar);
		}
		if (anchors) durable.committedSidecar = anchoredSidecar(durable.committedSidecar, anchors);
		else {
			durable.lastSidecar = captured.sidecarText;
			durable.storedChat = captured.chat;
		}
		// Only where storage says the threads it keeps beside the sidecar are true may typing write them alone.
		durable.anchored = result.threadsCurrent ? captured.anchored : undefined;
		// Sidecar-only commits (update === undefined) write no document update to storage, so they
		// must never advance durable.committed or durable.committedSource from uncommitted live edits.
		if (update) {
			durable.committedEpoch = captured.epoch;
			durable.committedSource = captured.source;
			if (captured.document) {
				durable.committed = { base: captured.document, since: [], vector: captured.vector };
			} else {
				if (captured.changed) durable.committed.since.push(captured.changed);
				// As it was sent, too: what of it waits in the document for an earlier change it builds on
				// is in no change the document reports until that change comes.
				durable.committed.since.push(update);
				durable.committed.vector = captured.vector;
			}
			dropTaken(durable, captured.taken);
		}
		if (!anchors) durable.committedSidecar = captured.sidecar;
		if (result.channel) durable.channel = result.channel;
		if (result.channel && result.channel.title !== durable.committedTitle) {
			durable.committedTitle = result.channel.title;
			durable.pendingChannel = result.channel;
		}
		if (openCards) announceUnanswered(plan, openCards);
		// A living document's sync status flips only here, between rebuilds.
		if (plan.live && wasInSync !== (captured.source === plan.live.baseSource)) {
			announceImplementation(plan);
		}
		if (update && sourceChanged && notifyDocumentPersisted && durable.onDocumentPersisted) {
			try {
				// A change nobody says was theirs is nobody's: never guessed from a turn running meanwhile.
				let cause = durable.editor ?? durable.author ?? durable.cause ?? null;
				durable.onDocumentPersisted(hashedWhenRead({
					channelId: durable.channelId,
					revision: captured.revision,
					source: captured.source,
					...(durable.editor ? { editor: durable.editor, previousSource } : {}),
					...(durable.editor ?? durable.author
						? { author: durable.editor ?? durable.author }
						: {}),
					...(durable.newSession ? { newSession: true } : {}),
					cause,
				}));
			} catch (err) {
				console.warn(`[plan] could not schedule derived work for ${durable.channelId}:`, err);
			}
		}
		scheduleCheckpoint(plan);
	} catch (err) {
		// Refused for this document alone, nothing written: drop its live state on archived/missing/epoch-changed
		// so refused edits never linger or reach a later checkpoint, while keeping the writer up.
		if (isDiscardReason(err)) {
			discardPlan(plan, err);
		} else if (!isPerDocumentRefusal(err)) {
			durable.fatal(err);
		}
		throw err;
	}
}

function announceTitle(plan: Plan): void {
	let durable = plan.persistence;
	let channel = durable.pendingChannel;
	if (!channel) return;
	durable.pendingChannel = undefined;
	try {
		durable.onChannelRenamed?.(channel);
	} catch (error) {
		console.warn(`[plan] could not announce title for ${plan.id}:`, error);
	}
}

type UnansweredCounts = {
	channelId: string;
	repositoryId: string;
	unanswered: number;
	revision: number;
};

let repositoryAnnouncements = new Map<string, Promise<void>>();

/**
 * Each frame carries a repository total read when its turn comes, so frames for one
 * repository must be read and sent one at a time to never let an older total arrive last.
 */
function inRepositoryOrder(repositoryId: string, send: () => Promise<void>): Promise<void> {
	let sent = (repositoryAnnouncements.get(repositoryId) ?? Promise.resolve()).then(send);
	let settled = sent.catch(() => {});
	repositoryAnnouncements.set(repositoryId, settled);
	void settled.then(() => {
		if (repositoryAnnouncements.get(repositoryId) === settled) {
			repositoryAnnouncements.delete(repositoryId);
		}
	});
	return sent;
}

async function unansweredFrame(
	storage: StorageAdapter,
	counts: UnansweredCounts,
): Promise<Sidebar.Decisions> {
	let repositoryUnanswered = await storage.channels.unansweredDecisions(counts.repositoryId);
	return { kind: "sidebar:decisions", ts: 0, ...counts, repositoryUnanswered };
}

function announceCounts(
	server: Server<SocketData>,
	storage: StorageAdapter,
	counts: UnansweredCounts,
): Promise<void> {
	return inRepositoryOrder(counts.repositoryId, async () => {
		broadcastRepository(server, counts.repositoryId, await unansweredFrame(storage, counts));
	}).catch(err => {
		console.warn(`[plan] could not announce decision counts for ${counts.channelId}:`, err);
	});
}

function announceUnanswered(plan: Plan, openCards: OpenCard[]): void {
	let durable = plan.persistence;
	announceOpenCards(plan, openCards);
	let unanswered = sidecarUnansweredDecisions(durable.committedSidecar);
	if (unanswered === durable.committedUnanswered) return;
	durable.committedUnanswered = unanswered;
	void announceCounts(plan.server, durable.storage, {
		channelId: durable.channelId,
		repositoryId: durable.repositoryId,
		unanswered,
		revision: durable.revision,
	});
}

/**
 * Tell every sidebar watching the repository that the document's open cards changed, whenever
 * the summary storage now holds differs from the last one announced: a card answered while
 * another opens leaves the unanswered count as it was, but not the cards.
 */
function announceOpenCards(plan: Plan, openCards: OpenCard[]): void {
	let durable = plan.persistence;
	let cards = JSON.stringify(openCards);
	if (cards === durable.committedOpenCards) return;
	durable.committedOpenCards = cards;
	let frame: Sidebar.Cards = {
		kind: "sidebar:cards",
		ts: 0,
		repositoryId: durable.repositoryId,
		channelId: durable.channelId,
		revision: durable.revision,
	};
	void inRepositoryOrder(durable.repositoryId, async () => {
		broadcastRepository(plan.server, durable.repositoryId, frame);
	}).catch(err => {
		console.warn(`[plan] could not announce open decisions for ${durable.channelId}:`, err);
	});
}

/** Refresh every sidebar in the repository after a document leaves or rejoins its active catalogue. */
export function announceCatalogueUnanswered(
	server: Server<SocketData>,
	storage: StorageAdapter,
	channel: ChannelRecord,
): Promise<void> {
	return announceCounts(server, storage, {
		channelId: channel.id,
		repositoryId: channel.repositoryId,
		unanswered: channel.unansweredDecisions,
		revision: channel.revision,
	});
}

/** Refresh every sidebar watching the repository after a document leaves its catalogue for good. */
export function announceDeletedUnanswered(
	server: Server<SocketData>,
	storage: StorageAdapter,
	channel: ChannelRecord,
): Promise<void> {
	return announceCounts(server, storage, {
		channelId: channel.id,
		repositoryId: channel.repositoryId,
		unanswered: 0,
		revision: channel.revision,
	});
}

/** Reconcile a watching socket with counts it missed, ordered with the repository's frames. */
export function tellRepositoryUnanswered(
	storage: StorageAdapter,
	ws: Pick<Socket, "send">,
	repositoryId: string,
	channelIds: string[],
	watching: () => boolean,
): Promise<void> {
	return inRepositoryOrder(repositoryId, async () => {
		if (!watching()) return;
		let [documents, repositoryUnanswered] = await Promise.all([
			storage.channels.unansweredDecisionCounts(repositoryId, channelIds),
			storage.channels.unansweredDecisions(repositoryId),
		]);
		if (!watching()) return;
		tell(ws, {
			kind: "sidebar:snapshot",
			ts: 0,
			repositoryId,
			repositoryUnanswered,
			documents: documents.map(document => ({
				channelId: document.channelId,
				unanswered: document.unansweredDecisions,
				revision: document.revision,
			})),
		});
	});
}

/**
 * The committed document's Yjs state, written out once from its last state and the updates committed
 * since, and kept so until the next commit adds to it: what a checkpoint stores and a refused batch
 * is rebuilt from. Written out from a document of its own, so what the updates deleted is let go.
 */
function committedDocument(durable: Persistence): Uint8Array {
	let { base, since } = durable.committed;
	if (since.length === 0) return base;
	let doc = new Y.Doc();
	try {
		Y.applyUpdate(doc, Y.mergeUpdates([base, ...since]));
		durable.committed = {
			base: Y.encodeStateAsUpdate(doc),
			since: [],
			vector: durable.committed.vector,
		};
	} finally {
		doc.destroy();
	}
	return durable.committed.base;
}

/** A checkpoint of what is committed, unless this process already wrote one of exactly that. */
async function checkpointIfStale(plan: Plan): Promise<void> {
	let { checkpointed, revision, sequence } = plan.persistence;
	if (checkpointed?.revision === revision && checkpointed.sequence === sequence) {
		plan.persistence.uncheckpointedSince = undefined;
		return;
	}
	await checkpointHosted(plan);
}

async function checkpointHosted(plan: Plan): Promise<void> {
	let durable = plan.persistence;
	if (durable.discarded) return;
	let written = { revision: durable.revision, sequence: durable.sequence };
	// Each attempt writes the same checkpoint.
	let generation = crypto.randomUUID();
	let createdAt = new Date();
	try {
		await saving(durable, () =>
			durable.storage.collaboration.checkpoint({
				channelId: durable.channelId,
				lease: durable.lease(),
				expectedRevision: durable.revision,
				generation,
				revision: durable.revision,
				throughSequence: durable.sequence,
				epoch: durable.committedEpoch,
				source: durable.committedSource,
				sourceHash: sourceHash(durable.committedSource),
				document: committedDocument(durable),
				sidecar: durable.committedSidecar,
				createdAt,
			}));
		durable.checkpointed = written;
		durable.journalFrom = written.sequence;
		if (durable.sequence === written.sequence) durable.uncheckpointedSince = undefined;
		plan.document.checkpoint = new Uint8Array(committedDocument(durable));
	} catch (err) {
		if (err instanceof ChannelMissing || err instanceof ChannelEpochChanged) {
			discardPlan(plan, err);
		} else {
			durable.fatal(err);
		}
		throw err;
	}
}

async function replaceHosted(plan: Plan, operationId: string, captured: Captured): Promise<void> {
	let durable = plan.persistence;
	if (durable.discarded) throw durable.discarded;
	let document = captured.document;
	if (!document) throw new Error("a replacement stores the whole document: capture it whole");
	try {
		let openCards = sidecarOpenCards(captured.sidecar);
		let retried = false;
		// Each attempt sends the same replacement.
		let generation = crypto.randomUUID();
		let now = new Date();
		let result = await saving(durable, attempt => {
			retried = attempt > 1;
			return durable.storage.collaboration.replace({
				channelId: durable.channelId,
				lease: durable.lease(),
				expectedRevision: durable.revision,
				operationId,
				generation,
				epoch: captured.epoch,
				...(captured.title !== undefined ? { title: captured.title } : {}),
				source: captured.source,
				sourceHash: sourceHash(captured.source),
				document,
				sidecar: captured.sidecar,
				openCards,
				now,
			});
		});
		if (!result.repeated || landedEarlier(durable, result, retried)) {
			durable.revision = result.revision;
			durable.sequence = result.sequence;
		}
		if (result.sidecar !== undefined) {
			captured.sidecar = result.sidecar;
			captured.sidecarText = keyOf(result.sidecar);
			captured.chat = chatOf(result.sidecar);
		}
		durable.lastSidecar = captured.sidecarText;
		durable.storedChat = captured.chat;
		durable.committedEpoch = captured.epoch;
		durable.committedSource = captured.source;
		durable.committed = { base: document, since: [], vector: captured.vector };
		dropTaken(durable, captured.taken);
		durable.anchored = result.threadsCurrent ? captured.anchored : undefined;
		durable.committedSidecar = captured.sidecar;
		if (result.channel) durable.channel = result.channel;
		if (result.channel && result.channel.title !== durable.committedTitle) {
			durable.committedTitle = result.channel.title;
			durable.pendingChannel = result.channel;
		}
		announceUnanswered(plan, openCards);
		plan.document.checkpoint = new Uint8Array(document);
		// The replacement is stored whole, so nothing before it is left to replay.
		durable.journalFrom = durable.sequence;
		durable.uncheckpointedSince = undefined;
		if (durable.checkpointTimer) clearTimeout(durable.checkpointTimer);
		durable.checkpointTimer = undefined;
	} catch (err) {
		if (isDiscardReason(err)) {
			discardPlan(plan, err);
		} else {
			durable.fatal(err);
		}
		throw err;
	}
}

/**
 * Persist a sidecar-only state transition. `chat` is read when the commit runs
 * and stored in place of the live transcript and run cards, so a change can be
 * saved before it becomes visible in shared chat state.
 */
export function persist(plan: Plan, chat?: () => ChatView): Promise<void> {
	let commit = () => {
		if (plan.persistence.discarded) return Promise.reject(plan.persistence.discarded);
		return commitHosted(plan, undefined, `state:${crypto.randomUUID()}`, capture(plan, chat?.()));
	};
	// Not mapped to void: a second step here would move every save a tick later.
	let pending = plan.flushing.then(commit, commit) as Promise<unknown> as Promise<void>;
	plan.flushing = pending;
	return pending;
}

/** Reserve the same queue used by client batches for one complete server operation. */
export function exclusive<T>(plan: Plan, action: () => Promise<T>): Promise<T> {
	let operation = plan.flushing.then(action, action);
	plan.flushing = operation.then(() => {}, () => {});
	return operation;
}

/** Read one canonical document target in the same queue as live mutations. */
export function readCurrentDocument(plan: Plan): Promise<DocumentTarget> {
	return exclusive(plan, async () => {
		let current = source(plan);
		return {
			channelId: plan.id,
			revision: plan.revision,
			source: current,
			sourceHash: sourceHash(current),
		};
	});
}

/** Drain mutations already admitted before a claim closes the plan to new work. */
export async function drain(plan: Plan): Promise<void> {
	if (plan.timer) clearTimeout(plan.timer);
	plan.timer = undefined;
	let pending = () => commit(plan);
	plan.flushing = plan.flushing.then(pending, pending);
	await plan.flushing;
}

/**
 * Commit what is admitted and checkpoint it, while the document stays open and in use. A
 * restart does this for every document before it stops serving, so what is left to write when
 * the last of them closes is little.
 */
export async function settle(plan: Plan): Promise<void> {
	await drain(plan);
	let checkpoint = () => checkpointIfStale(plan);
	plan.flushing = plan.flushing.then(checkpoint, checkpoint);
	await plan.flushing;
}

/** One gate for every path that can mutate a plan during implementation. */
export function implementationActive(plan: Plan): boolean {
	return plan.claiming || !!plan.execution || plan.builds.some(locksEditing);
}

/** Sidecar-only commit for a caller already holding `exclusive`. */
/**
 * Saves the plan's state. With `standing`, only while that person may still have asked for what it
 * records: refused with `StandingEnded`, writing nothing, once they were signed out everywhere since.
 */
export function persistExclusive(
	plan: Plan,
	allowArchived = false,
	standing?: CommitStanding,
): Promise<void> {
	if (plan.persistence.discarded) return Promise.reject(plan.persistence.discarded);
	return commitHosted(
		plan,
		undefined,
		`state:${crypto.randomUUID()}`,
		capture(plan),
		allowArchived,
		[],
		true,
		standing,
	).then(() => {});
}

type RestoredHosted = {
	document: Document;
	/** Canonical MDX of `document` as restored, after its last journal update. */
	source: string;
	needsInitialCheckpoint: boolean;
	sidecar: Sidecar;
	/** Exact saved sidecar, before interrupted jobs are normalized in memory. */
	persistedSidecar: JsonValue;
	/** The Chat storage holds, where the sidecar holds it: undefined while its rows are still read. */
	storedChat: ChatPart | undefined;
	interruptedJobs: boolean;
};

/** Prepare the sidecar half of one atomic claim for a plan that is not live. */
export function claimStored(
	loaded: StoredChannel,
	input: ClaimInput,
): { result: ClaimResult; sidecar?: JsonValue } {
	let pristine = loaded.channel.revision === 0 && loaded.latestSequence === 0 && !loaded.snapshot;
	let sidecar = restoredState(
		loaded.sidecar === null && loaded.snapshot && loaded.channel.revision === 0
			? loaded.snapshot.sidecar
			: loaded.sidecar,
		pristine,
		{ channelId: loaded.channel.id, repositoryId: loaded.channel.repositoryId },
	);
	let version = sidecar.graph?.versions.at(-1);
	let eligibility = version
		&& claimEligibility(sidecar.lifecycle ?? { history: [] }, version, input.run.id);
	if (eligibility && !eligibility.ok) {
		return { result: { kind: "refused", reason: eligibility.reason } };
	}
	let result = claim({
		graph: sidecar.graph,
		revision: sidecar.revision,
		execution: sidecar.execution,
	}, input);
	if (result.kind !== "started") return { result };
	return {
		result,
		sidecar: JSON.parse(JSON.stringify({
			...sidecar,
			graph: result.graph,
			execution: result.run,
		})) as JsonValue,
	};
}

/** Prepare one atomic lifecycle sidecar change for a plan that is not live. */
export function lifecycleStored(
	loaded: StoredChannel,
	input: LifecycleInput,
): { result: LifecycleResult; sidecar?: JsonValue } {
	let pristine = loaded.channel.revision === 0 && loaded.latestSequence === 0 && !loaded.snapshot;
	let sidecar = restoredState(
		loaded.sidecar === null && loaded.snapshot && loaded.channel.revision === 0
			? loaded.snapshot.sidecar
			: loaded.sidecar,
		pristine,
		{ channelId: loaded.channel.id, repositoryId: loaded.channel.repositoryId },
	);
	if (!sidecar.graph) return { result: { kind: "refused", reason: "inactive" } };
	let result = transition({
		graph: sidecar.graph,
		execution: sidecar.execution,
		lifecycle: sidecar.lifecycle ?? { history: [] },
	}, input);
	if (result.kind !== "accepted") return { result };
	let { graph: _graph, execution: _execution, lifecycle: _lifecycle, ...rest } = sidecar;
	return {
		result,
		sidecar: JSON.parse(JSON.stringify({
			...rest,
			graph: result.state.graph,
			...(result.state.execution ? { execution: result.state.execution } : {}),
			lifecycle: result.state.lifecycle,
		})) as JsonValue,
	};
}

async function restoreHosted(id: string, loaded: StoredChannel): Promise<RestoredHosted> {
	let document: Document;
	let source: string;
	let needsInitialCheckpoint = false;
	let pristine = loaded.channel.revision === 0
		&& loaded.latestSequence === 0
		&& !loaded.snapshot;
	let persistedSidecar = loaded.sidecar === null && loaded.snapshot
			&& loaded.channel.revision === 0
		? loaded.snapshot.sidecar
		: loaded.sidecar;
	// What storage holds of Chat, before restoring it changes anything in place.
	let storedChat = loaded.transcriptRows ? undefined : chatOf(persistedSidecar);
	let sidecar = restoredState(
		persistedSidecar,
		pristine,
		{ channelId: loaded.channel.id, repositoryId: loaded.channel.repositoryId },
		!!loaded.transcriptRows,
	);
	let persistedJobs = persistedSidecar && typeof persistedSidecar === "object"
			&& !Array.isArray(persistedSidecar)
		? (persistedSidecar as Record<string, JsonValue>).conversationPlanJobs
		: undefined;
	let interruptedJobs = Array.isArray(persistedJobs)
		&& persistedJobs.some(job => (job as { status: string }).status === "running");
	if (loaded.snapshot) {
		if (
			loaded.snapshot.revision > loaded.channel.revision
			|| loaded.snapshot.throughSequence > loaded.latestSequence
		) throw new Error(`channel ${id} has an invalid checkpoint position`);
		let previous = loaded.snapshot.throughSequence;
		for (let update of loaded.updates) {
			if (
				update.sequence <= previous
				|| update.sequence > loaded.latestSequence
				|| update.revision > loaded.channel.revision
				|| update.epoch !== loaded.snapshot.epoch
			) throw new Error(`channel ${id} has an invalid update journal`);
			previous = update.sequence;
		}
		if (sourceHash(loaded.snapshot.source) !== loaded.snapshot.sourceHash) {
			throw new Error(`channel ${id} has a corrupt source hash`);
		}
		({ document, source } = await room.restoreProjected(
			loaded.snapshot.epoch,
			loaded.snapshot.document,
			loaded.snapshot.source,
			loaded.updates.map(update => ({ epoch: update.epoch, update: update.update })),
		));
	} else {
		if (loaded.updates.length > 0) {
			throw new Error(`channel ${id} has updates without a checkpoint`);
		}
		document = await room.create();
		source = room.project(document);
		needsInitialCheckpoint = true;
	}
	document.seq = sidecar.documentSeq;
	return {
		document,
		source,
		needsInitialCheckpoint,
		sidecar,
		persistedSidecar,
		storedChat,
		interruptedJobs,
	};
}

/** Project a closed channel without attaching it to the live room registry. */
export async function readStored(
	loaded: StoredChannel,
): Promise<{
	source: string;
	revision: number;
	builds?: BuildRequest[];
	creation?: CreationMetadata;
	graph?: Graph;
	execution?: Run;
	lifecycle?: Lifecycle;
	records?: Questions.Record[];
	openQuestions?: Questions.StoredOpen[];
	conversationPlan?: ConversationPlan.State;
	planSources?: PlanSource[];
	planState?: PlanState;
}> {
	let restored = await restoreHosted(loaded.channel.id, loaded);
	try {
		Questions.shutdown(Questions.restore(restored.sidecar.openQuestions));
		return {
			source: restored.source,
			revision: restored.sidecar.revision,
			...(restored.sidecar.questions.length > 0 ? { records: restored.sidecar.questions } : {}),
			...(restored.sidecar.openQuestions.length > 0
				? { openQuestions: restored.sidecar.openQuestions }
				: {}),
			...(restored.sidecar.conversationPlan
					&& (restored.sidecar.conversationPlan.threads.length > 0
						|| restored.sidecar.conversationPlan.events.length > 0)
				? { conversationPlan: restored.sidecar.conversationPlan }
				: {}),
			...(restored.sidecar.creation ? { creation: restored.sidecar.creation } : {}),
			...(restored.sidecar.graph ? { graph: restored.sidecar.graph } : {}),
			...(restored.sidecar.builds ? { builds: restored.sidecar.builds } : {}),
			...(restored.sidecar.execution ? { execution: restored.sidecar.execution } : {}),
			...(restored.sidecar.lifecycle ? { lifecycle: restored.sidecar.lifecycle } : {}),
			...(restored.sidecar.planSources ? { planSources: restored.sidecar.planSources } : {}),
			...(restored.sidecar.planState ? { planState: restored.sidecar.planState } : {}),
		};
	} finally {
		restored.document.doc.destroy();
	}
}

export type StoredDecisions = Pick<
	Plan,
	| "records"
	| "questions"
	| "document"
	| "conversationPlan"
	| "conversationPlanJobs"
	| "conversationPlanPendingEffects"
>;

/**
 * A closed channel's decisions as a live room would hold them (records, drafts, document and
 * conversation state), restored without attaching it to the live room registry. `close` frees it.
 */
export async function restoreStoredDecisions(
	loaded: StoredChannel,
): Promise<{ state: StoredDecisions; close(): void }> {
	let restored = await restoreHosted(loaded.channel.id, loaded);
	let questions = Questions.restore(restored.sidecar.openQuestions);
	let sidecar = restored.sidecar;
	return {
		state: {
			records: new Map(
				sidecar.questions.map(record => [record.id, Questions.normalizeRecord(record)]),
			),
			questions,
			document: restored.document,
			conversationPlan: sidecar.conversationPlan ?? restoreConversationPlan(undefined),
			conversationPlanJobs: sidecar.conversationPlanJobs ?? [],
			conversationPlanPendingEffects: sidecar.conversationPlanPendingEffects ?? [],
		},
		close() {
			Questions.shutdown(questions);
			restored.document.doc.destroy();
		},
	};
}

/** Read a closed channel's decisions as a live room would hold them, then free them. */
export async function readStoredDecisions<T>(
	loaded: StoredChannel,
	read: (state: StoredDecisions) => T,
): Promise<T> {
	let restored = await restoreStoredDecisions(loaded);
	try {
		return read(restored.state);
	} finally {
		restored.close();
	}
}

export type OpeningTitle = {
	/** Title mode is on: the document's H1 is its title from now on. */
	titled: boolean;
	/** What turning title mode on changed in the document, if anything. */
	normalized?: room.Mutation;
	/** Opening writes the document back with its title settled, before anyone is served. */
	rewrite: boolean;
	/** That write changes the document's MDX, so it is a new revision. */
	revised: boolean;
};

/**
 * Turn title mode on where it applies to a document being opened, and say whether opening must
 * write it back. `source` is the document's canonical MDX as restored. It is parsed at most once,
 * and only when the answer depends on it: an archived document, or one an implementation holds,
 * keeps title mode only if its title is already the channel's; an active one gets title mode
 * anyway, and is written back if that changed it or its title is not the channel's.
 */
export function openingTitle(
	document: Document,
	source: string,
	channel: { titles: boolean; title: string; active: boolean },
): OpeningTitle {
	// `source` is the document's projection: its title is read from the editor, without parsing it.
	let title = () => displayTitle(room.titleText(document) ?? "");
	let titled = channel.titles
		&& (channel.active
			|| title() === channel.title
				&& serialize(normalizeDocumentTitleTree(parse(source), channel.title)) === source);
	let normalized = titled ? room.enableTitle(document, channel.title) : undefined;
	// Nothing changed when title mode found nothing to normalize, so `source` is still the document.
	let rewrite = titled && channel.active && (!!normalized || title() !== channel.title);
	let revised = rewrite && !!normalized && normalized.source !== source;
	return { titled, ...(normalized ? { normalized } : {}), rewrite, revised };
}

/** Restore one durable channel into its authoritative in-memory document. */
/**
 * A channel's stored state with its whole sidecar, its Chat transcript included: from the
 * transcript's own rows where they are current (`chat_entries`), and from the sidecar's copy where
 * an earlier release wrote past them. Every reader of a stored document reads it so.
 */
export async function loadStored(
	storage: Pick<StorageAdapter, "collaboration">,
	id: string,
	now: Date,
): Promise<StoredChannel | undefined> {
	for (let attempt = 0; attempt < 2; attempt++) {
		let loaded = await storage.collaboration.load(id, now, true);
		if (!loaded?.transcriptRows) return loaded;
		let transcript = await storage.collaboration.transcript(id, loaded.channel.revision);
		if (transcript) return withTranscript(loaded, transcript);
	}
	// Written again between its two reads, twice over: read whole, in one.
	return storage.collaboration.load(id, now);
}

function withTranscript(loaded: StoredChannel, transcript: JsonValue[]): StoredChannel {
	let { transcriptRows: _rows, ...rest } = loaded;
	return { ...rest, sidecar: { ...loaded.sidecar as Record<string, JsonValue>, transcript } };
}

function hasInterruptedJobs(persistedSidecar: JsonValue): boolean {
	let persistedJobs = persistedSidecar && typeof persistedSidecar === "object"
			&& !Array.isArray(persistedSidecar)
		? (persistedSidecar as Record<string, JsonValue>).conversationPlanJobs
		: undefined;
	return Array.isArray(persistedJobs)
		&& persistedJobs.some(job => (job as { status: string }).status === "running");
}

function applyTranscriptDelta(
	previous: ReadonlyMap<string, TranscriptEntryRow>,
	delta: TranscriptDelta,
): { map: Map<string, TranscriptEntryRow>; entries: JsonValue[] } | undefined {
	let changed = new Map(delta.changed.map(row => [row.id, row]));
	let map = new Map<string, TranscriptEntryRow>();
	let entries: JsonValue[] = [];
	for (let [ord, entryId] of delta.orderedIds.entries()) {
		let row = changed.get(entryId) ?? previous.get(entryId);
		if (!row) return undefined;
		// Keep the raw stored row in `map` separate from `entries`, which `restoredState` mutates
		// in place when merging saved Chat pointers.
		map.set(entryId, { id: entryId, ord, digest: row.digest, entry: structuredClone(row.entry) });
		entries.push(structuredClone(row.entry));
	}
	return { map, entries };
}

function digestsOf(map: ReadonlyMap<string, TranscriptEntryRow>): Map<string, TranscriptEntryMeta> {
	return new Map(
		[...map.values()].map(row => [row.id, { ord: row.ord, digest: row.digest }]),
	);
}

/**
 * A read-only document pre-read and restored while a server waits in standby for the writer lease.
 * Held by a single owner and consumed once by `open`, or destroyed if evicted or unused.
 */
export type StandbyPreRead = {
	channelId: string;
	channel: ChannelRecord;
	document: Document;
	source: string;
	sidecar: Sidecar;
	persistedSidecar: JsonValue;
	storedChat: ChatPart | undefined;
	interruptedJobs: boolean;
	threadsCurrent?: true;
	transcriptMap?: Map<string, TranscriptEntryRow>;
	cursor: PreReadCursor;
	agent: AgentState | undefined;
};

/** Destroy the underlying Yjs document of an unconsumed standby pre-read. */
export function destroyStandby(entry: StandbyPreRead): void {
	entry.document.doc.destroy();
}

async function buildStandbyFromLoaded(
	id: string,
	loaded: StoredChannel,
	storage: Pick<StorageAdapter, "collaboration">,
): Promise<StandbyPreRead | "stale" | undefined> {
	if (!loaded.snapshot || loaded.channel.archivedAt) return undefined;
	let readingEntries = loaded.transcriptRows
		? storage.collaboration.transcriptEntries?.(id, loaded.channel.revision)
		: undefined;
	readingEntries?.catch(() => {});
	let restored = await restoreHosted(id, loaded);
	let { document, source, sidecar, persistedSidecar, storedChat, interruptedJobs } = restored;
	let transcriptMap: Map<string, TranscriptEntryRow> | undefined;
	try {
		if (loaded.transcriptRows) {
			let rows = readingEntries ? await readingEntries : undefined;
			if (!rows) {
				document.doc.destroy();
				return readingEntries ? "stale" : undefined;
			}
			transcriptMap = new Map(
				rows.map(row => [row.id, { ...row, entry: structuredClone(row.entry) }]),
			);
			let transcript = rows.map(row => row.entry);
			storedChat = chatPart(
				transcript,
				(persistedSidecar as Record<string, JsonValue>).transcriptSeq,
			);
			persistedSidecar = { ...persistedSidecar as Record<string, JsonValue>, transcript };
			let whole = restoredState(persistedSidecar, false, {
				channelId: loaded.channel.id,
				repositoryId: loaded.channel.repositoryId,
			});
			sidecar = {
				...sidecar,
				transcript: whole.transcript,
				conversationPlan: whole.conversationPlan,
			};
			interruptedJobs = hasInterruptedJobs(persistedSidecar);
		}
	} catch (err) {
		document.doc.destroy();
		throw err;
	}
	// Legacy child documents whose conversation has not been cleared yet are skipped so startup
	// cleanup (`dropChildConversations`, which does not bump revision) never races a standby copy.
	if (
		loaded.channel.parentChannelId
		&& childSidecarWithoutConversation(persistedSidecar) !== "unchanged"
	) {
		document.doc.destroy();
		return undefined;
	}
	// Warm parsed block offsets and digests in standby (off the takeover critical path) so
	// delta catch-up, anchor rebase, and the first post-takeover edit hit the incremental
	// `blockwise` path instead of reparsing and hashing every block under burst.
	try {
		room.digests(document);
	} catch (err) {
		document.doc.destroy();
		throw err;
	}
	return {
		channelId: id,
		channel: loaded.channel,
		document,
		source,
		sidecar,
		persistedSidecar,
		storedChat,
		interruptedJobs,
		...(loaded.threadsCurrent ? { threadsCurrent: true as const } : {}),
		...(transcriptMap ? { transcriptMap } : {}),
		cursor: {
			revision: loaded.channel.revision,
			sequence: loaded.latestSequence,
			epoch: loaded.snapshot.epoch,
			throughSequence: loaded.snapshot.throughSequence,
			...(transcriptMap ? { transcriptDigests: digestsOf(transcriptMap) } : {}),
		},
		agent: loaded.agent,
	};
}

async function loadStandby(
	id: string,
	storage: Pick<StorageAdapter, "collaboration">,
	now: Date,
	maxAttempts: number,
): Promise<StandbyPreRead | undefined> {
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		let loaded = await storage.collaboration.load(id, now, true);
		if (!loaded) return undefined;
		let built = await buildStandbyFromLoaded(id, loaded, storage);
		if (built !== "stale") return built;
	}
	return undefined;
}

/**
 * Pre-read and restore a single active document read-only in standby, without writing storage,
 * running writer side effects, or serving clients. Retries once if a concurrent revision bump
 * invalidates `transcriptEntries`, returning undefined for missing, pristine, archived, or
 * persistently changing documents.
 */
export async function prepareStandby(
	id: string,
	storage: Pick<StorageAdapter, "collaboration">,
	now: Date = new Date(),
): Promise<StandbyPreRead | undefined> {
	return loadStandby(id, storage, now, 2);
}

/**
 * Refresh an existing standby pre-read read-only against storage. Destroys and returns undefined
 * if the document was deleted or archived; falls back cleanly to a full rebuild on epoch change
 * or verification mismatch.
 */
export async function refreshStandby(
	entry: StandbyPreRead,
	storage: Pick<StorageAdapter, "collaboration">,
	now: Date = new Date(),
): Promise<StandbyPreRead | undefined> {
	if (!storage.collaboration.catchUp) {
		destroyStandby(entry);
		return prepareStandby(entry.channelId, storage, now);
	}
	let caught: CatchUpResult;
	try {
		// Standby refresh never opens Chat, so skip reading waiting Chat queue rows.
		caught = await storage.collaboration.catchUp(entry.channelId, entry.cursor, now, false);
	} catch (err) {
		destroyStandby(entry);
		throw err;
	}
	if (caught.kind === "missing") {
		destroyStandby(entry);
		return undefined;
	}
	if (caught.kind === "full") {
		destroyStandby(entry);
		let rebuilt = await buildStandbyFromLoaded(entry.channelId, caught.loaded, storage);
		// Share the single-retry budget: `caught.loaded` was attempt 1, so allow at most 1 retry load.
		return rebuilt === "stale" ? loadStandby(entry.channelId, storage, now, 1) : rebuilt;
	}
	if (caught.channel.archivedAt) {
		destroyStandby(entry);
		return undefined;
	}
	if (caught.kind === "unchanged") {
		entry.channel = caught.channel;
		entry.agent = caught.agent;
		entry.cursor = { ...entry.cursor, throughSequence: caught.throughSequence };
		return entry;
	}
	let staleTranscript = false;
	try {
		let next = await applyCatchUpToStandby(entry, caught, storage);
		if (next === "stale") staleTranscript = true;
		else if (next) {
			// Keep block offsets and digests warm after a checkpoint or non-blockwise standby refresh.
			room.digests(next.document);
			return next;
		}
	} catch {
		// Fall through to clean rebuild.
	}
	destroyStandby(entry);
	return loadStandby(entry.channelId, storage, now, staleTranscript ? 1 : 2);
}

async function applyCatchUpToStandby(
	entry: StandbyPreRead,
	caught: Extract<CatchUpResult, { kind: "delta" | "checkpoint" }>,
	storage: Pick<StorageAdapter, "collaboration">,
): Promise<StandbyPreRead | "stale" | undefined> {
	let previousSeq = caught.kind === "checkpoint"
		? caught.snapshot.throughSequence
		: entry.cursor.sequence;
	if (caught.kind === "checkpoint") {
		if (
			caught.snapshot.revision > caught.channel.revision
			|| caught.snapshot.throughSequence > caught.latestSequence
			|| sourceHash(caught.snapshot.source) !== caught.snapshot.sourceHash
		) {
			return undefined;
		}
	}
	for (let update of caught.updates) {
		if (
			update.sequence <= previousSeq
			|| update.sequence > caught.latestSequence
			|| update.revision > caught.channel.revision
			|| update.epoch !== entry.cursor.epoch
		) {
			return undefined;
		}
		previousSeq = update.sequence;
	}
	let projected = await room.catchUpProjected(entry.document, {
		...(caught.kind === "checkpoint"
			? { checkpoint: caught.snapshot.document, checkpointSource: caught.snapshot.source }
			: {}),
		journal: caught.updates.map(item => ({ epoch: item.epoch, update: item.update })),
	});
	let persistedSidecar = caught.sidecar;
	let transcriptMap: Map<string, TranscriptEntryRow> | undefined;
	let storedChat: ChatPart | undefined;
	if (caught.transcriptRows) {
		if (caught.transcriptDelta && entry.transcriptMap) {
			let reconciled = applyTranscriptDelta(entry.transcriptMap, caught.transcriptDelta);
			if (!reconciled) return undefined;
			transcriptMap = reconciled.map;
			storedChat = chatPart(
				reconciled.entries,
				(persistedSidecar as Record<string, JsonValue>).transcriptSeq,
			);
			persistedSidecar = {
				...persistedSidecar as Record<string, JsonValue>,
				transcript: reconciled.entries,
			};
		} else {
			let rows = await storage.collaboration.transcriptEntries?.(
				entry.channelId,
				caught.channel.revision,
			);
			if (!rows) return "stale";
			transcriptMap = new Map(
				rows.map(row => [row.id, { ...row, entry: structuredClone(row.entry) }]),
			);
			let transcript = rows.map(row => row.entry);
			storedChat = chatPart(
				transcript,
				(persistedSidecar as Record<string, JsonValue>).transcriptSeq,
			);
			persistedSidecar = { ...persistedSidecar as Record<string, JsonValue>, transcript };
		}
	} else {
		storedChat = chatOf(persistedSidecar);
	}
	let sidecar = restoredState(persistedSidecar, false, {
		channelId: caught.channel.id,
		repositoryId: caught.channel.repositoryId,
	});
	projected.document.seq = sidecar.documentSeq;
	let throughSequence = caught.kind === "checkpoint"
		? caught.snapshot.throughSequence
		: caught.throughSequence;
	return {
		channelId: entry.channelId,
		channel: caught.channel,
		document: projected.document,
		source: projected.source,
		sidecar,
		persistedSidecar,
		storedChat,
		interruptedJobs: hasInterruptedJobs(persistedSidecar),
		...(caught.threadsCurrent ? { threadsCurrent: true as const } : {}),
		...(transcriptMap ? { transcriptMap } : {}),
		cursor: {
			revision: caught.channel.revision,
			sequence: caught.latestSequence,
			epoch: entry.cursor.epoch,
			throughSequence,
			...(transcriptMap ? { transcriptDigests: digestsOf(transcriptMap) } : {}),
		},
		agent: caught.agent,
	};
}

/**
 * Open a stored document. Where its Chat transcript is kept in its own rows, they are read beside
 * the document, and `ready`, when given, is called with the document as soon as it is restored and
 * its anchors carried, before its transcript is in: the browser that opened it is answered then. The
 * plan is returned, and anything of it saved, only once the transcript is in; a save the opening
 * itself makes (a title, interrupted jobs, a first checkpoint) waits for it.
 *
 * When a standby `preRead` is supplied (consumed single-use after acquiring the writer lease),
 * storage is reconciled in one consistent read by sequence, revision, and epoch.
 */
export async function open(
	id: string,
	backend: Backend,
	server: Server<SocketData>,
	ready?: (plan: Plan) => void,
	preRead?: StandbyPreRead,
): Promise<Plan> {
	type ResolvedOpen = {
		loadedChannel: ChannelRecord;
		latestSequence: number;
		journalFrom: number;
		document: Document;
		source: string;
		needsInitialCheckpoint: boolean;
		interruptedJobs: boolean;
		sidecar: Sidecar;
		persistedSidecar: JsonValue;
		storedChat: ChatPart | undefined;
		transcriptRows: boolean;
		threadsCurrent: boolean;
		reading: Promise<JsonValue[] | undefined> | undefined;
		lineReading: Promise<ChatQueueRow[]> | undefined;
	};

	let coldOpen = async (
		existing?: StoredChannel,
		existingLineReading?: Promise<ChatQueueRow[]>,
	): Promise<ResolvedOpen> => {
		// The checkpoint's copy of the sidecar is read only where the channel's own is unsaved.
		let loaded = existing ?? await backend.storage.collaboration.load(id, new Date(), true);
		if (!loaded) throw new ChannelMissing(id);
		// The transcript's rows and waiting Chat line are read in parallel while the document restores.
		let reading = loaded.transcriptRows
			? backend.storage.collaboration.transcript(id, loaded.channel.revision)
			: undefined;
		reading?.catch(() => {});
		let lineReading = existing !== undefined
			? existingLineReading
			: loaded.channel.parentChannelId
			? undefined
			: backend.storage.chatQueue?.list(id);
		lineReading?.catch(() => {});
		let restored = await restoreHosted(id, loaded);
		return {
			loadedChannel: loaded.channel,
			latestSequence: loaded.latestSequence,
			journalFrom: loaded.snapshot?.throughSequence ?? 0,
			document: restored.document,
			source: restored.source,
			needsInitialCheckpoint: restored.needsInitialCheckpoint,
			interruptedJobs: restored.interruptedJobs,
			sidecar: restored.sidecar,
			persistedSidecar: restored.persistedSidecar,
			storedChat: restored.storedChat,
			transcriptRows: !!loaded.transcriptRows,
			threadsCurrent: !!loaded.threadsCurrent,
			reading,
			lineReading,
		};
	};

	let resolveOpen = async (): Promise<ResolvedOpen> => {
		if (preRead && preRead.channelId !== id) {
			destroyStandby(preRead);
			preRead = undefined;
		}
		if (!preRead || !backend.storage.collaboration.catchUp) {
			if (preRead) destroyStandby(preRead);
			return coldOpen();
		}
		let caught: CatchUpResult;
		try {
			caught = await backend.storage.collaboration.catchUp(id, preRead.cursor, new Date());
		} catch (err) {
			destroyStandby(preRead);
			throw err;
		}
		if (caught.kind === "missing") {
			destroyStandby(preRead);
			throw new ChannelMissing(id);
		}
		if (caught.kind === "full") {
			destroyStandby(preRead);
			let lineReading = !caught.loaded.channel.parentChannelId && caught.hasChatQueue
				? backend.storage.chatQueue?.list(id)
				: undefined;
			lineReading?.catch(() => {});
			return coldOpen(caught.loaded, lineReading);
		}
		if (caught.kind === "unchanged") {
			let lineReading = !caught.channel.parentChannelId && caught.hasChatQueue
				? backend.storage.chatQueue?.list(id)
				: undefined;
			lineReading?.catch(() => {});
			return {
				loadedChannel: caught.channel,
				latestSequence: caught.latestSequence,
				journalFrom: caught.throughSequence,
				document: preRead.document,
				source: preRead.source,
				needsInitialCheckpoint: false,
				interruptedJobs: preRead.interruptedJobs,
				sidecar: preRead.sidecar,
				persistedSidecar: preRead.persistedSidecar,
				storedChat: preRead.storedChat,
				transcriptRows: false,
				threadsCurrent: !!preRead.threadsCurrent,
				reading: undefined,
				lineReading,
			};
		}
		let updated: StandbyPreRead | undefined;
		try {
			let next = await applyCatchUpToStandby(preRead, caught, backend.storage);
			updated = next === "stale" ? undefined : next;
		} catch {
			updated = undefined;
		}
		if (updated) {
			let lineReading = !caught.channel.parentChannelId && caught.hasChatQueue
				? backend.storage.chatQueue?.list(id)
				: undefined;
			lineReading?.catch(() => {});
			return {
				loadedChannel: updated.channel,
				latestSequence: updated.cursor.sequence,
				journalFrom: updated.cursor.throughSequence,
				document: updated.document,
				source: updated.source,
				needsInitialCheckpoint: false,
				interruptedJobs: updated.interruptedJobs,
				sidecar: updated.sidecar,
				persistedSidecar: updated.persistedSidecar,
				storedChat: updated.storedChat,
				transcriptRows: false,
				threadsCurrent: !!updated.threadsCurrent,
				reading: undefined,
				lineReading,
			};
		}
		destroyStandby(preRead);
		return coldOpen();
	};

	let resolved = await resolveOpen();
	let { loadedChannel, latestSequence, journalFrom, document, source } = resolved;
	let { needsInitialCheckpoint, interruptedJobs, transcriptRows, threadsCurrent } = resolved;
	let { sidecar, persistedSidecar, storedChat, reading, lineReading } = resolved;

	let chat = (line: ChatQueueRow[]) => {
		let restored = Chat.restore(sidecar.transcript, sidecar.initiativePaused, line, "", {
			...(sidecar.transcriptSeq !== undefined ? { lastSeq: sidecar.transcriptSeq } : {}),
			// A turn the process before handed over is the root's alone: a child has no Chat.
			...(loadedChannel.parentChannelId ? {} : { handed: handedTurn(id) }),
			...(backend.continuesCutTurns ? { continues: true } : {}),
		});
		// Who sent which message, kept by this process for the document across its closing.
		restored.senders = Chat.sendersOf(id, restored.senders);
		return restored;
	};
	let chatPending = Boolean(reading || lineReading);

	let plan: Plan = {
		id,
		...(loadedChannel.parentChannelId
			? { parentChannelId: loadedChannel.parentChannelId }
			: {}),
		builds: sidecar.builds ?? [],
		...(sidecar.creation ? { creation: sidecar.creation } : {}),
		...(sidecar.questionPage ? { questionPage: sidecar.questionPage } : {}),
		mcpUpdates: sidecar.mcpUpdates ?? [],
		server,
		document: document!,
		presence: presence.create(),
		questions: Questions.restore(sidecar.openQuestions),
		comments: Comments.create(),
		// Until the transcript and waiting line are in, a Chat of nothing, which nothing reads or saves.
		chat: chatPending ? Chat.restore([]) : chat([]),
		conversationPlan: sidecar.conversationPlan ?? restoreConversationPlan(undefined),
		conversationPlanRetries: sidecar.conversationPlanRetries ?? [],
		conversationPlanJobs: sidecar.conversationPlanJobs ?? [],
		conversationPlanEffects: sidecar.conversationPlanEffects ?? [],
		conversationPlanPendingEffects: sidecar.conversationPlanPendingEffects ?? [],
		pendingCardActions: sidecar.pendingCardActions ?? [],
		...(sidecar.plannerTitle !== undefined ? { plannerTitle: sidecar.plannerTitle } : {}),
		...(sidecar.titleChosen ? { titleChosen: true as const } : {}),
		outlines: new Map(),
		records: new Map(
			sidecar.questions.map(record => [record.id, Questions.normalizeRecord(record)]),
		),
		threads: new Map(sidecar.threads.map(record => [record.id, Comments.normalize(record)])),
		revision: sidecar.revision,
		graph: sidecar.graph,
		execution: sidecar.execution,
		lifecycle: sidecar.lifecycle ?? { history: [] },
		...(sidecar.live ? { live: sidecar.live } : {}),
		planSources: sidecar.planSources ?? [],
		...(sidecar.planState ? { planState: sidecar.planState } : {}),
		claiming: false,
		queue: [],
		timer: undefined,
		attention: undefined,
		flushing: Promise.resolve(),
		meters: new WeakMap(),
		persistence: undefined as unknown as Persistence,
		...(chatPending ? { transcriptPending: true as const } : {}),
	};

	let close = () => {
		// An opener answered with this document is then refused, not sent what is destroyed here.
		if (plan.persistence) plan.persistence.closing = true;
		if (plan.persistence?.checkpointTimer) clearTimeout(plan.persistence.checkpointTimer);
		destroyResources(plan);
	};
	// The transcript from its rows and the waiting Chat line, checked with the sidecar as a whole as
	// an open always checks it, and Chat restored with them. Rows written past since the load are not
	// this revision's.
	let read = async () => {
		if (!chatPending) return;
		let [transcript, line] = await Promise.all([
			reading,
			lineReading ?? Promise.resolve([]),
		]);
		reading = undefined;
		lineReading = undefined;
		chatPending = false;
		if (transcriptRows) {
			if (!transcript) throw new Error(`${id} was written to while it opened`);
			storedChat = chatPart(
				transcript,
				(persistedSidecar as Record<string, JsonValue>).transcriptSeq,
			);
			persistedSidecar = { ...persistedSidecar as Record<string, JsonValue>, transcript };
			let whole = restoredState(persistedSidecar, false, {
				channelId: loadedChannel.id,
				repositoryId: loadedChannel.repositoryId,
			});
			sidecar = { ...sidecar, transcript: whole.transcript };
			plan.conversationPlan = whole.conversationPlan ?? restoreConversationPlan(undefined);
		}
		plan.chat = chat(line);
		delete plan.transcriptPending;
	};
	// What storage holds, as of the load: the sidecar's half once the transcript is in.
	let stored = {
		...backend,
		channelId: id,
		repositoryId: loadedChannel!.repositoryId,
		channel: loadedChannel!,
		committedTitle: loadedChannel!.title,
		revision: loadedChannel!.revision,
		sequence: latestSequence!,
		journalFrom: journalFrom!,
		checkpointTimer: undefined,
		closing: false,
	};
	let persisted = (projected: string) => {
		// Chat as storage holds it: what restoring it changed is saved by Chat's next save.
		let committed = capture(plan, undefined, projected, true, storedChat, true);
		let liveChat = storedChat
			? chatPart(
				entriesForStorage(Chat.storedChatEntries(plan.chat.entries)) as unknown as JsonValue,
				transcriptSeqOf(plan.chat, plan.chat.lastSeq).transcriptSeq,
				storedChat,
			)
			: undefined;
		// Typing may commit anchors alone from the very first edit only when storage's thread rows are
		// current AND the stored sidecar core + untouched `storedChat` bytes exactly match the
		// in-memory projection (avoiding re-reading `persistedSidecar.transcript`, which pointer
		// restoration mutates in place).
		let storedMatchesMemory = threadsCurrent
			&& !interruptedJobs
			&& !needsInitialCheckpoint
			&& committed.sidecarText === keyOf(persistedSidecar, storedChat)
			&& (storedChat === undefined || liveChat === storedChat);
		plan.persistence = {
			...stored,
			committedUnanswered: sidecarUnansweredDecisions(committed.sidecar),
			committedOpenCards: JSON.stringify(sidecarOpenCards(persistedSidecar)),
			lastSidecar: committed.sidecarText,
			...(storedChat ? { storedChat } : {}),
			...(storedMatchesMemory ? { anchored: committed.anchored } : {}),
			committedEpoch: committed.epoch,
			committedSource: committed.source,
			committed: { base: committed.document!, since: [], vector: committed.vector },
			committedSidecar: committed.sidecar,
		};
		follow(plan);
		if (interruptedJobs) {
			plan.persistence.lastSidecar = keyOf(persistedSidecar);
			plan.persistence.committedSidecar = persistedSidecar;
		}
	};
	let opening: ReturnType<typeof openingTitle>;
	try {
		opening = openingTitle(document!, source!, {
			titles: !!backend.documentTitles,
			title: loadedChannel!.title,
			active: !implementationActive(plan) && !loadedChannel!.archivedAt,
		});
		if (opening.rewrite) {
			await read();
			persisted(source!);
			if (interruptedJobs!) await persistExclusive(plan, true);
			if (opening.revised) plan.revision++;
			await replaceHosted(
				plan,
				`title-init:${crypto.randomUUID()}`,
				capture(plan, undefined, opening.normalized?.source ?? source!, false, undefined, true),
			);
			announceTitle(plan);
		}
	} catch (error) {
		close();
		throw error;
	}

	// What was stored, as an opening always took it: before its anchors are carried, so that the
	// first save writes what carrying them changed.
	let uncarried = { records: new Map(plan.records), threads: new Map(plan.threads) };
	// Guarded because this is the last thing between a channel and being open. A
	// plan whose highlights are stale is worth having; one that refuses to open
	// because a decision could not be placed is not.
	try {
		Questions.rebase(plan);
		Comments.rebase(plan);
	} catch (err) {
		console.error(`[plan] could not carry anchors into ${id}:`, err);
	}

	if (!plan.persistence) {
		if (ready) {
			// Answered with the document as storage holds it; nothing is saved before `persisted`.
			plan.persistence = {
				...stored,
				committedUnanswered: 0,
				committedOpenCards: "",
				lastSidecar: "",
				committedEpoch: document!.epoch,
				committedSource: source!,
				committed: { base: new Uint8Array(), since: [], vector: Y.encodeStateVector(new Y.Doc()) },
				committedSidecar: null,
			};
			ready(plan);
		}
		try {
			await read();
			let carried = { records: plan.records, threads: plan.threads };
			Object.assign(plan, uncarried);
			try {
				persisted(source!);
			} finally {
				Object.assign(plan, carried);
			}
			if (interruptedJobs!) await persistExclusive(plan, true);
			if (needsInitialCheckpoint!) await checkpointHosted(plan);
		} catch (error) {
			close();
			throw error;
		}
	}
	// A journal an earlier process left is checkpointed as one this process wrote would be.
	if (plan.persistence.sequence > plan.persistence.journalFrom) scheduleCheckpoint(plan);
	rememberImplementationLock(plan);
	backend.rejoinPlannerQuestions?.(plan, server);
	return plan;
}

/**
 * Cheap identity of the questions' relationship snapshot, for spotting a change. A thread's is told
 * by `Comments.rebase` and `Comments.settle` replacing it.
 */
function questionsSignature(plan: Plan): string {
	return JSON.stringify([Questions.anchors(plan), Questions.prose(plan)]);
}

function proseOrphans(plan: Plan): Map<string, boolean> {
	return new Map(Questions.prose(plan).map(item => [item.widget, item.orphaned]));
}

function announceProseChanges(plan: Plan, before: Map<string, boolean>): void {
	for (let item of Questions.prose(plan)) {
		if (before.get(item.widget) === item.orphaned) continue;
		try {
			Questions.announce(plan, plan.server, plan.id, item.widget);
		} catch (err) {
			console.error("[plan] could not announce decided prose metadata:", err);
		}
	}
}

/** Everything a joining client needs to start from. */
export function greet(plan: Plan, ws: Socket, msg: Request<Wire.Open.Ask>): void {
	let resume = msg.epoch === plan.document.epoch && msg.vector ? decode(msg.vector) : undefined;
	let hello = presence.snapshot(plan.presence);

	reply(ws, msg.rid, {
		kind: "plan:open",
		ts: 0,
		epoch: plan.document.epoch,
		seq: plan.document.seq,
		update: encode(room.sync(plan.document, resume)),
		revision: plan.revision,
		anchors: Questions.anchors(plan),
		threads: Comments.anchors(plan),
		prose: Questions.prose(plan),
		limits: room.LIMITS,
		implementation: implementationStatus(plan),
		...(hello ? { awareness: encode(hello) } : {}),
	});
}

function meter(plan: Plan, ws: Socket): Meter {
	let existing = plan.meters.get(ws);
	if (existing) return existing;
	let created: Meter = { recent: [], invalid: [] };
	plan.meters.set(ws, created);
	return created;
}

/** Accept an update for the next batch, or say why not. */
export function submit(plan: Plan, ws: Socket, msg: Request<Wire.Submit>): void {
	if (plan.persistence.discarded) {
		return fail(
			ws,
			msg.rid,
			plan.persistence.discarded instanceof ChannelArchived
				? "document is archived"
				: "document is unavailable",
		);
	}
	if (implementationActive(plan)) return fail(ws, msg.rid, "implementation is active");
	if (msg.epoch !== plan.document.epoch) {
		// Nothing to correct: the client is describing a history that no longer
		// exists and needs to re-open, which the reset already told it to do.
		return;
	}

	let update = decode(msg.update);
	if (update.byteLength > room.LIMITS.update) {
		return tell(ws, {
			kind: "plan:reset",
			ts: 0,
			epoch: plan.document.epoch,
			reason: "rebuilt",
		});
	}

	let gauge = meter(plan, ws);
	gauge.recent = recent(gauge.recent, RATE_WINDOW_MS);
	if (gauge.recent.length >= RATE_LIMIT) return limited(plan, ws, msg.rid, gauge);
	gauge.recent.push(Date.now());

	plan.queue.push({ ws, rid: msg.rid, id: msg.id, epoch: msg.epoch, update });
	schedule(plan);
}

/** Refuse an update over the rate limit, and close a connection that keeps it up. */
function limited(plan: Plan, ws: Socket, rid: string, gauge: Meter): void {
	fail(ws, rid, "rate limited");
	let now = Date.now();
	let since = gauge.limitedAt === undefined ? Infinity : now - gauge.limitedAt;
	if (since < RATE_WINDOW_MS) return;

	gauge.limitedWindows = since < 2 * RATE_WINDOW_MS ? (gauge.limitedWindows ?? 0) + 1 : 1;
	gauge.limitedAt = now;
	console.warn(
		`[plan] dropping updates from ${ws.data.handle} in ${plan.id}: over ${RATE_LIMIT} a second`,
	);
	if (gauge.limitedWindows >= RATE_STRIKES) {
		ws.close(TOO_FAST, "plan updates too fast");
	}
}

function schedule(plan: Plan): void {
	if (plan.timer) return;
	plan.timer = setTimeout(() => {
		plan.timer = undefined;
		let flush = () =>
			commit(plan).catch(err => {
				if (isDiscardReason(err)) return;
				throw err;
			});
		plan.flushing = plan.flushing.then(flush, flush);
	}, GROUP_MS);
}

async function rejectBatch(plan: Plan, batch: Queued[], issues: string[]): Promise<void> {
	console.warn("[plan] rejected batch:", issues.join(", "));
	let proseBefore = proseOrphans(plan);

	let now = Date.now();
	for (let item of batch) {
		let gauge = meter(plan, item.ws);
		gauge.invalid = [...recent(gauge.invalid, INVALID_WINDOW_MS), now];
		if (gauge.invalid.length >= INVALID_LIMIT) {
			item.ws.close(ABUSIVE, "repeated invalid plan updates");
		}
	}

	// Rebuilt from what was committed: the refused batch is already in the live document.
	if (plan.persistence.committedEpoch === plan.document.epoch) {
		plan.document.checkpoint = new Uint8Array(committedDocument(plan.persistence));
	}
	let rebuilt = await room.rebuild(plan.document);
	plan.document = rebuilt;
	follow(plan);
	// Cursors describe positions in a history that no longer exists. The
	// agent's is in there too, and the interval repeating it would outlive
	// the presence it repeats.
	clearInterval(plan.attention);
	plan.attention = undefined;
	presence.destroy(plan.presence);
	plan.presence = presence.create();
	// So do anchors and passages, and unlike a cursor nobody re-announces
	// them. Without this every highlight in the room stays dark until the
	// agent happens to edit.
	//
	// Guarded because the `plan:reset` below is what tells everyone to
	// re-open. A throw here would strand the whole room on an epoch that no
	// longer exists, to save some highlights that are already stale.
	try {
		Questions.rebase(plan);
		Comments.rebase(plan);
	} catch (err) {
		console.error("[plan] could not carry anchors onto the rebuilt document:", err);
	}
	try {
		await replaceHosted(
			plan,
			`epoch:${rebuilt.epoch}`,
			capture(plan, undefined, undefined, false, undefined, true),
		);
	} catch (err) {
		if (isDiscardReason(err)) return;
		throw err;
	}

	broadcast(plan.server, plan.id, {
		kind: "plan:reset",
		ts: 0,
		epoch: rebuilt.epoch,
		reason: "rebuilt",
	});
	announceProseChanges(plan, proseBefore);
}

/**
 * Apply one batch.
 *
 * On rejection the document is rebuilt from its last known-good state and
 * everyone re-opens. Yjs cannot undo a transaction, so there is no narrower
 * remedy — which is why the senders in the batch are the ones charged for it.
 */
async function commit(plan: Plan): Promise<void> {
	let queued = plan.queue;
	if (queued.length === 0) return;
	plan.queue = [];
	if (plan.persistence.discarded) {
		let reason = plan.persistence.discarded instanceof ChannelArchived
			? "document is archived"
			: "document is unavailable";
		for (let item of queued) fail(item.ws, item.rid, reason);
		return;
	}
	let currentEpoch = plan.document.epoch;
	let batch = queued.filter(item => item.epoch === currentEpoch);
	if (batch.length === 0) return;

	// The blocks as they were, so a thread whose block the batch rewrites can follow its words.
	let digestsBefore = room.digests(plan.document);
	let blocksBefore = new Set(digestsBefore);
	let stateBefore = plan.document.editor.getEditorState();
	let outcome = await room.apply(
		plan.document,
		batch.map(item => item.update),
		async (id, action, type) => {
			if (type === "Investigation") {
				let value = await plan.persistence.storage.experiments.get(id);
				if (value && value.documentId !== plan.id) return false;
				// A child document holds no investigations of its own.
				if (action === "add") return !!value && !plan.parentChannelId;
				// Only stopped or failed work leaves the document: a ready card is withdrawn first,
				// and running or completed work keeps its card.
				return !value || !value.buildBlocker
						&& ["failed", "cancelled", "interrupted"].includes(value.state);
			}
			let request = await plan.persistence.storage.research.get(plan.id, id);
			let initial = request?.turns.find(turn => turn.kind === "initial");
			let jobId = initial?.answerJobId ?? initial?.evidenceJobId;
			let job = jobId ? await plan.persistence.storage.jobs.get(plan.id, jobId) : undefined;
			return researchProjectionAllowed(
				plan.id,
				{ id, action },
				request?.workspace,
				initial,
				job?.job,
			);
		},
		plan.questions.open.size,
	);

	if (!outcome.ok) {
		await rejectBatch(plan, batch, outcome.issues);
		return;
	}

	let relationshipsChanged = false;
	let before = questionsSignature(plan);
	let previousRecords = new Map(plan.records);
	let previousThreads = new Map(plan.threads);
	let settled: Comments.Settled = { removed: [], returned: [], followed: [] };
	try {
		Questions.rebase(plan);
		// A batch that only changed some blocks leaves the threads on others as they were.
		let moved = Comments.rebase(
			plan,
			outcome.changed && {
				before: stateBefore,
				changed: new Set(outcome.changed.map(index => digestsBefore[index]!)),
			},
		);
		settled = Comments.settle(
			plan,
			previousThreads,
			batch.at(-1)?.ws.data.handle ?? "system",
			blocksBefore,
		);
		relationshipsChanged = moved
			|| settled.removed.length + settled.returned.length + settled.followed.length > 0
			|| questionsSignature(plan) !== before;
	} catch (err) {
		console.error("[plan] could not carry anchors forward:", err);
	}
	let correction = plan.document.titleKey !== undefined || plan.persistence.documentTitles
		? room.enableTitle(plan.document, plan.persistence.committedTitle)
		: undefined;
	let previousRevision = plan.revision;
	let previousChosen = plan.titleChosen;
	// Only people send browser updates: a title they touched is theirs from now on.
	if (outcome.retitled) plan.titleChosen = true;
	if (room.project(plan.document) !== plan.persistence.committedSource) plan.revision++;
	let merged = Y.mergeUpdates([
		...batch.map(item => item.update),
		...(correction ? [correction.update] : []),
	]);
	let operationId = `plan:${plan.document.epoch}:${
		createHash("sha256").update(merged).digest("hex")
	}`;
	try {
		plan.committing = batch;
		plan.persistence.editor = batch.at(-1)?.ws.data.principalId;
		await commitHosted(
			plan,
			merged,
			operationId,
			// Typing's threads and counters alone, where that is all it changed; or the whole sidecar,
			// keeping the Chat storage holds: only Chat's own saves change Chat.
			captureAnchors(plan)
				?? capture(plan, undefined, undefined, false, plan.persistence.storedChat),
			false,
			outcome.researchProjections,
		);
	} catch (err) {
		if (isDiscardReason(err)) {
			plan.revision = previousRevision;
			plan.titleChosen = previousChosen;
			plan.records = previousRecords;
			plan.threads = previousThreads;
			if (plan.committing) {
				let reason = err instanceof ChannelArchived
					? "document is archived"
					: "document is unavailable";
				for (let item of batch) fail(item.ws, item.rid, reason);
			}
			return;
		}
		if (!(err instanceof ResearchProjectionConflict)) throw err;
		plan.revision = previousRevision;
		plan.titleChosen = previousChosen;
		plan.records = previousRecords;
		plan.threads = previousThreads;
		await rejectBatch(plan, batch, ["research-reference-conflict"]);
		return;
	} finally {
		plan.committing = undefined;
		plan.persistence.editor = undefined;
	}

	for (let item of batch) {
		reply(item.ws, item.rid, {
			kind: "plan:ack",
			ts: 0,
			epoch: plan.document.epoch,
			id: item.id,
			seq: outcome.seq,
		});
		// Peers need the bytes; the sender already applied them locally.
		relay(item.ws, {
			kind: "plan:update",
			ts: 0,
			epoch: plan.document.epoch,
			update: encode(item.update),
			seq: outcome.seq,
		});
	}

	if (correction) {
		broadcast(plan.server, plan.id, {
			kind: "plan:update",
			ts: 0,
			epoch: plan.document.epoch,
			update: encode(correction.update),
			seq: outcome.seq,
		});
	}
	announceTitle(plan);
	Comments.announceSettled(plan, plan.server, plan.id, settled);
	if (relationshipsChanged) anchors(plan, plan.server, plan.id);
}

/**
 * Relay a change the server made, as an ordinary update.
 *
 * Agent edits and answer projections reach clients the same way a keystroke
 * does: as a delta against the document they already hold. That is what keeps
 * an agent rewriting a paragraph from costing everybody else their cursor.
 */
export async function publish(
	plan: Plan,
	server: Server<SocketData>,
	roomId: string,
	mutation: { update: Uint8Array; source: string },
	/**
	 * `cause`: who caused the Planner turn that wrote it (`DocumentTarget.cause`); null for a turn
	 * nobody caused.
	 */
	options?: { agent?: boolean; cause?: string | null },
): Promise<void> {
	if (plan.persistence.discarded) throw plan.persistence.discarded;
	if (implementationActive(plan)) throw new Error("implementation is active");
	if (plan.persistence.documentTitles && plan.document.titleKey === undefined) {
		let normalized = room.enableTitle(plan.document, plan.persistence.committedTitle);
		if (normalized) {
			mutation = { ...normalized, update: Y.mergeUpdates([mutation.update, normalized.update]) };
		}
	}
	let previousSeq = plan.document.seq;
	let previousRevision = plan.revision;
	plan.document.seq++;
	if (room.project(plan.document) !== plan.persistence.committedSource) plan.revision++;
	let operationId = `server:${plan.document.epoch}:${
		createHash("sha256").update(mutation.update).digest("hex")
	}`;
	plan.persistence.cause = options?.cause;
	try {
		await commitHosted(plan, mutation.update, operationId, capture(plan));
	} catch (err) {
		if (isPerDocumentRefusal(err)) {
			plan.document.seq = previousSeq;
			plan.revision = previousRevision;
		}
		throw err;
	} finally {
		plan.persistence.cause = undefined;
	}
	try {
		broadcast(server, roomId, {
			kind: "plan:update",
			ts: 0,
			epoch: plan.document.epoch,
			update: encode(mutation.update),
			seq: plan.document.seq,
			...(options?.agent ? { agent: true as const } : {}),
		});
	} catch (err) {
		console.error("[plan] could not broadcast a persisted update:", err);
	}
	announceTitle(plan);
}

export class ImplementationActiveError extends Error {
	constructor() {
		super("implementation is active");
	}
}

/**
 * Commit a staged document and sidecar before bringing the live room forward. `cause`, as for
 * `publish`: who caused the Planner turn that wrote it, null for a turn nobody caused.
 */
export async function publishStaged(
	plan: Plan,
	server: Server<SocketData>,
	roomId: string,
	candidate: Plan,
	mutation?: room.Mutation,
	options?: { notifyDocumentPersisted?: boolean; agent?: boolean; cause?: string | null },
): Promise<void> {
	if (plan.persistence.discarded) throw plan.persistence.discarded;
	if (implementationActive(plan)) throw new ImplementationActiveError();
	if (
		(plan.document.titleKey !== undefined || plan.persistence.documentTitles)
		&& candidate.document.titleKey === undefined
	) {
		if (
			plan.document.titleKey !== undefined
			&& room.titleText(candidate.document) !== undefined
		) {
			room.trackTitle(candidate.document);
		}
		let normalized = room.enableTitle(
			candidate.document,
			room.titleText(plan.document) ?? plan.persistence.committedTitle,
		);
		if (normalized) {
			mutation = {
				...normalized,
				update: mutation ? Y.mergeUpdates([mutation.update, normalized.update]) : normalized.update,
			};
		}
	}
	let source = room.project(candidate.document);
	if (!mutation && source !== room.project(plan.document)) {
		throw new Error("staged document changed without a mutation");
	}
	if (mutation) candidate.document.seq++;
	if (source !== plan.persistence.committedSource) candidate.revision++;
	let operationId = mutation
		? `server:${candidate.document.epoch}:${
			createHash("sha256").update(mutation.update).digest("hex")
		}`
		: `state:${crypto.randomUUID()}`;
	plan.persistence.cause = options?.cause;
	try {
		await commitHosted(
			plan,
			mutation?.update,
			operationId,
			capture(candidate),
			false,
			[],
			options?.notifyDocumentPersisted !== false,
		);
	} finally {
		plan.persistence.cause = undefined;
	}
	if (mutation) {
		Y.applyUpdate(plan.document.doc, mutation.update);
		await room.settle();
	}
	if (candidate.document.titleKey !== undefined) room.trackTitle(plan.document);
	plan.document.seq = candidate.document.seq;
	plan.revision = candidate.revision;
	plan.records = candidate.records;
	plan.threads = candidate.threads;
	plan.questions = candidate.questions;
	plan.conversationPlan = candidate.conversationPlan;
	plan.pendingCardActions = candidate.pendingCardActions;
	plan.conversationPlanPendingEffects = candidate.conversationPlanPendingEffects;
	plan.conversationPlanEffects = candidate.conversationPlanEffects;
	plan.plannerTitle = candidate.plannerTitle;
	if (candidate.titleChosen) plan.titleChosen = true;
	if (mutation) {
		try {
			broadcast(server, roomId, {
				kind: "plan:update",
				ts: 0,
				epoch: plan.document.epoch,
				update: encode(mutation.update),
				seq: plan.document.seq,
				...(options?.agent ? { agent: true as const } : {}),
			});
		} catch (err) {
			console.error("[plan] could not broadcast a persisted update:", err);
		}
	}
	announceTitle(plan);
}

export async function rewrite(
	plan: Plan,
	nextSource: string,
	/** An MCP rewrite's idempotency record; a restore from history has none. */
	record: ((source: string, revision: number) => McpUpdateRecord) | undefined,
	/**
	 * The person whose MCP client sent the rewrite, so history can credit them; null for one made as
	 * nobody (a Planner's call in no live turn), which nobody caused.
	 */
	author?: string | null,
): Promise<edit.Result> {
	if (plan.persistence.discarded) throw plan.persistence.discarded;
	if (implementationActive(plan)) throw new Error("implementation is active");
	let before = room.project(plan.document);
	let document = await room.restore(
		plan.document.epoch,
		Y.encodeStateAsUpdate(plan.document.doc),
		before,
		[],
	);
	if (plan.document.titleKey !== undefined) room.trackTitle(document);
	document.seq = plan.document.seq;
	let candidate: Plan = {
		...plan,
		document,
		records: new Map(plan.records),
		threads: new Map(plan.threads),
		outlines: new Map(plan.outlines),
		mcpUpdates: [...plan.mcpUpdates],
	};
	try {
		Questions.rebase(candidate);
		Comments.rebase(candidate);
		// A reviewed link whose blocks the rewrite left alone stays reviewed.
		let reviewed = Questions.snapshot(candidate);
		let sections = Questions.sections(candidate);
		let outcome = edit.replace(candidate, plan.revision, nextSource);
		if (outcome.ok && plan.persistence.documentTitles) room.trackTitle(document);
		if (!outcome.ok) return outcome;
		let source = room.project(document);
		let changed = source !== before;
		if (changed) {
			Questions.rebase(candidate);
			Questions.invalidate(candidate, "plan_changed", reviewed);
			Questions.keepOwnLinked(candidate, sections);
			Comments.rebase(candidate);
			Comments.invalidate(candidate, "plan_changed");
		} else {
			candidate.records = plan.records;
			candidate.threads = plan.threads;
		}
		if (outcome.mutation) document.seq++;
		if (source !== plan.persistence.committedSource) candidate.revision++;
		let recorded = record?.(source, candidate.revision);
		if (recorded) candidate.mcpUpdates.push(recorded);
		let operationId = outcome.mutation
			? `server:${document.epoch}:${
				createHash("sha256").update(outcome.mutation.update).digest("hex")
			}`
			: `state:${crypto.randomUUID()}`;
		let captured = {
			...capture(candidate),
			finalizeTitleReceipt: recorded !== undefined && candidate.document.titleKey !== undefined,
		};
		plan.persistence.author = author ?? undefined;
		plan.persistence.cause = author === null ? null : undefined;
		plan.persistence.newSession = record === undefined;
		try {
			await commitHosted(plan, outcome.mutation?.update, operationId, captured);
		} finally {
			plan.persistence.author = undefined;
			plan.persistence.cause = undefined;
			plan.persistence.newSession = undefined;
		}
		if (recorded && captured.finalizeTitleReceipt) {
			let receipt = (captured.sidecar as unknown as { mcpUpdates: McpUpdateRecord[] }).mcpUpdates
				.at(-1)!;
			recorded.document = receipt.document;
		}
		if (outcome.mutation) {
			Y.applyUpdate(plan.document.doc, outcome.mutation.update);
			await room.settle();
		}
		if (candidate.document.titleKey !== undefined) room.trackTitle(plan.document);
		plan.document.seq = document.seq;
		plan.revision = candidate.revision;
		if (recorded) plan.mcpUpdates.push(recorded);
		plan.outlines = candidate.outlines;
		if (changed) {
			Questions.rebase(plan, before);
			Questions.invalidate(plan, "plan_changed", reviewed);
			Questions.keepOwnLinked(plan, sections);
			Comments.rebase(plan);
			Comments.invalidate(plan, "plan_changed");
		}
		if (outcome.mutation) {
			try {
				broadcast(plan.server, plan.id, {
					kind: "plan:update",
					ts: 0,
					epoch: plan.document.epoch,
					update: encode(outcome.mutation.update),
					seq: plan.document.seq,
					agent: true,
				});
			} catch (err) {
				console.error("[plan] could not broadcast a persisted update:", err);
			}
		}
		announceTitle(plan);
		return outcome;
	} finally {
		document.doc.destroy();
	}
}

/**
 * Relay what the agent just did, so a reader can be shown where.
 *
 * Indices become anchors here rather than in the edit engine: only the live
 * document can say where a block is in the collaborative history, and only
 * these survive somebody else editing between this frame being sent and the
 * browser painting it.
 *
 * Sent after the update that created the blocks it names, which is what makes
 * it resolvable at the other end. Guarded whole, and silent on failure: this
 * is decoration, and a room that dropped an edit over a mark nobody would
 * have noticed would be a poor trade.
 */
export function changes(
	plan: Plan,
	server: Server<SocketData>,
	roomId: string,
	found: edit.Change[],
	options?: { cursor?: boolean; attribution?: Wire.ChangeAttribution },
): void {
	if (found.length === 0) return;

	try {
		let digests = room.digests(plan.document);
		let anchor = (index: number): Wire.Anchor | undefined => {
			let digest = digests[index];
			return digest === undefined ? undefined : room.anchorAt(plan.document, index, digest);
		};
		let gap = (spot: edit.Spot): Wire.Gap | undefined => {
			let at = anchor(spot.index);
			return at && { at, side: spot.side };
		};

		let wired: Wire.Change[] = [];
		// The furthest down the plan this batch reached, of what could be
		// anchored — where the agent leaves its cursor.
		let last: number | undefined;

		for (let change of found) {
			if (change.kind === "removed") {
				let at = gap(change.at);
				if (at) {
					wired.push({ kind: "removed", at, blocks: change.blocks });
					last = change.at.index;
				}
				continue;
			}

			let at = anchor(change.index);
			if (!at) continue;
			if (change.kind === "added") {
				wired.push({ kind: "added", at, type: change.type, preview: change.preview });
				last = change.index;
				continue;
			}

			// Both ends or neither: a move shown only where it landed reads as
			// new prose, and shown only where it left reads as a deletion.
			let from = gap(change.from);
			if (from) {
				wired.push({ kind: "moved", at, from, type: change.type, preview: change.preview });
				last = change.index;
			}
		}

		if (wired.length === 0) return;
		broadcast(server, roomId, {
			kind: "plan:changes",
			ts: 0,
			epoch: plan.document.epoch,
			changes: options?.attribution
				? wired.map(change => ({ ...change, attribution: options.attribution }))
				: wired,
		});

		// Read off the same pass, deliberately. Working it out separately could
		// disagree, and then the cursor would point at one block while the
		// marks described another.
		if (last !== undefined && options?.cursor !== false) attend(plan, server, roomId, last);
	} catch (err) {
		console.error("[plan] could not say what the agent changed:", err);
	}
}

/** Relay the current relationship snapshot to the whole room. */
export function anchors(
	plan: Plan,
	server: Server<SocketData>,
	roomId: string,
): void {
	let prose = Questions.prose(plan);
	broadcast(server, roomId, {
		kind: "plan:anchors",
		ts: 0,
		epoch: plan.document.epoch,
		widgets: Questions.anchors(plan),
		threads: Comments.anchors(plan),
		prose,
	});
	// Other post-commit callers also rebase prose; repeat metadata so none can
	// publish a stale collapse state after an edit or rewrite.
	for (let item of prose) {
		try {
			Questions.announce(plan, server, roomId, item.widget);
		} catch (err) {
			console.error("[plan] could not announce decided prose metadata:", err);
		}
	}
}

/**
 * How often to repeat the agent's cursor.
 *
 * Comfortably inside the thirty seconds after which a peer drops a state it
 * has not heard about. Ours rather than the awareness library's, because a
 * cursor that quietly disappears partway through a long turn is not a failure
 * anybody would think to attribute to a renewal cadence changing underneath.
 */
const RENEW_MS = 10_000;

/**
 * The colour of the agent's cursor.
 *
 * A graphite, deliberately outside the palette `packages/editor/src/cursor.ts`
 * hands to people: the agent is not one of them, and a cursor that looked like
 * a colleague's would be read as one. Literal rather than a theme token
 * because Lexical validates it with `CSS.supports` and writes it inline, so a
 * `var()` would resolve against the wrong scope or not at all.
 *
 * Duplicated across the package boundary rather than shared for one string. If
 * the palette there ever grows a slate, this is what it must not collide with.
 */
const AGENT_COLOR = "#475569";

/**
 * Put the agent's cursor where it just edited.
 *
 * Presence rather than a record: it says the agent is working here now, which
 * is why it is broadcast rather than held, and why it does not wait to be
 * seen the way the marks do. Somebody scrolled elsewhere is not shown it at
 * all — that is what the marks and the chips are for.
 */
function attend(
	plan: Plan,
	server: Server<SocketData>,
	roomId: string,
	block: number,
): void {
	// The last turn may still be counting down to taking the cursor away. It is
	// about to be somewhere new, so that removal is no longer the truth.
	clearTimeout(plan.chat.lingering);
	plan.chat.lingering = undefined;

	let position = room.endOf(plan.document, block);
	let update = presence.attend(plan.presence, {
		name: MENTION.slice(1),
		color: AGENT_COLOR,
		focusing: true,
		agent: true,
		anchorPos: position,
		focusPos: position,
		awarenessData: {},
	});

	broadcast(server, roomId, {
		kind: "plan:awareness",
		ts: 0,
		epoch: plan.document.epoch,
		update: encode(update),
	});

	// Restarted, not stacked: an agent that edits twice in a turn should not
	// end up with two intervals repeating its cursor.
	clearInterval(plan.attention);
	plan.attention = setInterval(() => {
		let renewed = presence.renew(plan.presence);
		if (!renewed) return;
		broadcast(server, roomId, {
			kind: "plan:awareness",
			ts: 0,
			epoch: plan.document.epoch,
			update: encode(renewed),
		});
	}, RENEW_MS);
}

/** Take the agent's cursor down, and stop repeating it. */
export function release(plan: Plan, server: Server<SocketData>, roomId: string): void {
	clearInterval(plan.attention);
	plan.attention = undefined;

	let update = presence.release(plan.presence);
	if (!update) return;

	broadcast(server, roomId, {
		kind: "plan:awareness",
		ts: 0,
		epoch: plan.document.epoch,
		update: encode(update),
	});
}

/** Relay presence verbatim, and remember it for whoever joins next. */
export function awareness(plan: Plan, ws: Socket, msg: Wire.Awareness): void {
	if (msg.epoch !== plan.document.epoch) return;
	presence.track(plan.presence, ws, decode(msg.update));
	relay(ws, { kind: "plan:awareness", ts: 0, epoch: plan.document.epoch, update: msg.update });
}

/**
 * Remember whether a person has the title open, or has typed in it on this connection. A drafted
 * title waits for them, and for a while after they let go.
 */
export function titling(plan: Plan, ws: object, state: { active: boolean; edited?: boolean }) {
	let titling: Titling = plan.titling ??= { people: new Map() };
	let before = titling.people.get(ws);
	let edited = !!before?.edited || state.edited === true;
	if (before?.active && !state.active) titling.releasedAt = Date.now();
	titling.people.set(ws, { active: state.active, edited });
}

/** Clear a departed member's cursors rather than leaving peers to time them out. */
export function departed(plan: Plan, ws: Socket): void {
	let left = plan.titling?.people.get(ws);
	if (left && plan.titling!.people.delete(ws) && (left.active || left.edited)) {
		plan.titling!.releasedAt = Date.now();
	}
	let update = presence.drop(plan.presence, ws);
	if (!update) return;
	relay(ws, {
		kind: "plan:awareness",
		ts: 0,
		epoch: plan.document.epoch,
		update: encode(update),
	});
}

/** Release a successfully opened document that has never been exposed to a room. */
export async function abortOpening(plan: Plan): Promise<void> {
	if (plan.timer) clearTimeout(plan.timer);
	clearInterval(plan.attention);
	let persistence = plan.persistence;
	persistence.closing = true;
	if (persistence.checkpointTimer) clearTimeout(persistence.checkpointTimer);
	persistence.checkpointTimer = undefined;
	try {
		let results = await Promise.allSettled([Chat.close(plan.chat), plan.flushing]);
		let failed = results.filter(result => result.status === "rejected");
		if (failed.length === 1) throw failed[0]!.reason;
		if (failed.length > 1) {
			throw new AggregateError(failed.map(result => result.reason), "document cleanup failed");
		}
	} finally {
		destroyResources(plan);
	}
}

/** Write anything outstanding and let go. */
export async function close(
	plan: Plan,
	options: { checkpoint?: boolean } = {},
): Promise<void> {
	if (plan.timer) clearTimeout(plan.timer);
	clearInterval(plan.attention);
	let persistence = plan.persistence;
	persistence.closing = true;
	if (persistence.checkpointTimer) clearTimeout(persistence.checkpointTimer);
	persistence.checkpointTimer = undefined;
	try {
		await Chat.close(plan.chat);
		await plan.flushing.catch(err => {
			if (!isPerDocumentRefusal(err)) throw err;
		});
		if (persistence.discarded) return;
		await commitHosted(plan, undefined, `state:${crypto.randomUUID()}`, capture(plan), true)
			.catch(err => {
				if (!(err instanceof ChannelMissing) && !(err instanceof ChannelEpochChanged)) throw err;
			});
		if (persistence.discarded) return;
		// Keep the closing checkpoint on every close except a graceful handover cut whose pre-cut
		// `settle` already checkpointed this process and left fewer than `CHECKPOINT_MAX_UPDATES`
		// trailing updates, so the next process catches up by tiny journal delta instead of snapshot.
		let skipCheckpoint = options.checkpoint === false
			&& persistence.checkpointed !== undefined
			&& persistence.sequence - persistence.journalFrom < CHECKPOINT_MAX_UPDATES;
		if (!skipCheckpoint) {
			await checkpointIfStale(plan).catch(err => {
				if (!(err instanceof ChannelMissing) && !(err instanceof ChannelEpochChanged)) throw err;
			});
		}
	} finally {
		destroyResources(plan);
	}
}

/** Current canonical source. */
export function source(plan: Plan): string {
	if (plan.persistence.discarded) return plan.persistence.committedSource;
	return room.project(plan.document);
}

/**
 * The channel record as read when the plan opened, updated when its title commits.
 * Covers immutable/lock-guarded fields (`parentChannelId`, `archivedAt` under `withDocumentLock`);
 * fields mutated outside the document lock (such as `needs` or `osFixed`) must be read from storage.
 */
export function openedChannel(plan: Plan): ChannelRecord {
	return plan.persistence.channel;
}

/**
 * The document's id and current link. A renamed top-level document also lists the links it had
 * before, which still open it, so the Planner can say which link is current from this data
 * rather than guess it from the links it has seen.
 */
export async function documentIdentity(
	plan: Plan,
): Promise<{ id: string; url: string; earlier_urls?: string[] }> {
	let channels = plan.persistence.storage.channels;
	let channel = await channels.get(plan.id);
	if (!channel) throw new Error("document is unavailable");
	let url = await documentUrl(channel, channels);
	let earlier = channel.parentChannelId ? [] : await channels.earlierSlugs(channel.id);
	return {
		id: channel.id,
		url,
		...(earlier.length
			? {
				earlier_urls: earlier.map(slug =>
					documentPath(channel.repositoryOwner, channel.repositoryName, slug)
				),
			}
			: {}),
	};
}

/** Size of the Yjs history, for the idle compaction check. */
export function size(plan: Plan): number {
	if (plan.persistence.discarded) return 0;
	return Y.encodeStateAsUpdate(plan.document.doc).byteLength;
}

export function placeResearchReference(plan: Plan, id: string): Promise<"placed" | "deferred"> {
	return exclusive(plan, async () => {
		if (plan.persistence.discarded) throw plan.persistence.discarded;
		if (implementationActive(plan)) return "deferred";
		let document = await room.restore(
			plan.document.epoch,
			Y.encodeStateAsUpdate(plan.document.doc),
			room.project(plan.document),
			[],
		);
		if (plan.document.titleKey !== undefined) room.trackTitle(document);
		document.seq = plan.document.seq;
		try {
			let mutation = room.insertResearch(document, id);
			if (!mutation) return "placed";
			try {
				await publishStaged(plan, plan.server, plan.id, { ...plan, document }, mutation);
			} catch (err) {
				if (err instanceof ImplementationActiveError) return "deferred";
				throw err;
			}
			return "placed";
		} finally {
			document.doc.destroy();
		}
	});
}

/**
 * Put an investigation's card after the block it concerns, or at the end when that block
 * can no longer be identified.
 */
export function placeInvestigationReference(
	plan: Plan,
	id: string,
	after?: { index: number; digest: string },
): Promise<room.InvestigationPlacement> {
	return exclusive(plan, async () => {
		if (plan.persistence.discarded) throw plan.persistence.discarded;
		if (implementationActive(plan)) throw new ImplementationActiveError();
		let document = await room.restore(
			plan.document.epoch,
			Y.encodeStateAsUpdate(plan.document.doc),
			room.project(plan.document),
			[],
		);
		if (plan.document.titleKey !== undefined) room.trackTitle(document);
		document.seq = plan.document.seq;
		try {
			let { mutation, placement } = room.insertInvestigation(document, id, after);
			if (!mutation) return placement;
			await publishStaged(plan, plan.server, plan.id, { ...plan, document }, mutation, {
				agent: true,
			});
			// Marked only once the update that created the card has been relayed.
			let index = room.parsed(plan.document).children.findIndex(node =>
				node.type === "mdxJsxFlowElement" && node.name === "Investigation"
				&& node.attributes.some(item => "name" in item && item.name === "id" && item.value === id)
			);
			if (index >= 0) {
				changes(plan, plan.server, plan.id, [{
					kind: "added",
					index,
					type: "Investigation",
					preview: "",
				}]);
			}
			return placement;
		} finally {
			document.doc.destroy();
		}
	});
}

export function placeExperimentReference(
	plan: Plan,
	experiment: string,
	view: string,
	decision: string,
	remove = false,
): Promise<void> {
	return exclusive(plan, async () => {
		if (plan.persistence.discarded) throw plan.persistence.discarded;
		if (implementationActive(plan)) throw new ImplementationActiveError();
		let document = await room.restore(
			plan.document.epoch,
			Y.encodeStateAsUpdate(plan.document.doc),
			room.project(plan.document),
			[],
		);
		if (plan.document.titleKey !== undefined) room.trackTitle(document);
		document.seq = plan.document.seq;
		try {
			let mutation = room.placeExperiment(document, experiment, view, decision, remove);
			if (mutation) {
				await publishStaged(plan, plan.server, plan.id, { ...plan, document }, mutation);
			}
		} finally {
			document.doc.destroy();
		}
	});
}

/**
 * Caller holds the document queue. The H1, metadata and slug commit before publication. Only
 * people rename, directly or through their coding agent, so the title is theirs from then on.
 */
export async function rename(
	plan: Plan,
	title: string,
): Promise<{ channel: ChannelRecord; changed: boolean }> {
	if (plan.persistence.discarded) throw plan.persistence.discarded;
	if (implementationActive(plan)) throw new ImplementationActiveError();
	let before = room.project(plan.document);
	let next = withDocumentTitle(before, title);
	if (next === before) {
		return { channel: (await plan.persistence.storage.channels.get(plan.id))!, changed: false };
	}
	let document = await room.restore(
		plan.document.epoch,
		Y.encodeStateAsUpdate(plan.document.doc),
		before,
		[],
	);
	if (plan.document.titleKey !== undefined) room.trackTitle(document);
	document.seq = plan.document.seq;
	let candidate: Plan = {
		...plan,
		document,
		records: new Map(plan.records),
		threads: new Map(plan.threads),
		outlines: new Map(plan.outlines),
		titleChosen: true,
	};
	try {
		let outcome = edit.replace(candidate, plan.revision, next);
		if (!outcome.ok) throw new Error("could not rename document title");
		room.trackTitle(document);
		await publishStaged(plan, plan.server, plan.id, candidate, outcome.mutation);
		return { channel: (await plan.persistence.storage.channels.get(plan.id))!, changed: true };
	} finally {
		document.doc.destroy();
	}
}

/** Caller holds the queue; unlock and restore activate a deferred legacy title without eviction. */
export async function activateTitles(plan: Plan): Promise<void> {
	if (plan.persistence.discarded) throw plan.persistence.discarded;
	if (
		!plan.persistence.documentTitles || plan.document.titleKey !== undefined
		|| implementationActive(plan)
	) return;
	let channel = await plan.persistence.storage.channels.get(plan.id);
	if (!channel || channel.archivedAt) return;
	let document = await room.restore(
		plan.document.epoch,
		Y.encodeStateAsUpdate(plan.document.doc),
		room.project(plan.document),
		[],
	);
	document.seq = plan.document.seq;
	try {
		let mutation = room.enableTitle(document, plan.persistence.committedTitle);
		await publishStaged(plan, plan.server, plan.id, { ...plan, document }, mutation);
		room.trackTitle(plan.document);
	} finally {
		document.doc.destroy();
	}
}
