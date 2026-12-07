/**
 * Chat.
 *
 * One transcript per room, shared by everyone in it, and one turn at a time.
 * A message to the agent starts a turn when it is idle; while a turn runs it is
 * posted at once and given to that turn, which reads it at its next step, where
 * the harness can take input mid-run. Otherwise it waits in line (`queue`, see
 * `message-queue.ts`), saved with the transcript, and starts a turn of its own,
 * as its sender's request, once the turns ahead of it have ended: people's
 * messages in the order they were sent, then instructions another document's
 * orchestration sent for a person (`place`), then Chopin's own turns. Only a
 * message that can no longer be read is let go, and Chat says why.
 *
 * Ordinary conversation enters bounded context for the next turn. The optional
 * initiative scheduler can also propose a turn after saved human contributions
 * become quiet; explicit Planner messages continue to start immediately.
 *
 * Every message reaching the model is prefixed with its author's handle. The
 * agent is planning with a group, and "Alice prefers X, but Bob raised Y" is
 * the kind of thing it has to be able to say back.
 */

import { createHash } from "node:crypto";
import { setDocumentNeeds } from "../experiments/needs";
import { imagePath, imageSize } from "../images/format";
import { fitImage, headerRefusal, inspectImages, STORE_REFUSAL, toolRowOutput } from "./images";
import type { ToolImage } from "./images";

import { ulid } from "@chopin/dialect";
import { chopinWords, type ClassifiedReason } from "@chopin/protocol/agent-failure";
import { ChopinTurnError, OwnerRecheckFailed, SteerUnsent } from "../harness/turn-errors";

import { PLANNER_TOOL_NAMES } from "../harness/tool-names";
import type {
	PlannerChoice,
	PlannerFiles,
	PlannerForkHooks,
	PlannerSession,
} from "../harness/session";
import { verifiedCheckout } from "../harness/atomic/checkout";
import { rememberCheckout } from "../harness/atomic/workspace";
import { plannerInstructions } from "../agent/planner";
import { AI_ACCOUNT_UNCHECKED } from "../ai/account-check";
import type { AiAccountRefusal } from "../ai/account-check";
import { refusalWhy, retryRefusalWords } from "@chopin/protocol/reasons";
import type { Refusal, RefusalCode } from "@chopin/protocol/reasons";
import {
	aiAccountUncheckedFor,
	ModelsUnreadError,
	modelsUnreadFor,
	noAiAccountFor,
	NoAiAccountTurnError,
	NoPayerError,
	PayerRefusedError,
	signedOutFor,
} from "../ai/payer";
import type { Payer } from "../ai/payer";
import type { ActiveOwnerBinding } from "../agent/active-owner";
import type { DocumentRoom, ResearchWorkspaceRequest } from "../agent/tools";
import { MEMBER_REQUEST_REQUIRED } from "../agent/new-documents";
import type { NewDocumentRequest, NewDocumentResult } from "../agent/new-documents";
import type { OrchestrateRequest, OrchestrateResult } from "../agent/orchestrate";
import type { ChildDocuments } from "./children";
import type { TellChat } from "./thread-notes";
import type { TurnModel } from "./model-choice";
import * as Service from "../plan/service";
import { instruction, PLANNER_NAME } from "@chopin/protocol/address";
import { checkMessageAttachments, refusalText } from "@chopin/protocol/attachment";
import { UNREADABLE_NOTICE } from "@chopin/protocol/model-choice";

import { attachmentLimits } from "../attachments/limits";
import { wireAttachment } from "../attachments/wire";
import {
	annotatedText,
	commandReference,
	compose,
	focusContext,
	referenceCatalog,
	remember,
} from "./address";
import { type Announcer, createNotices } from "./notices";
import { MAX_QUEUED_MESSAGES, QUEUE_FULL, type Steering, steering } from "./steering";
import {
	fromEntries,
	type KeptCaller,
	leave,
	type LetGo,
	placeOf,
	type Queued,
	renumber,
	rowOf,
	waiting as waitsInLine,
} from "./message-queue";
import type { ChannelRecord, ChatQueueRow, Lease } from "../storage/model";
import type { NeedsOutcome } from "../experiments/needs";
import type { ChatQueueStore } from "../storage/port";
import type { SignedIn } from "./sender-access";
import type { WaitingAsked } from "./line-ask";
import { ChatCommandError, ChatMentionError, ChatReferenceError } from "./references";
import {
	createJobQueue,
	DOCUMENT_CLOSED,
	finishJob,
	type JobTurn,
	safeProjection,
	SAVE_FAILED,
} from "./job-queue";
import { translateJob } from "./job-translate";
import { argsText, outputText, textOutput } from "./activity";
import { toolErrorSchema } from "@chopin/agent-link";
import { watchJobAbort } from "./job-fence";
import { JOB_TOOLS, READ_TOOLS, WRITE_TOOLS } from "../agent/job-scope";
import { guard, type HandedChat, handedChat } from "./handover";
import {
	forgetHandedTurn,
	type HandedOn,
	type HandedTurn,
	type HandedTurnEnd,
} from "../harness/remote/handed-turns";
import type { JsonValue, PlannerDecidedCall } from "../storage/model";
import type { Job, JobOutcome } from "../conversation-plan/jobs";
export type { KeptCaller, LetGo, Queued } from "./message-queue";
export type { Announcer, NoticeInput } from "./notices";
export { QUEUE_FULL } from "./steering";
export type { MemberEntry };
import { isChannelId } from "../channels/id";
import { holdsQuestion } from "../questions/records";
import { broadcast, fail, PASSING, reply, tell } from "../wire";
import { introduce } from "../people";
import { MAX_MESSAGE_BYTES } from "./limits";
import { actor, alone, contributed } from "./initiative";
import { checkPlannerReply, publishPlannerReplies } from "./reply-policy";
import { withSessionContext } from "./session-context";
import { isPlannerDisconnectedError, PlannerLinkClosedError } from "../harness/remote/link";
import {
	failureEntry,
	type FailureLine,
	failureText,
	loggedFailure,
	reasonOf,
	TOOL_UNAVAILABLE,
	turnFailureOf,
} from "./turn-failure";
import { type RetryTarget, retryTarget } from "./retry";
import { appendEntries, snapshotSeq, takeOut } from "./chronology";
import { newestPage, pageBefore } from "./pages";
import { READER_INSTRUCTIONS } from "./reaction-instructions";
import type { InitiativeSchedule } from "./initiative-schedule";

import type { Server } from "bun";
import type { TextStreamPart, ToolSet } from "ai";
import type { Chat as Wire, ConversationPlan, Request } from "@chopin/protocol";
import type { Config } from "../config";
import type { Decide } from "../conversation-plan/decisions";
import type { HostedAuth } from "../auth/routes";
import type { HostedRepository } from "../agent/repository";
import type { JobService } from "../jobs/service";
import type { Plan } from "../plan/service";
import type { Focus, Said } from "./address";
import type { ReferenceService } from "./references";
import type { Socket, SocketData } from "../wire";
import type { ToolError } from "@chopin/agent-link";

/** Beyond this, Chopin's own turns waiting behind a running one are a backlog nobody will read. */
const MAX_QUEUE = 20;
const MAX_PENDING_SENDS = 20;
const MAX_SESSION_REFERENCES = 50;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FINGERPRINT = /^sha256:[0-9a-f]{64}$/;

type Delivery = {
	destination: Wire.Destination;
	requestFingerprint: string;
	canonicalFingerprint: string;
};

/**
 * What the server keeps on an entry and clients never see: how a member's message was delivered,
 * whether the Planner wrote an agent entry in answer to a reaction, and which reading of a
 * reaction already got its answer. What a message waiting in line needs is kept apart
 * (`ChatQueueStore`), so nothing on an entry names its sender's session.
 */
type MemberEntry = Wire.Entry & {
	delivery?: Delivery;
	viaReaction?: true;
	answeredIntents?: string[];
	recovery?: Recovery;
	/**
	 * Set, once its row is saved, while the turn answering this message runs, and saved with the
	 * transcript: a process that dies without ending the turn leaves it, so the next one knows whose
	 * message the reply it cut off was answering (`restore`). It names the entry the turn's own
	 * entries come after: a reply to an earlier message can come after this one, when this one was
	 * sent while that turn ran.
	 */
	turnRunning?: string;
	/**
	 * Set, and saved, before the first call of that turn that may change something runs: a process
	 * that takes over after this one died never runs the message again as at first (`crashCut`).
	 */
	turnWrote?: true;
	/**
	 * Set, and saved with the message, as it is given to the running turn, until that turn has ended
	 * with it taken, or it falls back to a turn of its own or to the line: a process that dies before
	 * then leaves it, and the next one says the message may not have been read (`unconfirmed`), never
	 * nothing.
	 */
	turnGiven?: true;
	/**
	 * Set, and saved with the message, while its sender's Retry of its failed reply waits in line for
	 * its machine (`holdRetry`): its turn then runs the message again as a Retry does, in any process,
	 * and its hour of waiting counts from `since`, in seconds, when the Retry was selected, not from
	 * when the message was sent. Never sent to a client.
	 */
	heldRetry?: { since: number };
	/**
	 * The remote turn armed as it ran (`turn-reattach`) whose end was saved with this entry: the
	 * message it answered, or else its last entry. A process that takes over finds the reply whole
	 * and does not take the turn back.
	 */
	endedTurn?: string;
};

/**
 * What a restart's cut did with a person's message whose reply it cut off: sent it back to wait in
 * line (`pending`) for the next process to pick up once, by running it again as at first (`retry`,
 * when the cut attempt called nothing but reads) or by going on from the agent's saved session
 * (`continue`, when it called a write and its harness keeps one). Kept with the transcript, so a
 * message is picked up once however many restarts follow.
 */
type Recovery = {
	attempts: number;
	kind: "retry" | "continue";
	/** The cut's notice, which a retry takes out with the attempt. */
	notice: string;
	/** The entry the cut attempt's own entries come after, where it was known (`turnRunning`). */
	since?: string;
	pending?: true;
};

/** How long the agent's cursor stays where it finished, after a turn ends. */
const LINGER_MS = 5_000;

/**
 * One of Chopin's own turns waiting for the running turn to end: a background job, or an
 * instruction the server wrote that nobody typed. A person's message is never here: it starts a
 * turn, is given to the one running, or waits in line (`Chat.queue`) ahead of all of these. A turn
 * handing a person's saved Decision answer to the Planner can be, and is still their request when
 * it runs (`requester`).
 *
 * `spent` is asked, just before the turn would run, whether somebody else has
 * already done the work. It is a function rather than a flag because the answer
 * is only knowable at that moment.
 */
export type Waiting = {
	id: string;
	handle: string;
	text: string;
	signal?: AbortSignal;
	readiness?: boolean;
	spent?: () => boolean;
	/** The comment thread this turn was started to act on, if one was. */
	thread?: string;
	/** Told how the turn went, before the next one starts; see `Instruction`. */
	ended?: Instruction["ended"];
	started?: Instruction["started"];
	/** Login session whose Copilot entitlement owns this turn. */
	sessionId?: string;
	/** A background turn, resolved only after its scope is cleaned up. */
	job?: JobTurn;
	/** The child the turn is about. */
	focus?: Focus;
	/** The images and files sent with this message, which its entry shows once it is in Chat. */
	attachments?: Wire.Attachment[];
	/** The child holding `thread`, when the thread is not in this document. */
	threadChannel?: string;
	/** See `Instruction`. */
	quiet?: boolean;
	reader?: Instruction["reader"];
	authorize?: Instruction["authorize"];
	requester?: Instruction["requester"];
	answered?: Instruction["answered"];
};

/** A request for implementation tasks, live while its turn runs. */
export type TaskDraft = {
	id: string;
	planRevision: number;
	state: "running";
	/** Who asked for it, whose AI accounts its turn runs on. */
	by?: Payer;
	/** The running turn, once it has begun. */
	turn?: string;
	/**
	 * In-memory listeners called once after the draft turn finishes and persists, with the words
	 * Chat said when it failed.
	 */
	ended?: Array<(failure?: string) => void>;
};

export type ActiveMemberRequest = {
	entryId: string;
	userId: string;
	handle: string;
	text: string;
	claimantSessionId: string | undefined;
	turnId: string;
	lifecycle: number;
	focus?: Focus;
};

/**
 * The person a turn is a request of though they typed nothing in Chat: whoever saved the Decision
 * answer it hands to the Planner (`answerInstruction`).
 */
export type Requester = {
	userId: string;
	handle: string;
	/** The browser login they saved it from, asked first when their access is checked again. */
	claimantSessionId?: string;
	/** Whether the answer they saved is still the decision's; once not, the turn is no one's. */
	stands: () => boolean;
	/** When they saved it, in server milliseconds. */
	at?: number;
};

/** `retry` runs the message's turn again after it failed: the same message, once in context. */
type MemberRequest = Pick<ActiveMemberRequest, "entryId" | "userId" | "focus"> & {
	retry?: true;
	/**
	 * The document whose orchestration sent it, so its turn is not this person's own request; see
	 * `Orchestrated`.
	 */
	orchestrated?: string;
	/** Told once that the turn started (`true`), or why it was let go of before it could. */
	delivered?: (started: true | LetGo) => void;
	/**
	 * Picks up a reply a restart cut off after it called a write: what the agent is told in place of
	 * the message, which its saved session already holds.
	 */
	continued?: string;
	/**
	 * The row its running turn needs is already saved, and the message marked running: by the send,
	 * instruction or Retry that started it, or kept from the line.
	 */
	rowKept?: true;
	/**
	 * A message a restart sent back (`pickUp`): whether its sender is still signed in is asked again
	 * just before its prompt goes out, after every wait of the turn's start.
	 */
	sentBack?: true;
	/**
	 * An MCP caller's instruction kept while a machine started the Planner (`KeptCaller`): whether its
	 * caller still stands is asked again just before its prompt goes out, after every wait of the
	 * turn's start, its session's opening included.
	 */
	caller?: KeptCaller;
};

/** How a turn started by an instruction finished, for whoever started it. */
export type Ended = {
	/** `skipped` means it never ran, because it was spent or withdrawn first. */
	status: "done" | "stopped" | "failed" | "skipped";
	/**
	 * It never reached the Planner because this process began stopping: nothing of it was sent, so
	 * the next process may send it, once.
	 */
	unsent?: true;
	/** The last thing the Planner said in Chat during the turn, if anything. */
	text?: string;
};

/** What a turn other than a message needs to say about itself. */
export type Instruction = {
	/** Cancels only this server-authored turn when its initiating context becomes stale. */
	signal?: AbortSignal;
	/** Server-authored review of blockers; never supplies an explicit member research request. */
	readiness?: boolean;
	spent?: () => boolean;
	thread?: string;
	/**
	 * Awaited once the turn has been persisted and before the next one starts,
	 * so whatever it records lands before anything the next turn does. Also
	 * called, with `skipped`, for a turn that never runs.
	 */
	ended?: (outcome: Ended) => void | Promise<void>;
	/** Called when the turn begins running, so its owner knows what it was shown. */
	started?: () => void;
	/** Shown on the transcript notice, so Chat can draw it as a comment card. */
	comment?: NonNullable<Wire.Entry["comment"]>;
	/** The child the turn is about; named ahead of the prompt like a member's focus. */
	focus?: Focus;
	/** The child holding `thread`, when the thread is not in this document. */
	threadChannel?: string;
	/** Its notice says why it runs, and its text is for the Planner alone. */
	quiet?: boolean;
	/**
	 * The transcript notice's id, stable across restarts: a turn whose notice Chat already shows
	 * was started before and is not started again.
	 */
	notice?: string;
	/**
	 * Marks an instruction a person asked for: a comment note sent to Chopin, or an automatic
	 * follow-up an MCP caller asked for. While a turn runs it is refused, not held, as a message is
	 * only when the harness can take it mid-run, which an instruction that needs a turn of its own
	 * never can.
	 */
	asked?: true;
	/**
	 * The Chat held for this instruction since it was admitted (`reserveTurn`): its turn starts in
	 * that hold, whatever else asked for a turn meanwhile.
	 */
	reservation?: Reservation;
	/** Answers a reader's reaction: no tools, no owner claimed, the writers' kept session untouched. */
	reader?: true;
	/** Asked as the turn starts, long after it may have been queued; `false` ends it unrun. */
	authorize?: () => Promise<boolean>;
	/** Awaited just before the turn's prompt first goes out; `false` stops the turn there, unsent. */
	sending?: () => Promise<boolean>;
	/** Told once whether the turn's prompt went out: see `Sent`. */
	sent?: (sent: Sent) => void;
	/**
	 * The person whose saved Decision answer this turn hands to the Planner. The turn is their
	 * request, as a turn their Chat message starts is: `create_document` and `orchestrate` act for
	 * them, with their own login and write access checked again when the tool runs. Set only when
	 * people saved every answer the turn carries in a browser in this process, each within
	 * `SAVER_TTL_MS` (`answerInstruction`); a turn with an agent's answer, Chopin's own or one handed
	 * over after a restart has none. A turn that has one still waits for the running turn, as
	 * Chopin's own do.
	 */
	requester?: Requester;
	/**
	 * Set on a turn that hands saved Decision answers to the Planner: the first person who answered,
	 * whoever's request it is. Its answers count as delivered once it is accepted, so an
	 * orchestrated instruction never stops it and waits behind it instead. It grants no rights.
	 */
	answered?: string;
	/**
	 * The person whose action set this turn off, whose AI accounts its models run on (see
	 * `Chat.payer`); `requester` is one where this is absent. It grants no rights. A turn with
	 * neither runs no model where launches are each person's own.
	 */
	payer?: Payer;
	/**
	 * The id alone of the person `payer` would name, where only that is known (a build's or an
	 * investigation's starter, the editor of a revision): they are found as the turn starts.
	 */
	payerId?: string;
};

/**
 * A child room's way to its root's Chat, which is the only one.
 *
 * Each call opens the root's room and re-asks storage that the child still
 * belongs to it, so a child that moved, or a root that went away, refuses.
 */
export type RootChat = {
	id: string;
	/** Whether the root's Chat can take the turn now, opening the root's room if needed. */
	admission(): Promise<"running" | "off" | "busy">;
	/**
	 * As `admission`, and where it can, holds the root's Chat, and its room, for the turn until
	 * `instruct` starts it with the hold or the hold is let go (`reserveTurn`).
	 */
	reserve(): Promise<{ admitted: "running" | "off" | "busy"; reservation?: Reservation }>;
	/** An explicit Planner turn on the root's Chat about a thread in this child. */
	instruct(handle: string, text: string, said: string, about: Instruction): Promise<void>;
	/** Whether the root's Chat is running a turn for this child's thread. */
	working(thread: string): boolean;
};

/** Tell an instruction's owner how it went; their failure is theirs, not the turn's. */
async function report(about: Instruction | undefined, outcome: Ended): Promise<void> {
	if (!about?.ended) return;
	try {
		await about.ended(outcome);
	} catch (err) {
		console.error("[chat] an instruction's end could not be recorded:", err);
	}
}

/**
 * Set once the process is on its way out: no turn starts from then on, and a request that would
 * have started one is not answered, so its browser sends it again to the next process.
 */
let startsHeld = false;

/** Stop starting turns. Pass `false` to start them again; only a test does. */
export function holdStarts(held = true): void {
	startsHeld = held;
}

/** Whether the process has stopped starting turns. */
export function startsAreHeld(): boolean {
	return startsHeld;
}

/**
 * What a Chat that has closed says to a request. A process that is stopping says nothing at all:
 * the request was not taken, its browser keeps it and sends it again, with the same id, to the
 * next process, and a refusal now would show a message that is about to be delivered as one that
 * could not be sent.
 */
function refuseClosed(ws: Socket, rid: string): void {
	if (!startsHeld) fail(ws, rid, "chat is closed", PASSING);
}

/**
 * Whether Chopin's own turns waiting behind a running one are a backlog. Background jobs wait
 * beside them and do not count, so one of them never makes another fail.
 */
/** What marks an agent entry written while the turn answering a reaction runs. */
function answeringReaction(chat: Chat): { viaReaction?: true } {
	return chat.reactionTurn !== undefined && chat.reactionTurn === chat.turn?.id
		? { viaReaction: true }
		: {};
}

export function full(chat: Chat): boolean {
	return chat.waiting.filter(item => !item.job).length >= MAX_QUEUE;
}

/**
 * Whether a turn is running, or being started, or none may start, or messages wait in line for
 * the Chat: nothing new starts ahead of them.
 */
function occupied(chat: Chat): boolean {
	return engaged(chat) || startsHeld;
}

/**
 * Whether a turn is running, or being started, or messages wait in line for the Chat: what keeps a
 * new turn from starting on any process, a stopping one or not.
 */
function engaged(chat: Chat): boolean {
	return chat.busy || !!chat.starting || lineAhead(chat) || !!chat.lining || !!chat.givingCount;
}

/**
 * Cuts off the turn running now because the process is restarting: says so in the Chat, then
 * stops it. It is not run again here, because it may already have changed the document. A person's
 * message whose reply it cuts off waits in line again for the next process to pick up once
 * (`requeueCut`), where that is safe.
 */
export function interrupt(chat: Chat, notice: ClassifiedReason): void {
	if (!chat.busy || !chat.turnController || chat.turnController.signal.aborted) return;
	chat.interruption = notice;
	chat.restartCut = true;
	chat.stopCause = "a restart interrupted the turn";
	chat.turnController.abort();
}

/** The person's message the running turn answers, as Chat keeps it for the next process. */
function heldRequest(chat: Chat): HandedChat["request"] {
	let request = chat.activeRequest;
	if (!request) return undefined;
	return {
		entryId: request.entryId,
		userId: request.userId,
		...(request.claimantSessionId ? { claimantSessionId: request.claimantSessionId } : {}),
		...(request.focus ? { focus: request.focus } : {}),
	};
}

/**
 * What a remote turn armed as it starts (`turn-reattach`) keeps of Chat, for the process that takes
 * it back after this one is killed: who it answers and runs for, and that its reply is written
 * again from its first frame (`rebuild`). The sequence its entries come after is the one the
 * transcript had given out when the turn `turn` was first asked for, read again for the decisions
 * it opened since. Undefined where the turn may not be handed on (`handable`).
 */
export function armedChat(chat: Chat, turn: string): HandedChat | undefined {
	let running = chat.turn;
	if (!chat.handable || !running || chat.closed) return undefined;
	if (chat.armed?.turn !== turn) chat.armed = { turn, afterSeq: snapshotSeq(chat) };
	let request = heldRequest(chat);
	return {
		turn: { ...running },
		messageIds: [],
		toolEntries: [],
		...(request ? { request } : {}),
		...(chat.answering ? { answering: chat.answering } : {}),
		...(chat.payer ? { payer: chat.payer } : {}),
		captured: [...chat.captured ?? []],
		...(chat.givenTaken?.size ? { given: [...chat.givenTaken] } : {}),
		entries: [],
		guard: guard([], []),
		rebuild: { afterSeq: chat.armed.afterSeq, documentChat: true },
	};
}

/**
 * The process is restarting: hands the turn running now to the next process instead of cutting it
 * off, where its harness can keep it running (a remote client that offered `turn-handover`) and
 * nothing in this process waits on its end (`handable`). Its writes already asked for finish here,
 * applied or refused, and its client is told to keep it running; Chat leaves its reply and its rows
 * as they are, commits them, and returns what the next process needs to go on with it in the same
 * entries. A turn held open for a client the process before handed it to is passed on as it is.
 * Undefined when the turn cannot be handed over, for the caller to cut it off.
 */
export async function handOver(chat: Chat, withinMs: number): Promise<HandedChat | undefined> {
	if (chat.closed || !chat.busy) return undefined;
	let waiting = chat.adopting;
	if (waiting && waiting.handed.state === "waiting") {
		chat.busy = false;
		return waiting.chat;
	}
	let taking = chat.taking;
	if (taking && !taking.handedOn) {
		let handed = handOn(chat, taking, withinMs);
		if (handed) return handed;
	}
	let session = chat.agent;
	let controller = chat.turnController;
	let turn = chat.turn;
	if (!chat.handable || !turn || !controller || !session?.handOver) return undefined;
	chat.handingOver = { held: false };
	// A write a hand-over kept from the document says so, and not that the turn ended.
	chat.stopCause = "Chopin restarted";
	let captured: Omit<HandedChat, "entries" | "guard"> | undefined;
	let held = await session.handOver(withinMs, () => {
		let request = heldRequest(chat);
		captured = {
			turn: { ...turn },
			...(chat.writing ? { writing: chat.writing } : {}),
			...(chat.tooling ? { tooling: chat.tooling } : {}),
			messageIds: [...chat.messageIds ?? []],
			toolEntries: [...chat.toolEntries ?? []],
			...(request ? { request } : {}),
			...(chat.answering ? { answering: chat.answering } : {}),
			...(chat.payer ? { payer: chat.payer } : {}),
			captured: [...chat.captured ?? []],
			...(chat.givenTaken?.size ? { given: [...chat.givenTaken] } : {}),
		};
		chat.handingOver = { held: true };
		controller.abort();
	});
	if (!held || !captured) {
		chat.handingOver = undefined;
		chat.stopCause = undefined;
		return undefined;
	}
	await settled(chat);
	chat.handingOver = undefined;
	// A transcript that could not be saved cannot be gone on with: its client is told to stop, and
	// the next process says the restart ended the reply.
	if (chat.closed) {
		session.abandonHandOver?.();
		return undefined;
	}
	let entries = [
		...new Set([
			...captured.messageIds.map(([, id]) => id),
			...captured.toolEntries.map(([, id]) => id),
			...captured.writing ? [captured.writing] : [],
			...captured.tooling ? [captured.tooling] : [],
		]),
	];
	let half: HandedChat = { ...captured, entries, guard: guard(chat.entries, entries) };
	session.handedChat?.(half as unknown as JsonValue);
	return half;
}

/**
 * Hands on a turn its client took back that this process's harness has not taken yet, as it came:
 * its run, if it began, stops without a word, and Chat's part goes with the turn, its guard read from
 * the entries as they are now. Undefined when the harness took the turn meanwhile.
 */
function handOn(chat: Chat, taking: Adopting, withinMs: number): HandedChat | undefined {
	let half: HandedChat = { ...taking.chat, guard: guard(chat.entries, taking.chat.entries) };
	let handed = taking.handed.handOn(withinMs, half as unknown as JsonValue);
	if (!handed) return undefined;
	taking.handedOn = handed;
	// A run that began stops at its next step, saying nothing: the turn goes on in the next process.
	chat.turnController?.abort();
	chat.busy = false;
	return half;
}

/**
 * Hands a document's running turn to the next process (`handOver`) and has it kept for that process
 * (`keep`, which writes it into the document's link hold) while this one still serves and holds the
 * writer lease. One that cannot be kept is left to nobody: this process ends it itself, saying so
 * (`notice`), and tells its client to abort it. Says whether the turn was handed over or ended so;
 * one that was not is for the caller to cut off.
 */
export async function handTurnOver(
	context: Pick<Room, "chat" | "server" | "room" | "persist">,
	keep: () => Promise<boolean>,
	withinMs: number,
	notice: ClassifiedReason,
): Promise<boolean> {
	let { chat } = context;
	let waiting = chat.adopting;
	let taking = chat.taking?.handedOn ? undefined : chat.taking;
	let session = chat.agent;
	let handed = await handOver(chat, withinMs);
	if (!handed) return false;
	if (await keep()) return true;
	if (waiting) {
		waiting.handed.end("ended");
		return true;
	}
	let handedOn = taking?.handedOn;
	await endHandedTurn(
		context,
		handedOn ? { abandonHandOver: () => handedOn.abandon() } : session ?? {},
		handed,
		notice,
	).catch(err => console.error("[chat] could not end a turn that could not be handed over:", err));
	return true;
}

/**
 * The turn handed over could not be kept for the next process: this one ends it itself while it
 * still holds the writer lease, as a cut would. Its client is told to abort it, every call left
 * running says the restart cut it off, Chat says the reply was interrupted, and that is committed.
 */
async function endHandedTurn(
	context: Pick<Room, "chat" | "server" | "room" | "persist">,
	session: Pick<PlannerSession, "abandonHandOver">,
	handed: HandedChat,
	notice: ClassifiedReason,
): Promise<void> {
	let { chat, server, room } = context;
	session.abandonHandOver?.();
	if (chat.closed) return;
	settle(chat, server, room, "a restart interrupted the turn");
	let request = handed.request;
	say(
		chat,
		server,
		room,
		failureEntry(
			notice,
			turnFailureOf({
				error: new ChopinTurnError(notice),
				interruption: notice,
				suspended: false,
				...(request ? { request: request.entryId } : {}),
				...(request?.focus ? { focus: request.focus.channelId } : {}),
			}),
			now(),
		),
	);
	await context.persist();
}

/**
 * Holds open the turn the process before handed over, which `restore` found as it committed it, for
 * its client to take back: once it does, the turn goes on in this Chat's same entries, through this
 * process's harness, and ends as any turn does. If nobody takes it back by its deadline, or its
 * client comes back without it, it ends here saying so, with what each of its writes came to.
 * Resolves once the turn has ended either way; nothing waiting in line starts before then.
 * `repository` gives the turn the document's repository as its owner reads it, once taken back.
 */
export function adopt(
	context: Room,
	repository?: () => Promise<Room["repository"] | undefined>,
): Promise<void> {
	let { chat, server, room } = context;
	let adopting = chat.adopting;
	if (!adopting) return Promise.resolve();
	if (adopting.bound) return adopting.done.promise;
	adopting.bound = true;
	let { handed, chat: half } = adopting;
	handed.bind(
		() => {
			if (chat.adopting !== adopting) return;
			chat.adopting = undefined;
			chat.taking = adopting;
			// What the turn took goes on with it: its end says how it ended for them. What was given to
			// it and not known to have reached it may never have: said to be one that may not have been
			// read, saved with what the turn saves next.
			let took = new Set(half.given);
			let given = chat.entries.filter(entry => (entry as MemberEntry).turnGiven);
			chat.givenTaken = new Set(given.filter(entry => took.has(entry.id)).map(entry => entry.id));
			unreadGiven(context, given.filter(entry => !took.has(entry.id)));
			let rebuild = half.rebuild;
			if (rebuild) {
				// Its reply is written again from its first frame, each write answered as it came to: the
				// entries the process that was killed wrote of it go.
				let gone = rebuiltEntries(chat.entries, rebuild.afterSeq);
				if (gone.length) {
					takeOut(chat, gone);
					broadcast(server, room, { kind: "chat:removed", ts: 0, ids: gone });
				}
				chat.armed = { turn: handed.held.id, afterSeq: rebuild.afterSeq };
			} // Each write of the turn says what it came to: its client hears it again now too.
			else {
				for (let call of handed.held.decided) {
					let activity = tool(chat, call.call);
					if (activity?.status === "running") publish(context, decidedRow(activity, call));
				}
			}
			let request = half.request;
			let member: MemberRequest | undefined = request
				? {
					entryId: request.entryId,
					userId: request.userId,
					...(request.focus ? { focus: request.focus } : {}),
				}
				: undefined;
			let running = (async () => {
				let found = await repository?.().catch(() => undefined);
				if (found) context.repository = found;
				await run(
					context,
					half.turn.handle,
					"",
					undefined,
					request?.claimantSessionId,
					true,
					member,
					[],
					undefined,
					adopting,
				);
			})();
			chat.running = running;
			// Cleared as it settles, as any run is: what waits for the Planner to go quiet waits on no
			// run that has ended.
			void running.finally(() => {
				if (chat.running === running) chat.running = undefined;
			}).catch(() => {});
			void running.catch(err => console.error("[chat] a turn taken back failed:", err));
		},
		why => void endAdopting(context, adopting, why),
	);
	state(chat, server, room);
	return adopting.done.promise;
}

/**
 * Nobody took back the turn held open for its client: it ends here, saying why, each of its writes
 * with what it came to and every other call cut off, and the line moves on.
 */
async function endAdopting(context: Room, adopting: Adopting, why: HandedTurnEnd): Promise<void> {
	let { chat, server, room } = context;
	if (chat.adopting !== adopting) return;
	chat.adopting = undefined;
	let { handed, chat: half } = adopting;
	forgetHandedTurn(handed);
	if (chat.closed) return adopting.done.resolve();
	// A turn kept as it ran whose end was saved is never waited on (`endedTurn`): this one's end
	// wasn't, so it is ended and said why, however little of its reply was saved. Only a transcript
	// with no entry at all had nowhere to mark a saved end, and one there says nothing either way.
	if (half.rebuild && chat.entries.length === 0) {
		adopting.done.resolve();
		await drain(context, { job: false, outcome: undefined });
		return;
	}
	for (let call of handed.held.decided) {
		let activity = tool(chat, call.call);
		if (activity?.status === "running") publish(context, decidedRow(activity, call));
	}
	chat.messageIds = new Map(half.messageIds);
	chat.toolEntries = new Map(half.toolEntries);
	settle(chat, server, room, "a restart interrupted the turn");
	chat.messageIds = undefined;
	chat.toolEntries = undefined;
	chat.writing = undefined;
	chat.tooling = undefined;
	// What was given to it may not have been read: said so, saved with its end.
	unreadGiven(context, chat.entries.filter(entry => (entry as MemberEntry).turnGiven));
	let notice = handedEnd(why, handed.login, handed.origin);
	let request = half.request;
	// Its message is no longer running: saved so with the notice, then its place in line goes, as any
	// turn's end lets go of them, so no later restart finds the message cut again.
	let marked = request
		? chat.entries.find(entry => entry.id === request.entryId) as MemberEntry | undefined
		: undefined;
	if (marked) {
		delete marked.turnRunning;
		delete marked.turnWrote;
	}
	// Its sender's own browsers hear it is theirs to retry, before the notice reaches them.
	if (request) {
		context.tellAccount?.(request.userId, {
			kind: "chat:yours",
			ts: 0,
			requests: [request.entryId],
		});
	}
	say(
		chat,
		server,
		room,
		failureEntry(
			notice,
			turnFailureOf({
				error: new ChopinTurnError(notice),
				interruption: notice,
				suspended: false,
				...(request ? { request: request.entryId } : {}),
				...(request?.focus ? { focus: request.focus.channelId } : {}),
			}),
			now(),
		),
	);
	let saved = false;
	try {
		await context.persist();
		saved = true;
	} catch (err) {
		console.error("[chat] could not save a handed-over turn nobody took back:", err);
	}
	if (marked && saved && !waitsInLine(marked, lineThread(context))) {
		await forgetRow(context, marked.id).catch(err =>
			console.error("[chat] could not let go of a message a handed-over turn answered:", err)
		);
	}
	adopting.done.resolve();
	// As any turn's end does: the line starts, or the Chat says nothing runs.
	await drain(context, { job: false, outcome: undefined });
}

/**
 * How a reply a restart cuts off can be picked up again by the next process: run again as at first
 * when every call it made only read (`READ_TOOLS`; a tool it does not name counts as a write, and so
 * does a decision it opened) and its message isn't marked as one whose turn may have changed
 * something (`turnWrote`: saved before a write runs, and from the start on a machine's Planner);
 * gone on with from the agent's saved session when it may have written and its harness keeps one (a
 * full Atomic session); otherwise not at all, and Retry is offered.
 */
function recoveryOf(context: Room, entry: MemberEntry): Recovery["kind"] | undefined {
	let { chat } = context;
	let calls = [...chat.toolEntries?.keys() ?? []].map(id => tool(chat, id)?.name);
	// Saved ahead of a change, before its call's line may be in the transcript (`aheadOfWrites`).
	let wrote = !!entry.turnWrote || (chat.captured?.size ?? 0) > 0
		|| calls.some(name => name === undefined || !READ_TOOLS.has(name));
	if (!wrote) return "retry";
	return context.config.harness === "atomic" && context.sessionForks ? "continue" : undefined;
}

/**
 * Sends the person's message whose reply a restart cut off back to wait in line, at the place it
 * was sent, with a record that the next process picks it up once (`Recovery`): its row first, then
 * its entry, which the turn's own save commits with the cut's notice (`notice`). Not when a restart
 * already sent it back once, when its line is closed, or when it cannot be picked up safely. One
 * whose prompt never went out (`unsent`) changed nothing, on any harness, and runs again as at
 * first. Says whether it did.
 */
async function requeueCut(context: Room, notice: string, unsent = false): Promise<boolean> {
	let { chat, room, server } = context;
	let request = chat.activeRequest;
	if (!request || chat.lineClosed) return false;
	let entry = chat.entries.find(value => value.id === request.entryId) as MemberEntry | undefined;
	if (!entry || entry.author.kind !== "member" || (entry.recovery?.attempts ?? 0) >= 1) {
		return false;
	}
	// A turn that sent nothing changed nothing, whatever its harness: it runs again as at first.
	let kind = unsent ? "retry" : recoveryOf(context, entry);
	if (!kind) return false;
	let item: Queued = {
		entry: entry.id,
		handle: request.handle,
		text: request.text,
		...(entry.references?.length ? { references: entry.references } : {}),
		userId: request.userId,
		...(request.claimantSessionId ? { sessionId: request.claimantSessionId } : {}),
		...(request.focus ? { focus: request.focus } : {}),
		repository: context.repository,
	};
	try {
		await saveRow(context, item);
	} catch (err) {
		console.error("[chat] could not send a message a restart cut off back to wait in line:", err);
		return false;
	}
	if (unsent) delete entry.turnWrote;
	let since = entry.turnRunning
		?? (chat.turn && chat.turn.entryOffset > 0
			? chat.entries[chat.turn.entryOffset - 1]?.id
			: undefined);
	entry.recovery = {
		attempts: (entry.recovery?.attempts ?? 0) + 1,
		kind,
		notice,
		...(since ? { since } : {}),
		pending: true,
	};
	lineUp(context, entry, item);
	chat.queue.splice(placeOf(chat.queue, item, seqOf(chat)), 0, item);
	for (let changed of renumber(chat.queue, chat.entries)) announce(server, room, changed);
	return true;
}

/**
 * What came of a reply a process cut off by dying while it ran, with no hand-over: the person's
 * message it was answering (its entry kept the mark of its running turn), that message's row, and how
 * the line can pick it up again, once, as `recoveryOf` decides for a restart's cut. A call that may
 * change something saves that it may have run before it runs (`mayHaveWritten`, from
 * `MemberEntry.turnWrote`), so what was saved never shows fewer: the saved rows of the cut attempt's
 * calls only add to it (a call they do not name as a read counts as a write). No `kind` where it
 * cannot be picked up: its row is gone, it was another document's instruction, a restart already
 * sent it back once, or it may have changed something and the agent's saved session is not kept or
 * holds none of the reply.
 */
export function crashCut(
	entries: readonly Wire.Entry[],
	rows: readonly ChatQueueRow[],
	thread: string,
	id: string,
	continues: boolean,
	mayHaveWritten = false,
	since?: string,
): { entry: MemberEntry; row?: ChatQueueRow; kind?: Recovery["kind"] } | undefined {
	let entry = entries.find(value => value.id === id) as MemberEntry | undefined;
	if (!entry || entry.author.kind !== "member") return undefined;
	let row = rows.find(value => value.thread === thread && value.entryId === id);
	if (!row) return { entry };
	if (row.orchestrated || (entry.recovery?.attempts ?? 0) >= 1) return { entry, row };
	let own = turnEntries(entries, id, thread, since);
	let wrote = mayHaveWritten
		|| own.flatMap(value => value.tools ?? []).some(call => !READ_TOOLS.has(call.name));
	// Going on from the saved session needs it to hold the message: something of the reply was saved.
	let kind: Recovery["kind"] | undefined = !wrote
		? "retry"
		: continues && own.length > 0
		? "continue"
		: undefined;
	return { entry, row, ...(kind ? { kind } : {}) };
}

/**
 * The agent's entries of the turn answering the message `id`: after it, and after `since`, the entry
 * the turn's own entries come after where it was known. A reply to an earlier message that came
 * after this one, while its turn ran, is not this turn's.
 */
function turnEntries(
	entries: readonly Wire.Entry[],
	id: string,
	thread: string,
	since?: string,
): Wire.Entry[] {
	let from = Math.max(
		entries.findIndex(entry => entry.id === id),
		since === undefined ? -1 : entries.findIndex(entry => entry.id === since),
	);
	return entries.slice(from + 1).filter(entry =>
		entry.author.kind === "agent" && (thread !== "" || entry.fromThread === undefined)
	);
}

/** What Chat says of a reply a process cut off by dying, whose message waits to be answered again. */
export function crashWaits(handle: string): ClassifiedReason {
	return chopinWords(
		`Chopin stopped during this reply, so @${handle}'s message waits to be answered again.`,
	);
}

/**
 * What the next process does with a message a restart sent back to wait in line, once, as its turn
 * starts: a retry takes the cut attempt and its notice out, and runs the message as at first; a
 * continuation tells the agent, in place of the message, what each call of the cut attempt came to,
 * as its rows say, and to finish the reply without repeating a call that took effect.
 */
function pickUp(
	chat: Chat,
	entry: MemberEntry,
	handle: string,
	thread: string,
): { removed: string[]; retry?: true; continued?: string } {
	let recovery = entry.recovery;
	if (!recovery?.pending) return { removed: [] };
	delete recovery.pending;
	let at = chat.entries.indexOf(entry);
	let notice = chat.entries.findIndex(value => value.id === recovery.notice);
	// The cut attempt's own entries: a reply to an earlier message that came after this one is not.
	let from = Math.max(
		at,
		recovery.since === undefined
			? -1
			: chat.entries.findIndex(value => value.id === recovery.since),
	);
	// A thread's answer copied into Chat meanwhile is the thread's, not the cut attempt's (`turnEntries`).
	let attempt = notice > from
		? chat.entries.slice(from + 1, notice).filter(value =>
			value.author.kind === "agent" && (thread !== "" || value.fromThread === undefined)
		)
		: [];
	if (recovery.kind === "retry") {
		return notice > at
			? { removed: [...attempt.map(value => value.id), recovery.notice], retry: true }
			: { removed: [] };
	}
	let calls = attempt.flatMap(value => value.tools ?? []).map(call =>
		`- ${call.name}: ${
			call.status === "done" ? "it completed" : (call.result ?? call.status).slice(0, 300)
		}`
	);
	// The agent's saved session may hold none of the reply: what of it was saved is given again.
	let written = attempt.map(value => value.text.trim()).filter(Boolean).join("\n\n");
	return {
		removed: [],
		continued: [
			`Chopin restarted while you were answering @${handle}'s message, given again below, and `
			+ "your reply stopped there.",
			...(written ? ["What you had written of the reply:", written.slice(-CONTINUED_WRITTEN)] : []),
			...(calls.length
				? ["What each call you made in that reply came to:", ...calls]
				: ["You had made no calls in that reply."]),
			"Finish the reply from where it stopped. Do not repeat a call that took effect; where one "
			+ "may have, read the document before you repeat it.",
		].join("\n"),
	};
}

/** How much of the cut reply's text, its end, a continuation is given again. */
const CONTINUED_WRITTEN = 4_000;

/** Resolves when the turn running now, and the ones it starts after it, have ended. */
export async function settled(chat: Chat): Promise<void> {
	await chat.running?.catch(() => {});
}

/** A document's Chats with a turn running now: its Chat's and its threads'. */
export function busyChats(chat: Chat): Chat[] {
	return [chat, ...chat.childChats?.values() ?? []].filter(each => each.busy);
}

/**
 * Whether an instruction a person asked for about a thread can run now, asked before anything is
 * saved so a note is never saved for a turn nobody will start. A turn that is running means it
 * cannot: nothing is held for the next one.
 */
export function admission(context: Pick<Room, "chat" | "config">): "running" | "off" | "busy" {
	let { chat, config } = context;
	if (!config.agent) return "off";
	return occupied(chat) ? "busy" : "running";
}

/** The Chat held for a turn a person asked for, from its admission until it starts. */
export type Reservation = {
	/** Hands the hold to the turn that starts now, in the same step. */
	take(): void;
	/** Lets the hold go when its turn will not start; what waited behind it starts. */
	release(): void;
};

/**
 * Holds the Chat for a turn a person asked for (`asked`), from the moment it is admitted until
 * `instruct` starts it: nothing else starts a turn while what was asked is saved, so a person told
 * that Chopin runs their request is never told afterwards that it was busy. Undefined, holding
 * nothing, while something already holds the Chat.
 */
export function reserveTurn(context: Room): Reservation | undefined {
	let { chat, room, server } = context;
	if (chat.closed || occupied(chat)) return undefined;
	let token = {};
	chat.busy = true;
	chat.held = token;
	let letGo = () => {
		if (chat.held !== token) return false;
		chat.held = undefined;
		chat.busy = false;
		return true;
	};
	return {
		take: () => void letGo(),
		release: () => {
			if (!letGo() || chat.closed) return;
			// Nothing ran, so nobody was shown a turn; what was told it waits behind the hold starts.
			state(chat, server, room);
			if (lineAhead(chat) || chat.waiting.length > 0) void drain(context);
		},
	};
}

/** Whether a turn is running for a thread; `channel` names the child holding it, when it is one. */
export function workingFor(chat: Chat | undefined, thread: string, channel?: string): boolean {
	// A closed Chat runs nothing more, whatever its last turn left behind.
	if (!chat || chat.closed) return false;
	return chat.acting === thread && chat.actingChannel === channel;
}

export type TurnImages = {
	work: Promise<void>;
	entry?: string;
	calls: Set<string>;
};

export type Chat = {
	initiative?: InitiativeSchedule<import("./initiative").Source>;
	initiativePaused?: boolean;
	initiativeEnabled?: boolean;
	/** Whether at most one person is in the conversation, as Chat was last told. */
	alone?: boolean;
	readiness?: boolean;
	job?: ConversationPlan.Job;
	jobOutput?: string;
	jobFailures?: number;
	jobFailureCode?: "source-shape";
	jobCalls?: Map<string, string>;
	jobToolNames?: ReadonlySet<string>;
	/** What a decision-followup job's turn last read of its scope (see `readScope`). */
	jobScopeRead?: {
		job: ConversationPlan.Job;
		turn: Wire.Turn | undefined;
		revision: number;
		scope: string;
		answersHash: string;
		source: string;
		context: string;
	};
	/** The job taken from the waiting turns while its handoff save is pending. */
	handoffJob?: JobTurn;
	/** The background job whose turn holds the Chat, until the next turn starts or the Chat is idle. */
	backgroundTurn?: JobTurn;
	/** The running job's own tool write, which a preemption lets finish so it is recorded whole. */
	jobWriting?: Promise<unknown>;
	/**
	 * Messages to the Planner waiting in line for turns of their own, in the order they start: a
	 * person's own in the order sent, then orchestrated instructions (`message-queue.ts`). Each is an
	 * entry of the transcript, saved with it, so the line outlives this process.
	 */
	queue: Queued[];
	/** Keeps the room open while anything waits in line, until the last one's turn has ended. */
	queueHold?: () => void;
	/**
	 * Rows whose entry no longer waits, let go once the Chat is resumed, each with when it was found
	 * so (`since`, on `rowAsks`' count): one written again since is not let go (`forgetRow`).
	 */
	staleRows?: Array<Pick<ChatQueueRow, "thread" | "entryId"> & { since: number }>;
	/**
	 * For each row this Chat wrote that is still there, by document, thread and message, when its
	 * latest write was asked for, on `rowAsks`' count: a stale row's delete asked for before then is
	 * not made, as it would let that row go (`forgetRow`). A row deleted since leaves it.
	 */
	rowWrites?: Map<string, number>;
	/**
	 * Who sent each member message whose turn started in this process, by account (its verified
	 * GitHub user ID): only that account may Retry the message's reply, whatever login another holds
	 * later. Kept only in this process, as nothing private rides on an entry, and across its closing
	 * the room and opening it again (`sendersOf`). After a restart, only a reply a restart cut keeps
	 * its sender, from the process before or the row its turn kept.
	 */
	senders?: Map<string, string>;
	/**
	 * Senders whose access could not be read, whose waiting messages are held until `next` (`hold`):
	 * since when, the current wait between asks, and the timer that asks again.
	 */
	heldSenders?: Map<
		string,
		{ since: number; delay: number; next: number; timer?: ReturnType<typeof setTimeout> }
	>;
	/**
	 * Set as the document is archived or deleted: no message waits in line from then on, and one
	 * that would is let go at once (`letGoQueued`), until the document is restored (`reopenLine`).
	 */
	lineClosed?: "archived" | "deleted";
	/**
	 * Messages being saved to wait in line, not in `queue` yet: while any is, nothing starts that
	 * would go ahead of it.
	 */
	lining?: number;
	/**
	 * Messages given to a turn that have not reached it yet: one whose turn ends first goes into line
	 * where it was sent, so while any is pending nothing after it starts.
	 */
	givingCount?: number;
	/**
	 * Instructions handed to a turn whose callers wait to hear whether they reached one
	 * (`InvokedEntry.delivered`). Each is told once and leaves; a Chat that closes tells every one
	 * still here, so none waits on a Chat that will start nothing more.
	 */
	deliveries?: Set<Waiter>;
	/** How often each job (by kind and target) has given way since it last finished, so it ends. */
	preemptions?: Map<string, number>;
	/** Reads reactions to the Planner's messages and starts the turns that answer them. */
	reactions?: import("./reaction-reply").ReactionResponder;
	/** The id of the running turn when it is answering a reaction. */
	reactionTurn?: string;
	reader?: true;
	entries: Wire.Entry[];
	/**
	 * Chopin's own turns waiting for the running one to end; never a person's own message nor an
	 * orchestrated instruction, which wait in `queue` ahead of them.
	 */
	waiting: Waiting[];
	/** Serializes complete member send acceptance, including asynchronous resolution and persistence. */
	sending: Promise<void>;
	/** Work admitted to the send FIFO, including the operation currently resolving. */
	pendingSends: number;
	/** Messages given to the running turn, each after the one admitted before it. */
	giving: Promise<void>;
	/**
	 * A waiting turn is being taken and has not begun, which can take a commit. Until it has,
	 * nothing else may start one: two turns would run at once, and the first to end would let a
	 * third in.
	 */
	starting?: boolean;
	/**
	 * How a person's message reaches the Planner turn that is running: set while a turn that can be
	 * talked to runs (never a background job's), and open once its session can take one.
	 */
	steering?: Steering;
	/** Messages the running turn took as they were given to it (`turnGiven`), cleared as it ends. */
	givenTaken?: Set<string>;
	/** The fallback notice the transcript last said, so a choice that stays gone is said once. */
	modelNotice?: string;
	/** Whether the composers were last told the choice could not be read, so only a change is sent. */
	modelUnreadable?: boolean;
	/** Per-turn owner for revocation and credential rotation fencing. */
	openingOwner?: { sessionId: string; generation: number; revision: number };
	/** Current session. Disposable per turn, except one kept while it waits on a question it asked. */
	agent?: PlannerSession;
	/** The Planner session kept past its turn, with its owner binding, until its questions end. */
	retained?: Retained;
	turnController?: AbortController;
	/** Fences a turn invalidated while opening or streaming. */
	lifecycle: number;
	running?: Promise<void>;
	closed: boolean;
	busy: boolean;
	/**
	 * Set while the Chat is held for a turn a person asked for that has not started yet
	 * (`reserveTurn`): `busy` keeps every other turn from starting, but nothing is running, so
	 * people are not shown a turn.
	 */
	held?: object;
	/** The transient lifecycle of the running Planner turn. */
	turn?: Wire.Turn;
	/** Private provenance for the member message driving only the current turn. */
	activeRequest?: ActiveMemberRequest;
	/**
	 * Saves, once a turn, before its first call that may change something runs, that the turn's
	 * person's message may have had something done for it (`MemberEntry.turnWrote`). Set while a
	 * person's own message's turn runs, marked as running.
	 */
	beforeWrite?: () => Promise<void>;
	/** The person whose saved Decision answer the current turn hands over, bound to it alike. */
	savedRequest?: Requester & { turnId: string; lifecycle: number };
	/**
	 * Who the running turn answers, when it is a person's own request (their message, Retry, comment
	 * note or Build), hands saved Decision answers over, or a person's message was given to it: an
	 * orchestrated instruction never cuts it short, and waits behind it instead.
	 */
	answering?: string;
	/**
	 * Who caused the running turn, whose AI accounts its models run on: the sender of its message, or
	 * the person whose action set it off (`Instruction.payer`, `JobTurn.payer`). None for a turn
	 * nobody caused, which runs no model where launches are each person's own. Only their own
	 * messages are given to it while it runs.
	 */
	payer?: Payer;
	/**
	 * Hears that the machine that runs the running turn's model has its prompt (`PlannerChannel.sent`),
	 * where its session has it later than it is asked to.
	 */
	sent?: () => void;
	/**
	 * Under `HARNESS=copilot-sdk`, the running turn's payer's GitHub token, which its Copilot calls run
	 * on. In memory only, never saved, and let go as the turn ends.
	 */
	payerToken?: string;
	/** The document whose orchestration sent the instruction the running turn was started for. */
	instructedFrom?: string;
	/**
	 * How many of Chopin's own turns orchestrated instructions stopped since one last ran to its end:
	 * at `MAX_PREEMPTIONS` the next is let finish, with the instruction starting right after it.
	 */
	interruptions?: number;
	/** Child context shared by member requests and server-authored turns. */
	focus?: Focus;
	/**
	 * The comment thread the running turn is acting on.
	 *
	 * Read by `edit_plan`, so the prose a turn writes can be recorded as what
	 * that decision produced even when the agent forgets to say so itself.
	 */
	acting?: string;
	/** The child holding `acting`, or undefined when the thread is in this document. */
	actingChannel?: string;
	/** The entry the agent is currently writing into. */
	writing?: string;
	/** The dedicated entry collecting tool calls for this turn. */
	tooling?: string;
	turnImages?: TurnImages;
	/** Pending removal of the agent's cursor, cancelled if it edits again. */
	lingering?: ReturnType<typeof setTimeout>;
	/** When each running tool call started, for its duration. */
	timings: Map<string, number>;
	/** Settles a host tool's row when its own execution ends, ahead of the harness's step-end result. */
	toolFinished?: (id: string, output: unknown, success: boolean) => void;
	/** Shows a tool's partial output as it arrives, ahead of the harness's step-end part. */
	toolProgress?: (id: string, output: unknown) => void;
	/** Text part ids are adapter-local; transcript ids are unique across turns. */
	messageIds?: Map<string, string>;
	toolEntries?: Map<string, string>;
	/** Owner identity for the running turn only. */
	owner?: { sessionId: string; generation: number; revision: number };
	/** User-facing reason an in-flight turn was interrupted, in Chopin's words. */
	interruption?: ClassifiedReason;
	/**
	 * Who or what stopped the running turn, as the lines of the calls it cut off say it: "@ana stopped
	 * the turn", "a restart interrupted the turn". Set as the turn is stopped, gone with the turn.
	 */
	stopCause?: string;
	/** Decisions the running turn opened or repeated through `open_decisions`, new or not. */
	captured?: Set<string>;
	/** Backscroll entries already represented by an opening session's bootstrap. */
	bootstrapEntries?: Set<string>;
	/** References available to `read_reference` in the active SDK session. */
	referenceCache: Map<string, Wire.Reference>;
	/**
	 * What the room has said since the agent last ran.
	 *
	 * Deliberately not persisted: a conversation the agent never saw has no
	 * claim on surviving a restart, and replaying it later would be stranger
	 * than losing it.
	 */
	backscroll: Said[];
	/**
	 * What the room said that the last turn of a message took (`entryId`), for a Retry of it, which
	 * runs it again as it began, to be given again first. Not persisted, as the backscroll isn't.
	 */
	givenBackscroll?: { entryId: string; said: Said[] };
	/** The document's live task draft: the one whose turn is running. */
	draft?: TaskDraft;
	/** Compaction markers recorded for this Chat or thread session. */
	compactions?: Wire.CompactionRecord[];
	/** True while the harness is actively compacting context. */
	compacting?: boolean;
	/** Latest context-window usage reported by the harness. */
	usage?: Wire.ContextUsage;
	/** Model context window size reported by the harness for this session. */
	contextWindow?: number;
	/** For a thread Chat: frozen top-level entries up to and including the root message. */
	forkBootstrap?: Wire.Entry[];
	/** Open thread `Chat` instances owned by this top-level Chat, closed when it closes. */
	childChats?: Map<string, Chat>;
	/** Who is writing in a root document's Chat and its threads; presence, never saved. */
	typists?: import("./typing").TypingPresence;
	/** Hears whether the Planner's turn is writing its reply in this Chat now, once it changes. */
	composing?: (turn: string, writing: boolean) => void;
	/** The turn the Planner was last said to be writing its reply in here. */
	composedTurn?: string;
	/** The running turn whose reply is out, until it writes another. */
	repliedTurn?: string;
	/** The running turn that was stopped or failed: it writes nothing more, however long it takes to end. */
	retiredTurn?: string;
	/** The last sequence given to an entry or a snapshot (`chronology.ts`). */
	lastSeq?: number;
	/** For a thread Chat: the top-level Chat an entry appended here is copied into, if it is. */
	sharedWith?: (entry: Wire.Entry) => Chat | undefined;
	/**
	 * Whether the running turn may be handed to the next process when this one restarts (`handOver`):
	 * one a person asked for, or that runs on its own, with nothing in this process waiting on its end.
	 */
	handable?: boolean;
	/** The running turn is being handed to the next process; `held` once its client was told. */
	handingOver?: { held: boolean };
	/** The running turn was cut off because the process is restarting (`interrupt`). */
	restartCut?: true;
	/**
	 * A turn the process before this one handed over, held open (`busy`) for its client to take back
	 * (`adopt`): nothing waiting in line starts beside it, and it ends honestly if nobody does.
	 */
	adopting?: Adopting;
	/**
	 * A turn its client took back, which this process's harness may not have taken yet: until its
	 * run ends, a restart that finds it not yet taken hands it on as it came (`handOver`).
	 */
	taking?: Adopting;
	/**
	 * The remote turn the running turn's link keeps armed (`turn-reattach`), and the sequence the
	 * transcript had given out when it was sent: its entries are the agent's after that.
	 */
	armed?: { turn: string; afterSeq: number };
};

/** A turn this Chat holds open for the client the process before handed it to. */
type Adopting = {
	handed: HandedTurn;
	chat: HandedChat;
	/** Whether `adopt` has bound it to the document's room. */
	bound?: true;
	/** Settles once the turn has ended here, taken back or not. */
	done: PromiseWithResolvers<void>;
	/** Handed on to the next process before this process's harness took it (`handOver`). */
	handedOn?: HandedOn;
};

export function create(): Chat {
	return {
		entries: [],
		queue: [],
		waiting: [],
		sending: Promise.resolve(),
		pendingSends: 0,
		giving: Promise.resolve(),
		busy: false,
		lifecycle: 0,
		closed: false,
		timings: new Map(),
		referenceCache: new Map(),
		backscroll: [],
	};
}

/** What a person reads when a restart ends a reply that was running, and what Chat records. */
export const RESTART_INTERRUPTED = chopinWords(
	"A restart interrupted this reply, and it was not run again. Ask again if you still want it.",
);

/**
 * What Chat says of a handed-over turn nobody took back, by why, naming the machine's owner, and
 * where they sign in again (`origin`) where their sign-in is what is missing.
 */
function handedEnd(
	why: HandedTurnEnd | undefined,
	login: string,
	origin?: string,
): ClassifiedReason {
	if (why === "signed-out") {
		return chopinWords(
			`Chopin restarted during this reply and @${login} isn't signed in to Chopin now, so it `
				+ `stopped here. Once they sign in again${origin ? ` at ${origin}` : ""}, ask again.`,
		);
	}
	if (why === "deadline") {
		return chopinWords(
			`Chopin restarted during this reply and @${login}'s machine didn't reconnect, so it `
				+ "stopped here. Ask again if you still want it.",
		);
	}
	if (why === "unnamed") {
		return chopinWords(
			`Chopin restarted during this reply and @${login}'s machine came back without it, so `
				+ "it stopped here. Ask again if you still want it.",
		);
	}
	return RESTART_INTERRUPTED;
}

/**
 * A write's row, from what came of it as the turn that made it was handed over: what it applied,
 * or that it was refused, never that it may have been applied.
 */
function decidedRow(activity: Wire.Activity, call: PlannerDecidedCall): Wire.Activity {
	let answer = answerOf(call.output);
	let cancelled = answer?.reason === "cancelled";
	let result = cancelled
		? "Not applied: Chopin restarted."
		: outputText(toolRowOutput(call.output));
	return {
		...activity,
		status: call.isError || cancelled ? "failed" : "done",
		...(result ? { result } : {}),
		rev: (activity.rev ?? 0) + 1,
	};
}

/**
 * The entries a turn kept as it ran (`turn-reattach`) wrote before its process was killed: the
 * agent's, after the sequence the transcript had given out when it was sent. The process that takes
 * the turn back writes them again from the turn's frames.
 */
function rebuiltEntries(entries: readonly Wire.Entry[], afterSeq: number): string[] {
	return entries
		.filter(entry =>
			entry.author.kind === "agent" && entry.seq !== undefined && entry.seq > afterSeq
		)
		.map(entry => entry.id);
}

/**
 * Whether a turn kept as it ran (`turn-reattach`) is one of the document's own Chat, which alone
 * takes a turn back: the message it answers is the document's, not a thread's that Chat holds a copy
 * of; and one that answers none says so (`documentChat`), as a hold an earlier release kept, which
 * armed a thread's turns too, doesn't.
 */
function documentTurn(entries: readonly Wire.Entry[], half: HandedChat): boolean {
	let request = half.request;
	if (!request) return half.rebuild?.documentChat === true;
	let asked = entries.find(entry => entry.id === request.entryId);
	return asked !== undefined && asked.fromThread === undefined;
}

/**
 * Marks the end of the armed turn `armed` as saved with the reply: on the message it answered, or
 * else on its last entry, or, for a turn that answered none and wrote nothing, on the transcript's
 * last entry. Written by the save that keeps the reply whole, so a process that takes over after
 * that save finds the turn ended and does not take it back.
 */
function markEnded(chat: Chat, armed: { turn: string; afterSeq: number }, request?: string): void {
	let entries = chat.entries;
	let at = request !== undefined
		? entries.findIndex(entry => entry.id === request)
		: entries.findLastIndex(entry =>
			entry.author.kind === "agent" && entry.seq !== undefined && entry.seq > armed.afterSeq
		);
	if (at < 0 && request === undefined) at = entries.length - 1;
	if (at < 0) return;
	entries[at] = { ...entries[at]!, endedTurn: armed.turn } as MemberEntry;
}

export type RestoreOptions = {
	/** The last sequence the transcript gave out, so what restoring adds comes after it. */
	lastSeq?: number;
	/** The document's turn the process before this one handed over, while this one holds it. */
	handed?: HandedTurn;
	/**
	 * Whether a reply that called a write can be gone on with from the agent's saved session (the
	 * atomic harness keeps one): a message whose reply a process that died cut off after a write waits
	 * in line again only then.
	 */
	continues?: boolean;
};

/**
 * Come back with what was said before.
 *
 * An entry that was still streaming when the process went away never finished, so the flag is
 * cleared, every call left running says the restart cut it off, and Chat says the reply was
 * interrupted: it is as complete as it is ever going to be. The one exception is a turn the process
 * before handed over (`handed`) whose entries are just as it committed them: it is held open for its
 * client to take back (`adopt`). A handed-over turn that is not says what each of its writes came to.
 * A reply the process before cut off by dying, with no hand-over, sends the person's message it was
 * answering back to wait in line once, as a restart's cut does (`crashCut`), where that is safe.
 */
export function restore(
	entries: Wire.Entry[],
	initiativePaused = false,
	rows: readonly ChatQueueRow[] = [],
	thread = "",
	options: RestoreOptions = {},
): Chat {
	let { handed } = options;
	let half = handed ? handedChat(handed.held.chat) : undefined;
	let rebuild = half?.rebuild;
	// A turn kept as it ran is written again from its first frame, so only the message it answers
	// must still be there; a turn handed over goes on in the very entries the guard says it left.
	let adopting = handed?.state === "waiting" && half !== undefined
		&& (rebuild
			? documentTurn(entries, half)
				&& !entries.some(entry => (entry as MemberEntry).endedTurn === handed.held.id)
			: guard(entries, half.entries) === half.guard);
	if (handed && !adopting) handed.refuse();
	let kept = new Set(
		!adopting ? [] : rebuild ? rebuiltEntries(entries, rebuild.afterSeq) : half!.entries,
	);
	let decided = new Map((handed?.held.decided ?? []).map(call => [call.call, call]));
	// The message whose turn was running: still running if it is held open here, else cut off.
	let adoptedRequest = adopting ? half!.request?.entryId : undefined;
	let answered: string | undefined;
	let since: string | undefined;
	let wrote = false;
	let cut = false;
	let rowed = new Set(rows.filter(row => row.thread === thread).map(row => row.entryId));
	let restored = entries.map(entry => {
		// A message an earlier release kept for a machine reads as an ordinary one: nothing is kept.
		let {
			streaming,
			deliveryState: _state,
			deliveryFailure: _failure,
			turnRunning,
			turnWrote,
			turnGiven,
			...rest
		} = entry as MemberEntry & { deliveryState?: unknown; deliveryFailure?: unknown };
		// Given to a turn the process that died never saw end with it: that turn may or may not have
		// read it, so it is said to be one that may not have been read, as a steer its machine didn't
		// confirm is (`unconfirmed`), never run again by itself, and its sender may send it again. A
		// turn handed to this process goes on, with what it was given still marked so (`adopt`). One
		// that fell back to the line, its row saved, waits there instead, no longer said maybe unread.
		if (
			turnGiven && (thread !== "" || entry.fromThread === undefined)
			&& !(waitsInLine(entry, thread) && rowed.has(entry.id))
		) {
			if (adopting) (rest as MemberEntry).turnGiven = true;
			else rest.unconfirmed = true;
		} else if (
			turnGiven && (thread !== "" || entry.fromThread === undefined)
		) delete rest.unconfirmed;
		if (turnRunning && entry.id === adoptedRequest) {
			(rest as MemberEntry).turnRunning = turnRunning;
			if (turnWrote) (rest as MemberEntry).turnWrote = true;
		} else if (turnRunning && (thread !== "" || entry.fromThread === undefined)) {
			answered = entry.id;
			since = turnRunning;
			if (turnWrote) wrote = true;
		}
		if (kept.has(entry.id)) return streaming ? { ...rest, streaming } : rest;
		// A thread's reply copied into Chat is the thread's to pick up, not Chat's.
		let own = thread !== "" || entry.fromThread === undefined;
		if (streaming && own) cut = true;
		if (!rest.tools?.some(tool => tool.status === "running")) return rest;
		if (own) cut = true;
		return {
			...rest,
			tools: rest.tools.map(tool => {
				if (tool.status !== "running") return tool;
				let call = decided.get(tool.id);
				return call ? decidedRow(tool, call) : {
					...tool,
					status: "failed" as const,
					result: cutOff(tool, "a restart interrupted the turn"),
					rev: (tool.rev ?? 0) + 1,
				};
			}),
		} as Wire.Entry;
	});
	if (!adopting && handed) {
		// A write the committed transcript lost still says what it came to.
		let shown = new Set(restored.flatMap(entry => entry.tools?.map(tool => tool.id) ?? []));
		let lost = [...decided.values()].filter(call => !shown.has(call.call));
		if (lost.length) {
			cut = true;
			restored.push({
				id: ulid(),
				author: { kind: "agent" },
				text: "",
				ts: now(),
				tools: lost.map(call =>
					decidedRow({ id: call.call, name: call.toolName, status: "running" }, call)
				),
			});
		}
	}
	// A message still marked as answered by a running turn: its turn's end was never saved, whether or
	// not a part of its reply was mid-way, so the process that died cut it off.
	if (!handed && answered !== undefined) cut = true;
	// A reply a process that died cut off, with no hand-over: the message it answered waits in line
	// again, at the place it was sent, for this process to pick up once, where that is safe.
	let crashed = cut && !handed && answered !== undefined
		? crashCut(restored, rows, thread, answered, !!options.continues, wrote, since)
		: undefined;
	let notice = ulid();
	if (crashed?.kind) {
		let { entry } = crashed;
		entry.recovery = {
			attempts: (entry.recovery?.attempts ?? 0) + 1,
			kind: crashed.kind,
			notice,
			...(since ? { since } : {}),
			pending: true,
		};
		entry.queued = { rev: (entry.queued?.rev ?? 0) + 1, position: 1 };
	}
	// What waited in line waits still: its turn starts once the Chat is resumed (`resume`). An entry
	// that says it waits with no row does not; a row whose entry no longer waits is let go then, but
	// for the row of a turn held open here, which goes as that turn ends.
	let line = fromEntries(restored, rows, thread);
	// Who sent the message whose reply failed last, from the row a process that a restart cut off
	// kept for it, so its Retry knows the account.
	let failedFor = restored.findLast(entry => !!entry.turnFailure)?.turnFailure?.request;
	let failedRow = failedFor === undefined
		? undefined
		: rows.find(row => row.thread === thread && row.entryId === failedFor);
	if (adoptedRequest !== undefined) {
		line.stale = line.stale.filter(row => row.entryId !== adoptedRequest);
	}
	if (crashed?.kind) renumber(line.queue, restored);
	for (let entry of line.orphans) leave(entry);
	// A sender whose access could not be read is asked again by this process.
	for (let entry of restored) {
		if (!entry.queued?.held) continue;
		let { held: _held, ...rest } = entry.queued;
		entry.queued = { ...rest, rev: rest.rev + 1 };
	}
	// Found stale now, after every write of a row asked for so far in this process.
	let found = ++rowAsks;
	let chat: Chat = {
		initiativePaused,
		entries: restored,
		queue: line.queue,
		...(line.stale.length
			? {
				staleRows: line.stale.map(row => ({
					thread: row.thread,
					entryId: row.entryId,
					since: found,
				})),
			}
			: {}),
		...(failedRow ? { senders: new Map([[failedRow.entryId, failedRow.userId]]) } : {}),
		waiting: [],
		sending: Promise.resolve(),
		pendingSends: 0,
		giving: Promise.resolve(),
		busy: false,
		lifecycle: 0,
		closed: false,
		timings: new Map(),
		referenceCache: new Map(),
		backscroll: [],
		...(options.lastSeq !== undefined ? { lastSeq: options.lastSeq } : {}),
	};
	if (adopting) {
		// Busy, so nothing in line starts beside it, until its client takes it back or it ends.
		chat.adopting = { handed: handed!, chat: half!, done: Promise.withResolvers<void>() };
		// Who sent the message it answers, which its Retry asks should it end here.
		let asked = half!.request;
		if (asked) chat.senders = new Map([[asked.entryId, asked.userId]]);
		chat.busy = true;
		chat.turn = { ...half!.turn };
		if (half!.writing) chat.writing = half!.writing;
		if (half!.tooling) chat.tooling = half!.tooling;
	} else if (crashed?.kind) {
		// Nobody is offered a Retry of a message that waits to be answered.
		let text = crashWaits(crashed.row!.handle);
		appendEntries(
			chat,
			failureEntry(
				text,
				turnFailureOf({ error: new ChopinTurnError(text), interruption: text, suspended: false }),
				now(),
				notice,
			),
		);
	} else if (cut) {
		let text = handed ? handedEnd(handed.why, handed.login, handed.origin) : RESTART_INTERRUPTED;
		// The message the cut reply answered, which its Retry runs again: the one the process before
		// handed over, or the one whose turn was running when it died.
		let request = half?.request
			?? (crashed
				? {
					entryId: crashed.entry.id,
					...(crashed.row?.focus ? { focus: crashed.row.focus } : {}),
				}
				: undefined);
		// Who sent it, which its Retry asks: from the process before, or the row its turn kept.
		let sender = half?.request?.userId ?? crashed?.row?.userId;
		if (request && sender) chat.senders = new Map([[request.entryId, sender]]);
		appendEntries(
			chat,
			failureEntry(
				text,
				turnFailureOf({
					error: new ChopinTurnError(text),
					interruption: text,
					suspended: false,
					...(request ? { request: request.entryId } : {}),
					...(request?.focus ? { focus: request.focus.channelId } : {}),
				}),
				now(),
			),
		);
	}
	if (handed && !adopting) forgetHandedTurn(handed);
	return chat;
}

function now(): number {
	return Math.floor(Date.now() / 1000);
}

function begin(chat: Chat, handle: string, entryOffset: number, quiet = false): Wire.Turn {
	let startedAt = Date.now();
	return {
		id: ulid(),
		handle,
		started: Math.floor(startedAt / 1000),
		entryOffset,
		startSeq: snapshotSeq(chat),
		startedAt,
		responded: false,
		...(quiet ? { quiet: true } : {}),
	};
}

/**
 * Says whether what is left of the running turn is for people to watch. A reply's words are all
 * out while its after-answer check runs; a repair step the check starts is work again.
 */
function quieten(chat: Chat, server: Server<SocketData>, room: string, quiet: boolean): void {
	if (!chat.turn || !!chat.turn.quiet === quiet) return;
	if (quiet) chat.turn.quiet = true;
	else delete chat.turn.quiet;
	state(chat, server, room);
}

function digest(value: string): string {
	return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function requestFingerprint(
	msg: Request<Wire.Send>,
	principalId: string,
	actor?: string,
): string {
	let references = Array.isArray(msg.references)
		? msg.references.map(value => {
			if (!value || typeof value !== "object" || Array.isArray(value)) return value;
			let item = value as unknown as Record<string, unknown>;
			return Object.keys(item).sort().map(key => [key, item[key]]);
		})
		: msg.references ?? [];
	// Appended only when present, so replays of entries saved before focus existed still match.
	let focus = (msg as { focus?: unknown }).focus;
	let attachments = (msg as { attachments?: unknown }).attachments;
	return digest(JSON.stringify([
		principalId,
		msg.to,
		msg.text,
		references,
		...(focus !== undefined ? [focus] : []),
		...(attachments !== undefined ? [{ attachments }] : []),
		...(actor ? [{ actor }] : []),
	]));
}

function canonicalFingerprint(
	destination: Wire.Destination,
	text: string,
	references: Wire.Reference[] = [],
): string {
	let targets = references.map(reference => {
		// Each kind is hashed by what makes it that reference, in a fixed order.
		let base = [reference.kind, reference.id, reference.start, reference.end, reference.label];
		switch (reference.kind) {
			case "command":
				return [...base, reference.name, reference.commandKind];
			case "heading":
				return [...base, reference.anchor, reference.level, reference.line];
			case "decision":
				return [...base, reference.decisionId];
			case "file":
				return [...base, reference.path];
			case "document":
				return [
					...base,
					reference.href,
					reference.repositoryId,
					reference.observedRevision,
					reference.channelId,
					reference.observedSourceHash,
				];
			case "research":
				return [
					...base,
					reference.href,
					reference.repositoryId,
					reference.observedRevision,
					reference.parentChannelId,
					reference.workspaceId,
				];
		}
	});
	return digest(JSON.stringify([destination, text, targets]));
}

function delivery(
	destination: Wire.Destination,
	request: string,
	text: string,
	references: Wire.Reference[] = [],
): Delivery {
	return {
		destination,
		requestFingerprint: request,
		canonicalFingerprint: canonicalFingerprint(destination, text, references),
	};
}

export function publicEntry(value: Wire.Entry): Wire.Entry {
	let {
		delivery,
		viaReaction: _via,
		answeredIntents: _answered,
		recovery: _recovery,
		turnRunning: _running,
		turnWrote: _wrote,
		turnGiven: _given,
		endedTurn: _ended,
		heldRetry: _held,
		...entry
	} = value as MemberEntry;
	return delivery?.destination === "planner" ? { ...entry, to: "planner" } : entry;
}

export function storedThreadEntry(value: Wire.Entry): Wire.Entry {
	let { viaReaction, answeredIntents, recovery, turnRunning, turnWrote, turnGiven, heldRetry } =
		value as MemberEntry;
	let kept: MemberEntry = publicEntry(value);
	if (viaReaction) kept.viaReaction = viaReaction;
	if (answeredIntents?.length) kept.answeredIntents = [...answeredIntents];
	// What a restart reads to pick up a thread's message whose reply it cut off, as in Chat.
	if (recovery) kept.recovery = { ...recovery };
	if (turnRunning) kept.turnRunning = turnRunning;
	if (turnWrote) kept.turnWrote = turnWrote;
	if (turnGiven) kept.turnGiven = turnGiven;
	if (heldRetry) kept.heldRetry = { ...heldRetry };
	return kept;
}

/**
 * Chat's transcript as it is saved. A thread's message that Chat holds a copy of (`fromThread`) is
 * one object with the thread's own, but only the thread picks it up after a restart: Chat's copy
 * keeps nothing of a turn running for it, which the thread saves with its own (`storedThreadEntry`)
 * and clears as that turn ends, whether or not Chat is saved again.
 */
export function storedChatEntries(entries: readonly Wire.Entry[]): Wire.Entry[] {
	return entries.map(entry => {
		if (entry.fromThread === undefined) return entry;
		let {
			recovery: _recovery,
			turnRunning: _running,
			turnWrote: _wrote,
			turnGiven: _given,
			...copy
		} = entry as MemberEntry;
		return copy;
	});
}

export function validateDelivery(entry: Wire.Entry): void {
	let saved = (entry as MemberEntry).delivery;
	if (saved === undefined) return;
	let keys = saved && typeof saved === "object" && !Array.isArray(saved)
		? Object.keys(saved).sort()
		: [];
	if (
		entry.author.kind !== "member" || !REQUEST_ID.test(entry.id)
		|| keys.length !== 3
		|| keys[0] !== "canonicalFingerprint"
		|| keys[1] !== "destination"
		|| keys[2] !== "requestFingerprint"
		|| (saved.destination !== "room" && saved.destination !== "planner")
		|| typeof saved.requestFingerprint !== "string" || !FINGERPRINT.test(saved.requestFingerprint)
		|| typeof saved.canonicalFingerprint !== "string"
		|| !FINGERPRINT.test(saved.canonicalFingerprint)
		|| saved.canonicalFingerprint
			!== canonicalFingerprint(saved.destination, entry.text, entry.references)
	) throw new Error("hosted channel has invalid chat delivery metadata");
}

function replay(
	chat: Chat,
	ws: Socket,
	msg: Request<Wire.Send>,
	requestId: string,
	fingerprint: string,
): boolean {
	let entries = chat.entries.filter(entry => entry.id === requestId);
	if (entries.length === 0) return false;
	let entry = entries[0]!;
	try {
		if (entries.length !== 1) throw new Error("duplicate chat request id");
		validateDelivery(entry);
	} catch {
		fail(ws, msg.rid, "chat request id conflicts with existing state");
		return true;
	}
	let saved = (entry as MemberEntry).delivery;
	// A message to the room that went to the Planner, its sender being alone, is the same message:
	// the fingerprint holds the destination it was sent to.
	let sameDestination = saved?.destination === msg.to
		|| (msg.to === "room" && saved?.destination === "planner");
	if (!saved || !sameDestination || saved.requestFingerprint !== fingerprint) {
		fail(ws, msg.rid, "chat request id was reused with different content");
		return true;
	}
	reply(ws, msg.rid, { kind: "chat:send", ts: 0, id: entry.id });
	return true;
}

function state(chat: Chat, server: Server<SocketData>, room: string): void {
	broadcast(server, room, {
		kind: "chat:state",
		ts: 0,
		busy: chat.busy && !chat.held,
		...(chat.turn ? { turn: chat.turn } : {}),
	});
	composed(chat);
}

/**
 * The Planner is writing its reply from the moment a turn people watch begins, and again whenever
 * it starts another message, until the message is out or the turn ends, fails, is stopped or gives
 * way. A quiet turn (a background job's, or one whose words are all out) writes nothing for people.
 */
function composed(chat: Chat): void {
	let writing = chat.busy && chat.turn && !chat.turn.quiet && !chat.closed
			&& chat.repliedTurn !== chat.turn.id && chat.retiredTurn !== chat.turn.id
		? chat.turn.id
		: undefined;
	let before = chat.composedTurn;
	if (writing === before) return;
	chat.composedTurn = writing;
	if (before !== undefined) chat.composing?.(before, false);
	if (writing !== undefined) chat.composing?.(writing, true);
}

/** Only visible Planner prose ends the working projection. */
function responded(chat: Chat, server: Server<SocketData>, room: string, text: string): void {
	if (!chat.turn || chat.turn.responded || !text.trim()) return;
	chat.turn.responded = true;
	state(chat, server, room);
}

/** Any line but a failed turn's. */
type Line = Wire.Entry & { turnFailure?: undefined };

/** What Chat announces: a failed turn's line only as `failureEntry` makes it. */
type Announced = Line | FailureLine;

function say(
	chat: Chat,
	server: Server<SocketData>,
	room: string,
	entry: Announced,
): Wire.Entry {
	appendEntries(chat, entry);
	announce(server, room, entry);
	return entry;
}

function announce(server: Server<SocketData>, room: string, entry: Wire.Entry): void {
	broadcast(server, room, { kind: "chat:message", ts: 0, entry: publicEntry(entry) });
}

/**
 * Each document's senders (`Chat.senders`), by its id, its threads' among them: they outlive a
 * room this process closes and opens again, as an idle one is, though not the process. The
 * documents used last are kept, up to `SENDER_ROOMS`.
 */
let roomSenders = new Map<string, Map<string, string>>();
const SENDER_ROOMS = 5_000;

/**
 * The senders this process keeps for document `id`, with `kept`, what its restore found, added:
 * one map, which the document's Chat and its threads' share.
 */
export function sendersOf(id: string, kept?: ReadonlyMap<string, string>): Map<string, string> {
	let senders = roomSenders.get(id) ?? new Map<string, string>();
	roomSenders.delete(id);
	roomSenders.set(id, senders);
	for (let [entry, principal] of kept ?? []) senders.set(entry, principal);
	for (let oldest of roomSenders.keys()) {
		if (roomSenders.size <= SENDER_ROOMS) break;
		roomSenders.delete(oldest);
	}
	return senders;
}

/**
 * The message whose reply failed last, where `ws`'s account sent it: the one it may retry (`Yours`).
 * Told to that account's browsers alone; an account sends none it didn't.
 */
export function yoursOf(chat: Chat, ws: Socket): string[] {
	let request = chat.entries.findLast(entry => !!entry.turnFailure)?.turnFailure?.request;
	return request && chat.senders?.get(request) === ws.data.principalId ? [request] : [];
}

/**
 * What has been said, for somebody who has just arrived: everything, or the newest page to a browser
 * that asks for pages (`pages.ts`).
 */
export function greet(chat: Chat, ws: Socket): void {
	let page = ws.data.chatPages ? newestPage(chat.entries) : undefined;
	tell(ws, {
		kind: "chat:history",
		ts: 0,
		entries: (page?.entries ?? chat.entries).map(publicEntry),
		yours: yoursOf(chat, ws),
		...(page?.more ? { more: true as const } : {}),
		seq: snapshotSeq(chat),
		busy: chat.busy && !chat.held,
		...(chat.turn ? { turn: chat.turn } : {}),
		participation: {
			enabled: !!chat.initiativeEnabled,
			paused: false,
			...(chat.initiativeEnabled && chat.alone ? { alone: true } : {}),
		},
	});
	// After the history, which ends whatever an earlier connection was told of it.
	if (chat.modelUnreadable) tell(ws, { kind: "chat:model-unreadable", ts: 0, unreadable: true });
}

/**
 * The entries read right before the place a browser has read back to, read and sent in one step,
 * so the page takes its place among the frames the browser was sent: whatever changed before it is
 * in it, and whatever changes after it follows it.
 */
export function page(chat: Chat, ws: Socket, ask: Request<Wire.PageAsk>): void {
	let found = pageBefore(chat.entries, ask);
	reply(ws, ask.rid, {
		kind: "chat:page",
		ts: 0,
		before: ask.before,
		entries: found.entries.map(publicEntry),
		...(found.more ? { more: true as const } : {}),
	});
}

export type Room = {
	investigations?: import("../agent/experiment-tools").InvestigationTools;
	chat: Chat;
	plan: Plan;
	server: Server<SocketData>;
	room: string;
	config: Config;
	/** The deployment's decisions boundary; absent when no decisions model is configured. */
	decide?: Decide;
	auth: HostedAuth;
	/**
	 * Login session that may claim Planner ownership for this room's turns.
	 * Absent for an MCP caller without a live browser login: their instruction
	 * runs only under an owner the channel already has.
	 */
	claimantSessionId: string | undefined;
	/**
	 * The member whose own action this context carries (their socket's, or their Save's): a
	 * background job set off by it runs on their AI accounts. Absent for one no member's action made.
	 */
	person?: Payer;
	repository: HostedRepository;
	/**
	 * Under `HARNESS=remote`, why a Planner request cannot go to a machine (none is attached, its
	 * machine is away, or one is still being connected to), or undefined while one is attached.
	 * Planner requests are refused with it before anything is posted, and only an attachment takes
	 * Planner ownership.
	 */
	plannerNotAttached?: () => Promise<Refusal | undefined>;
	/** Told as a Planner turn of this Chat produces any output: a part of its reply or a tool call. */
	turnOutput?: () => void;
	/**
	 * Why a person's own message to the Planner, or their Retry, cannot start work for them: they
	 * have no AI account it can use, or their accounts could not be read just now. Undefined when
	 * they have one. Checked after `plannerNotAttached`, before anything is posted.
	 */
	aiAccount?: (userId: string) => Promise<AiAccountRefusal | undefined>;
	/**
	 * Under `HARNESS=remote`, waits a bounded time for a Planner a machine is starting for this
	 * document, before an `@chopin` message or `invoke_planner` is checked for one.
	 */
	plannerStarting?: (by?: string) => Promise<void>;
	/**
	 * The Planner sets what its document needs of a machine (`set_document_needs`), its OS kept once
	 * fixed: resolves once its runner has heard it. Absent, storage is written alone.
	 */
	setNeeds?: (channel: ChannelRecord, needs: readonly string[]) => Promise<NeedsOutcome>;
	/**
	 * Whether a message sent while a turn runs can reach it: the document's harness takes input
	 * mid-run. Absent, or false, a message sent while a turn runs waits in line for a turn of its own.
	 */
	steers?: () => boolean;
	/**
	 * Whether the document's Planner runs each turn on the AI accounts of whoever caused it
	 * (`plannerRunsPerPerson`): a message from anyone else waits in line rather than reach a running
	 * turn, so it runs on its own sender's accounts.
	 */
	perPerson?: () => boolean;
	/**
	 * Why the document's Planner can't run a turn of `payer`'s at all (a machine whose Planner runs
	 * only its owner's turns), asked before the turn's model or anything else: undefined where it can.
	 */
	plannerRefusal?: (payer: Payer | undefined) => Error | undefined;
	/**
	 * Whether a person may still edit this document, asked as their message waiting in line is about
	 * to start its turn: `false` lets it go, saying why. `undefined` where it could not be asked: the
	 * sender's messages are held and asked about again later (`hold`), while everyone else's go on;
	 * none is let go for that before a day has passed.
	 */
	writes?: (
		userId: string,
		sessionId: string | undefined,
		handle: string,
	) => Promise<boolean | undefined>;
	/**
	 * Whether the sender of a message a restart sent back is still signed in to Chopin, asked as it is
	 * about to start again (`SignedIn`). Absent where nothing keeps sign-ins: it starts as any other.
	 */
	signedIn?: (userId: string, sessionId: string | undefined) => Promise<SignedIn>;
	/**
	 * Whether the caller of an MCP instruction kept while a machine started the Planner still stands,
	 * asked as it is about to start its turn (`KeptCaller`): `false` lets it go, saying why, and
	 * `undefined`, where it could not be asked, holds it as `writes` does. Absent, such an instruction
	 * never starts.
	 */
	callerStands?: (
		userId: string,
		sessionId: string | undefined,
		caller: KeptCaller,
	) => Promise<boolean | undefined>;
	/**
	 * Asks for the document's Planner for a message waiting in line, as its sender's request, through
	 * the gate the line asks through as it resumes (`chat/line-ask.ts`): for an MCP caller's kept
	 * instruction that finds nothing starting its machine once its caller is known to stand, as after
	 * a restart that held it before anything asked. Says how the gate ended, which the line acts on.
	 */
	askForWaiting?: (item: Queued) => Promise<WaitingAsked>;
	activeOwner?: () => Promise<ActiveOwnerBinding | undefined>;
	/** Saves the Chat. */
	persist: (chat?: () => Pick<Chat, "entries" | "initiativePaused">) => Promise<void>;
	initiativePresent?: (sessionId: string, actor: string) => boolean;
	initiativeAuthorize?: (sessionId: string, actor: string) => Promise<boolean>;
	/**
	 * Whether this person is still in the room and may still read the document, as of now. Unlike
	 * `initiativeAuthorize` it does not ask for write access, and it grants nothing: it only keeps a
	 * reader's reaction from being answered after the reader has gone or lost access.
	 */
	reactionAuthorize?: (sessionId: string, actor: string) => Promise<boolean>;
	commitRoomMessage?: (entry: Wire.Entry) => Promise<void>;
	roomMessagePublished?: () => void;
	/**
	 * Runs only after a new member entry is durably saved and its human turn reserved, or given to
	 * the one running. `sender` is the member who sent it, whose AI accounts the work it sets off runs
	 * on, whoever's context it arrived through.
	 */
	memberMessagePersisted?: (
		entry: Wire.Entry,
		claimantSessionId: string | undefined,
		sender: Payer,
	) => void;
	/** Called when automatic participation stops holding a message it might reply to. */
	initiativeSettled?: () => void;
	/**
	 * Who is in the document's conversation now (`people` in `./initiative`), a thread's included.
	 * Absent where nobody is known, which is never alone.
	 */
	people?: () => Set<string>;
	/** Called when who is in the conversation may have changed. */
	peopleChanged?: () => void;
	openPlannerSession?: typeof import("../harness/session")["openPlannerSession"];
	/** Tells an account's own browsers in the room, and nobody else's, `frame`. */
	tellAccount?: (principalId: string, frame: Wire.Yours) => void;
	/**
	 * What the document's chosen model and thinking level come to for the next turn, checked against
	 * what its harness offers now, or, where each turn runs on its own person's AI accounts, what
	 * `payer`'s accounts offer. Absent where nothing can be chosen.
	 */
	modelChoice?: (payer?: Payer) => Promise<import("./model-choice").TurnModel>;
	/**
	 * What a Planner session is opened with: the chosen model and thinking level where the harness
	 * (or `payer`'s accounts, as for `modelChoice`) offers them, once it has said what it offers (or
	 * waited long enough for that), saying nothing. Absent where nothing can be chosen.
	 */
	sessionChoice?: (payer?: Payer) => Promise<PlannerChoice>;
	/**
	 * The commands the document's Planner offers now, which a command in a message is checked
	 * against: none where it reports none, and none for a Planner that is not attached.
	 */
	commands?: () => Promise<Wire.CommandOption[] | undefined>;
	/**
	 * Whether a path is a file of the document's repository, as the sender's session can read it,
	 * or undefined when the repository's files cannot be listed. Absent where nothing lists them.
	 */
	fileExists?: (path: string, sessionId: string) => Promise<boolean | undefined>;
	/**
	 * Whether the model the next turn would run reads images, by the catalog its harness reports
	 * now, or the accounts of `userId` where turns run on their person's own. Absent where nothing is
	 * known, which reads as no.
	 */
	readsImages?: (userId?: string) => Promise<boolean>;
	invokedBy?: string;
	ownerAvailable?: () => Promise<void>;
	jobs?: JobService;
	references?: ReferenceService;
	createResearch?: (request: {
		entryId: string;
		userId: string;
		handle: string;
		text: string;
		question: string;
	}) => Promise<ResearchWorkspaceRequest>;
	/** Creates a top-level document for the person the turn is a request of (`currentRequester`). */
	createDocument?: (request: Omit<NewDocumentRequest, "sourceId">) => Promise<NewDocumentResult>;
	/** Works with the documents this one created, for the person the turn is a request of. */
	orchestrate?: (request: Omit<OrchestrateRequest, "sourceId">) => Promise<OrchestrateResult>;
	/** Keeps the room loaded while a retained Planner still waits on a question; returns the release. */
	hold?: () => () => void;
	/** The task draft the turn being started carries. */
	draft?: string;
	/** This root's children. Absent when this room is itself a child. */
	children?: ChildDocuments;
	/** Set only when this room is a child: its root, which owns the only Chat. */
	rootChannelId?: string;
	/** Set only when this room is a child: how its comments reach the root's Chat. */
	root?: RootChat;
	/** Set only on a thread's room: the thread's root message id. */
	threadRoot?: string;
	/**
	 * Set only on a thread's room: sends the Chat Planner of the same document a note of what was
	 * decided in the thread. Only a full Atomic Planner's turn is given it.
	 */
	tellChat?: TellChat;
	/** Set only on a thread's room: hears the ids of the Decision cards the thread's Planner asks. */
	threadAsked?: (ids: string[]) => void;
	/**
	 * Decisions answered whose answer could not be delivered directly to the asking client.
	 * Hands them to the Planner as a turn through `answerTurns`.
	 */
	unsentDecisions?: (decisions: string[]) => void;
	/** Session-tree and remote fork hooks for top-level Chat and threads. */
	sessionForks?: {
		/** Resolves once the saved session state is read, before anything of a turn reads or writes it. */
		load?: () => Promise<void>;
		/** `retry`: the turn runs `currentEntryId` again, and nothing of its failed attempt is kept. */
		prepareTurn: (currentEntryId?: string, retry?: boolean) => {
			fork?: PlannerForkHooks;
			skipBootstrap?: boolean;
			untrackedEntries?: Wire.Entry[];
		};
		finishTurn: (
			requestEntryId: string | undefined,
			turnEntries: Wire.Entry[],
		) => Promise<void> | void;
		/**
		 * What threads told the Chat's Planner since its last turn, for this turn, once: resolves
		 * after every note already being saved is saved or refused. Absent on a thread's own room.
		 * `retry`: the notes the failed attempt of `currentEntryId` was given come first, again.
		 */
		takeNotes?: (currentEntryId?: string, retry?: boolean) => Promise<string | undefined>;
		/** Gives back the notes the turn under way took, whose prompt never went out. */
		returnNotes?: () => Promise<void>;
	};
	/** Called when harness-reported context usage or compactions change. */
	onSessionMetaChanged?: () => Promise<void> | void;
};

type Retained = {
	session: PlannerSession;
	binding: ActiveOwnerBinding;
	release: (options?: { withdraw?: boolean }) => Promise<void>;
	/** Called when `binding` ends; a rebound session watches its new binding with it. */
	ended: () => void;
	/** The rebind under way from a binding that ended, which every caller of `rebindRetained` shares. */
	rebinding?: { from: ActiveOwnerBinding; done: Promise<boolean> };
};

const RENEWED_CREDENTIAL = new Set(["credential-rotated", "credential-expired"]);

/** Whether a binding ended because its GitHub credential was renewed, not because its owner left. */
function credentialRenewed(binding: ActiveOwnerBinding): boolean {
	let reason = binding.signal.reason;
	return binding.signal.aborted && reason instanceof Error
		&& RENEWED_CREDENTIAL.has(reason.message);
}

/**
 * What a running turn stops on for its owner: the binding ending for any reason but its credential being renewed. A
 * renewal (the owner's GitHub token expiring and being refreshed, every few hours) gives the session a binding to the
 * renewed credential and the turn goes on; before, the turn was aborted, failing the reply and withdrawing every
 * question it waited on. A session that can't take a new binding stops as before.
 */
function ownerSignal(
	context: Room,
	opened: { session: PlannerSession; binding: ActiveOwnerBinding },
): { signal: AbortSignal; release: () => void } {
	let ended = new AbortController();
	let released = false;
	let watched: ActiveOwnerBinding | undefined;
	let onAbort = () => void follow();
	let watch = (binding: ActiveOwnerBinding) => {
		watched = binding;
		if (binding.signal.aborted) void follow();
		else binding.signal.addEventListener("abort", onAbort, { once: true });
	};
	let follow = async () => {
		let previous = opened.binding;
		if (released) return;
		if (!opened.session.rebind || !credentialRenewed(previous)) {
			ended.abort(previous.signal.reason);
			return;
		}
		// A turn on the retained session follows the retained session's own rebind, so the session
		// takes one binding, which the retained session releases with it.
		let retained = context.chat.retained;
		if (retained?.session === opened.session) {
			if (retained.binding !== previous) {
				if (retained.binding.signal.aborted && !credentialRenewed(retained.binding)) {
					ended.abort(retained.binding.signal.reason);
					return;
				}
				opened.binding = retained.binding;
				if (context.chat.agent === opened.session) {
					context.chat.owner = {
						sessionId: retained.binding.ownerSessionId,
						generation: retained.binding.ownerGeneration,
						revision: retained.binding.credentialRevision,
					};
				}
				watch(retained.binding);
				return;
			}
			let rebound = await rebindRetained(context, retained).catch(() => false);
			if (released) return;
			if (!rebound || context.chat.retained !== retained) {
				ended.abort(previous.signal.reason);
				return;
			}
			opened.binding = retained.binding;
			if (context.chat.agent === opened.session) {
				context.chat.owner = {
					sessionId: retained.binding.ownerSessionId,
					generation: retained.binding.ownerGeneration,
					revision: retained.binding.credentialRevision,
				};
			}
			watch(retained.binding);
			return;
		}
		let settled = Promise.withResolvers<void>();
		opened.session.rebinding?.(settled.promise);
		try {
			let binding = await context.activeOwner?.().catch(() => undefined);
			if (released) {
				binding?.release();
				return;
			}
			let sameOwner = !!binding && ((binding.ownerSessionId === previous.ownerSessionId
				&& binding.ownerGeneration === previous.ownerGeneration)
				|| (binding.ownerUserId !== undefined
					&& binding.ownerUserId === previous.ownerUserId));
			if (
				!binding || !sameOwner
				|| binding.repository.id !== previous.repository.id || binding.signal.aborted
			) {
				binding?.release();
				ended.abort(previous.signal.reason);
				return;
			}
			opened.session.rebind(binding);
			opened.binding = binding;
			if (context.chat.agent === opened.session) {
				context.chat.owner = {
					sessionId: binding.ownerSessionId,
					generation: binding.ownerGeneration,
					revision: binding.credentialRevision,
				};
			}
			previous.release();
			watch(binding);
		} finally {
			settled.resolve();
		}
	};
	watch(opened.binding);
	return {
		signal: ended.signal,
		release: () => {
			released = true;
			watched?.signal.removeEventListener("abort", onAbort);
		},
	};
}

/**
 * Gives a retained session whose owner's credential was renewed a binding to the renewed one, so
 * work a disconnected Planner kept does not end with the old credential. False when the owner is
 * no longer the same, or the session cannot take a new binding.
 */
function rebindRetained(context: Room, retained: Retained): Promise<boolean> {
	let previous = retained.binding;
	if (retained.rebinding?.from === previous) return retained.rebinding.done;
	let settled = Promise.withResolvers<void>();
	retained.session.rebinding?.(settled.promise);
	let done = rebindRetainedFrom(context, retained, previous).finally(() => {
		settled.resolve();
		if (retained.rebinding?.done === done) retained.rebinding = undefined;
	});
	retained.rebinding = { from: previous, done };
	return done;
}

async function rebindRetainedFrom(
	context: Room,
	retained: Retained,
	previous: ActiveOwnerBinding,
): Promise<boolean> {
	if (!retained.session.rebind || !credentialRenewed(previous)) return false;
	let binding = await context.activeOwner?.();
	if (!binding) return false;
	let sameOwner = (binding.ownerSessionId === previous.ownerSessionId
		&& binding.ownerGeneration === previous.ownerGeneration)
		|| (binding.ownerUserId !== undefined
			&& binding.ownerUserId === previous.ownerUserId);
	if (
		!sameOwner
		|| binding.repository.id !== previous.repository.id
		|| binding.signal.aborted
		|| context.chat.retained !== retained
	) {
		binding.release();
		return false;
	}
	previous.signal.removeEventListener("abort", retained.ended);
	retained.session.rebind(binding);
	retained.binding = binding;
	if (context.chat.agent === retained.session) {
		context.chat.owner = {
			sessionId: binding.ownerSessionId,
			generation: binding.ownerGeneration,
			revision: binding.credentialRevision,
		};
	}
	previous.release();
	binding.signal.addEventListener("abort", retained.ended, { once: true });
	return true;
}

/**
 * Take a message.
 *
 * A room message appears immediately. A message to the Planner is never refused because a turn
 * runs: it starts a turn when none is running and nothing waits, is posted and given to the turn
 * that is running when its harness can take input mid-run and nothing waits in line, and otherwise
 * waits in line, saved, for a turn of its own (a background job holding the Chat gives way to it).
 * Only no machine to take it, or no AI account for its sender, refuses it, saying why. The
 * destination, rather than its prose, decides which lifecycle it takes. A person alone in the conversation is talking to the
 * Planner, so their message to the room goes to it, as if it named it, with no wait for silence
 * and no judgment; once a second person is there, it goes to the room again.
 */
export async function send(context: Room, ws: Socket, msg: Request<Wire.Send>): Promise<void> {
	if (context.chat.pendingSends >= MAX_PENDING_SENDS) {
		fail(ws, msg.rid, "too many chat messages are waiting to be processed", PASSING);
		return;
	}
	context.chat.pendingSends++;
	// Decided as it arrives, as automatic participation would have counted the room then.
	let to = msg.to === "room" && alone(context, actor(ws)) ? "planner" as const : msg.to;
	let enqueue = () => {
		// Nothing a send throws says its message is at fault: it is answered as a passing trouble, and
		// the browser sends it again with the same request id.
		let process = () =>
			processSend(context, ws, msg, to).catch(err => {
				console.error("[chat] a send failed before it was kept:", err);
				fail(ws, msg.rid, "could not send message", PASSING);
			});
		let accepted = context.chat.sending.then(process, process);
		let completed = accepted.finally(() => context.chat.pendingSends--);
		context.chat.sending = completed.then(() => {}, () => {});
		return completed;
	};
	// A message to the Planner waits, a bounded time, for one a machine is starting before it is
	// checked for one, so the room's messages never wait with it.
	if (to !== "planner" || !context.plannerStarting) return enqueue();
	return context.plannerStarting(ws.data.principalId).catch(() => {}).then(enqueue);
}

/** The member who sent what came in on `ws`. */
function sender(ws: Socket): Payer {
	return { userId: ws.data.principalId, handle: ws.data.handle };
}

/**
 * Whether a message `userId` sends may be given to the running turn: its harness takes messages
 * mid-run, and the turn is that person's own, unless the document's Planner says outright that its
 * turns don't run on the accounts of whoever caused them (`perPerson` false). Another person's
 * message waits in line for a turn of its own, on their own accounts, rather than run on the
 * accounts of whoever caused this one; a room that says nothing of it (`perPerson` absent) counts
 * as one whose turns do.
 */
function canSteer(context: Room, userId: string): boolean {
	let { chat } = context;
	return !!chat.steering && !chat.closed && !chat.turnController?.signal.aborted
		&& !!context.steers?.() && ownTurn(context, userId);
}

/** Whether the running turn is `userId`'s to be given messages: see `canSteer`. */
function ownTurn(context: Room, userId: string): boolean {
	return context.chat.payer?.userId === userId || context.perPerson?.() === false;
}

/**
 * How many runs in a row of one job (its kind and target) a person's message may cut short. The
 * next run is let finish, with the person's turn starting the moment it ends, so a job that keeps
 * meeting messages still completes.
 */
const MAX_PREEMPTIONS = 3;

/** What a job that gave way to a person's turn reports: it goes back to wait, unchanged. */
const PREEMPTED: JobOutcome = {
	status: "preempted",
	reason: chopinWords("A person asked the Planner."),
};

/**
 * What a job reports whose turn found its Planner's machine away before its prompt went out: it goes
 * back to wait, unchanged, and runs once a Planner is attached again (`ownerAvailable` wakes it).
 */
const WAITS_FOR_MACHINE: JobOutcome = {
	status: "preempted",
	reason: chopinWords("The Planner's machine was away, so the job waits for it."),
};

/** Whether a job's turn ended because its Planner's machine was away before its prompt went out. */
export function waitsForMachine(outcome: JobOutcome): boolean {
	return outcome === WAITS_FOR_MACHINE;
}

/**
 * Whether what holds the Chat is a background job, running or being handed the Chat, which a
 * person's message to the Planner goes ahead of. A turn a person started, or one Chopin started
 * for something a person did (a Build, a comment, a follow-up), is never one.
 */
function preemptible(chat: Chat): boolean {
	if (chat.closed || startsHeld) return false;
	if (chat.starting) return !!chat.handoffJob;
	return chat.busy && !!chat.backgroundTurn;
}

/**
 * Makes the background job whose turn holds the Chat give way to what waits in line: its turn is
 * stopped, and the line's first turn starts as it ends. A write the job's own tool has under way
 * finishes first, so it is recorded whole and not made again. A job being handed the Chat waits
 * behind the line instead (`startNext`), and one that has given way `MAX_PREEMPTIONS` times in a
 * row is let finish.
 */
function preemptJob(chat: Chat): void {
	let job = chat.backgroundTurn;
	let controller = chat.turnController;
	if (chat.starting || !job || job.preempted || !controller || controller.signal.aborted) return;
	let key = `${job.job.kind}:${job.job.target}`;
	let preemptions = chat.preemptions ??= new Map();
	let count = preemptions.get(key) ?? 0;
	if (count >= MAX_PREEMPTIONS) return;
	preemptions.set(key, count + 1);
	job.preempted = true;
	void Promise.resolve(chat.jobWriting).catch(() => {}).then(() => controller.abort());
}

/** Each entry's place in the transcript, which is the order things were sent; one not yet in it is last. */
function seqOf(chat: Chat): (entry: string) => number {
	let seqs = new Map(chat.entries.map((entry, index) => [entry.id, entry.seq ?? index]));
	return id => seqs.get(id) ?? Number.MAX_SAFE_INTEGER;
}

/** Marks an entry, before it is saved, as waiting in line where `item` will go. */
function lineUp(context: Room, entry: Wire.Entry, item: Queued): void {
	let { chat } = context;
	let at = placeOf(chat.queue, item, seqOf(chat));
	entry.queued = { rev: (entry.queued?.rev ?? 0) + 1, position: at + 1 };
	item.repository ??= context.repository;
}

/** The thread a Room's line is kept under: its root message id, or empty for the top-level Chat. */
function lineThread(context: Partial<Pick<Room, "threadRoot">>): string {
	return context.threadRoot ?? "";
}

/**
 * Where a Room's rows are kept, and the writer lease they are written under: its document's own
 * storage, as its sidecar's, else (a Chat with no document behind it) its authentication's.
 */
function lineStore(
	context: { auth?: Room["auth"]; plan: Room["plan"] },
): { store: ChatQueueStore; lease: () => Lease } | undefined {
	let persistence = (context.plan as unknown as {
		persistence?: { storage?: { chatQueue?: ChatQueueStore }; lease?: () => Lease };
	})?.persistence;
	let store = persistence?.storage?.chatQueue ?? context.auth?.storage?.chatQueue;
	if (!store) return undefined;
	return { store, lease: () => persistence?.lease?.() as Lease };
}

/** Saves what an item's turn needs, before its entry says it waits. */
async function saveRow(context: Room, item: Queued): Promise<void> {
	let line = lineStore(context);
	let thread = lineThread(context);
	let asked = ++rowAsks;
	await rowTurn(context.room, thread, item.entry, async () => {
		await line?.store.put(line.lease(), rowOf(context.room, thread, item, new Date()));
		// Written again, its row is the one to keep: a delete of an old one found stale before this
		// was asked for is not made (`forgetRow`), as it would let this one go.
		let writes = context.chat.rowWrites ??= new Map();
		let key = JSON.stringify([context.room, thread, item.entry]);
		writes.set(key, Math.max(writes.get(key) ?? 0, asked));
	});
}

/**
 * Counts each row write or delete asked for in this process, in the order asked: what tells a delete
 * of a row found stale whether the row was written, as asked for since (`Chat.rowWrites`).
 */
let rowAsks = 0;

/**
 * Each message's row writes and deletes under way in this process, by document, thread and message:
 * across Chat lifetimes, as a room closes and opens again (`rowTurn`).
 */
let rowTurns = new Map<string, Promise<void>>();

/**
 * Runs `step`, a write or delete of one message's row, once the ones asked for it before in this
 * process have ended, by any Chat of its document: a delete under way never lets go a row written
 * after it was asked for.
 */
async function rowTurn(
	room: string,
	thread: string,
	entry: string,
	step: () => Promise<void>,
): Promise<void> {
	let key = JSON.stringify([room, thread, entry]);
	let done = (rowTurns.get(key) ?? Promise.resolve()).then(step);
	let settled = done.then(() => {}, () => {});
	rowTurns.set(key, settled);
	void settled.then(() => {
		if (rowTurns.get(key) === settled) rowTurns.delete(key);
	});
	await done;
}

/** What a row is found by: its Chat's document and thread. */
type RowContext = Pick<Room, "chat" | "plan" | "room"> & Partial<Pick<Room, "auth" | "threadRoot">>;

/** Lets an item's row go, once its turn has started or it left the line, or it was found stale. */
function dropRow(context: RowContext, entry: string, since?: number): void {
	void forgetRow(context, entry, since);
}

/**
 * Lets an item's row go, once its entry says its turn started or it was let go, and resolves once
 * it has, or could not. The entry is what says whether a message waits, so a row left behind starts
 * nothing; one that could not be deleted is tried again as the Chat is resumed, or opened again. A
 * row found stale (`since`, `Chat.staleRows`) is let go only if it wasn't asked to be written since:
 * that write's row is to be kept.
 */
async function forgetRow(context: RowContext, entry: string, since?: number): Promise<void> {
	let thread = lineThread(context);
	let asked = ++rowAsks;
	await rowTurn(context.room, thread, entry, async () => {
		let written = context.chat.rowWrites?.get(JSON.stringify([context.room, thread, entry])) ?? 0;
		if (since !== undefined && written > since) return;
		await deleteRow(context, entry, asked);
	});
}

/**
 * Deletes a message's row now, in its row's turn (`rowTurn`), as a delete asked for at `asked` (on
 * `rowAsks`' count) says.
 */
async function deleteRow(context: RowContext, entry: string, asked: number): Promise<void> {
	let line = lineStore(context);
	if (!line) return;
	let thread = lineThread(context);
	let key = JSON.stringify([context.room, thread, entry]);
	try {
		await line.store.delete(line.lease(), context.room, thread, entry);
		// Gone: a write asked for before this delete has nothing left to keep.
		let writes = context.chat.rowWrites;
		if ((writes?.get(key) ?? 0) < asked) writes?.delete(key);
	} catch (err) {
		console.error("[chat] could not let a waiting message's record go:", err);
		(context.chat.staleRows ??= []).push({ thread, entryId: entry, since: asked });
	}
}

/**
 * Marks the person's message whose turn starts now as running, with the row that says what its turn
 * needs: written here unless what started the turn saved it already, with the message marked
 * (`rowKept`: a send, an MCP caller's instruction, a Retry, or the line). A row that could not be
 * saved still leaves it marked: the turn runs, and a process that dies under it says the reply was
 * cut off rather than sending it back, as it has no row to send it back by.
 */
async function markRunning(
	context: Room,
	member: MemberRequest,
	handle: string,
	text: string,
	sessionId: string | undefined,
): Promise<MemberEntry | undefined> {
	let entry = context.chat.entries.find(value => value.id === member.entryId) as
		| MemberEntry
		| undefined;
	if (!entry || entry.author.kind !== "member") return undefined;
	if (!lineStore(context)) {
		// Nothing keeps its turn's mark here, but a message given to a turn that couldn't take it is
		// given no more: it starts a turn of its own.
		delete entry.turnGiven;
		return undefined;
	}
	if (!member.rowKept) {
		// Marked as running whether or not its row is kept: without one, a process that dies before
		// the turn saves anything leaves the next one to say its reply was cut off, never nothing.
		await keepRow(context, runningRow(context, entry, member, handle, text, sessionId));
		let wasUnconfirmed = !!entry.unconfirmed;
		markEntry(context, entry);
		// Saved now, not with whatever the turn saves next: a reply may save nothing until it ends.
		let saved = await context.persist().then(
			() => true,
			err => {
				console.error("[chat] could not save that a message's turn is running:", err);
				return false;
			},
		);
		// Said maybe unread before, as its caller's retry starts its turn: everyone is told it no
		// longer is, once that is saved.
		if (saved && wasUnconfirmed) announce(context.server, context.room, entry);
	}
	// A message started from the line was marked as its start was saved.
	if (!entry.turnRunning) markEntry(context, entry);
	return entry;
}

/** The row a person's running turn keeps, so a process that dies under it can send it back. */
function runningRow(
	context: Room,
	entry: Wire.Entry,
	member: Pick<MemberRequest, "userId" | "focus">,
	handle: string,
	text: string,
	sessionId: string | undefined,
): Queued {
	return {
		entry: entry.id,
		handle,
		text,
		...(entry.references?.length ? { references: entry.references } : {}),
		userId: member.userId,
		...(sessionId ? { sessionId } : {}),
		...(member.focus ? { focus: member.focus } : {}),
		...(context.invokedBy ? { invoked: true as const } : {}),
		repository: context.repository,
	};
}

/**
 * Saves a running turn's row; false where it could not be. The message is marked running all the same
 * (`markEntry`): a process that dies under the turn says its reply was cut off, never nothing.
 */
async function keepRow(context: Room, row: Queued): Promise<boolean> {
	try {
		await saveRow(context, row);
		return true;
	} catch (err) {
		console.error("[chat] could not save what a running turn needs to be sent back:", err);
		return false;
	}
}

/**
 * Marks a person's message as the one the turn starting now answers. On a machine's Planner
 * (`HARNESS=remote`), which runs calls of its own that Chopin cannot hold back until it has saved
 * that they may have run, the turn counts from its start as one that may change something.
 */
function markEntry(context: Room, entry: MemberEntry): void {
	// Nothing of the turn's own is in the transcript yet: what comes after its last entry is.
	entry.turnRunning = context.chat.entries.at(-1)?.id ?? entry.id;
	// Given to a turn that couldn't take it, it starts one of its own: no longer given, nor said maybe
	// unread, in the save that marks it running.
	delete entry.turnGiven;
	delete entry.unconfirmed;
	if (context.config.harness === "remote") entry.turnWrote = true;
	else delete entry.turnWrote;
}

/**
 * Saves, once, that the turn running for `entry`'s message may have changed something, before the
 * first of its calls that may runs: each such call waits for that save. A save that fails refuses the
 * call that waited for it, and the next such call tries again.
 */
function aheadOfWrites(context: Room, entry: MemberEntry): () => Promise<void> {
	let saved: Promise<void> | undefined = entry.turnWrote ? Promise.resolve() : undefined;
	return () =>
		saved ??= (async () => {
			entry.turnWrote = true;
			await context.persist();
		})().catch(err => {
			saved = undefined;
			console.error("[chat] could not save that a turn may change something:", err);
			throw new Error(
				"Chopin couldn't save its progress before this change, so the change wasn't made.",
			);
		});
}

/** Opens the line of a document restored from the archive again. */
export function reopenLine(chat: Chat): void {
	chat.lineClosed = undefined;
}

/**
 * Puts a saved message in line, tells the room where each message in line now stands, keeps the
 * room open while anything waits, and moves the line on (`advance`).
 */
function joinLine(context: Room, item: Queued): void {
	let { chat, room, server } = context;
	chat.queue.splice(placeOf(chat.queue, item, seqOf(chat)), 0, item);
	// A held sender who sends again is asked about again now.
	let sender = chat.heldSenders?.get(item.userId);
	if (sender) sender.next = Date.now();
	for (let entry of renumber(chat.queue, chat.entries)) {
		if (entry.id !== item.entry) announce(server, room, entry);
	}
	chat.queueHold ??= context.hold?.();
	advance(context);
}

/**
 * A message that was being saved to wait in line was not saved: what it held back may start, and
 * what waits behind it moves on.
 */
function unline(context: Room): void {
	let { chat } = context;
	chat.lining = Math.max(0, (chat.lining ?? 1) - 1);
	if (chat.lining || chat.closed || startsHeld) return;
	if (lineAhead(chat)) advance(context);
	else if (!chat.busy && !chat.starting) void drain(context);
}

/** Tells the room where each message in line stands, once one has left it. */
function reline(context: Room): void {
	let { chat, room, server } = context;
	for (let entry of renumber(chat.queue, chat.entries)) announce(server, room, entry);
	if (!chat.busy && !chat.starting) unhold(chat);
}

/**
 * Lets the room go once nothing waits in line and no turn runs: the line held it from its first
 * message through the end of its last one's turn.
 */
function unhold(chat: Chat): void {
	if (chat.queue.length > 0 && !chat.closed) return;
	let release = chat.queueHold;
	chat.queueHold = undefined;
	release?.();
}

/** Tells an item that it is done with: its turn ended, or it will never start. */
function settleItem(item: Queued): void {
	let settled = item.settled;
	item.settled = undefined;
	try {
		settled?.();
	} catch (err) {
		console.error("[chat] a waiting message's end could not be recorded:", err);
	}
}

/**
 * Starts what waits in line when nothing holds the Chat, and makes a background job holding it
 * give way. A turn running otherwise is let end; the line moves on as it does.
 */
function advance(context: Room): void {
	let { chat } = context;
	if (chat.closed || startsHeld || !lineAhead(chat)) return;
	if (!chat.busy && !chat.starting) return void drain(context);
	if (preemptible(chat)) preemptJob(chat);
}

/**
 * Keeps the Chat's room open until the turn under way ends, as the line keeps it for what waits in
 * it (`hold` takes the room, and the end of that turn lets it go): a turn kept at its person's
 * browser sign-out runs on with nobody left in the room to keep it.
 */
export function holdRunningTurn(chat: Chat, hold: () => () => void): void {
	if (chat.closed || (!chat.busy && !chat.starting)) return;
	chat.queueHold ??= hold();
}

/**
 * Lets go of the MCP callers' instructions kept in line for their machine whose caller no longer
 * stands (`callerStands` says so), each saying why, as their start would: called before the Planner
 * is asked for them, so a caller who ended asks for no machine. One whose caller can't be told about
 * now stays, and is asked about again as it would start.
 */
export async function letGoEndedCallers(context: Room): Promise<void> {
	let { chat } = context;
	for (let item of chat.queue.filter(waiting => waiting.caller)) {
		let stands = await callerStanding(context, item);
		// Started, or let go, by another call meanwhile.
		if (stands !== false || chat.closed || !chat.queue.includes(item)) continue;
		await letGoUnread(context, item, CALLER_ENDED);
	}
}

/**
 * Whether a kept MCP caller's instruction's caller still stands (`callerStands`): `undefined` where
 * that can't be told now, and false where no process here can ask.
 */
async function callerStanding(context: Room, item: Queued): Promise<boolean | undefined> {
	if (!context.callerStands) return false;
	return await context.callerStands(item.userId, item.sessionId, item.caller!).catch(() =>
		undefined
	);
}

/**
 * Lets a waiting message go without starting it: it leaves the line, Chat says why its sender's
 * message wasn't read (`unread`), and its row is forgotten once that is said.
 */
async function letGoUnread(context: Room, item: Queued, reason: string): Promise<void> {
	let { chat, room, server } = context;
	chat.queue.splice(chat.queue.indexOf(item), 1);
	let entry = chat.entries.find(value => value.id === item.entry);
	if (entry) {
		leave(entry);
		announce(server, room, entry);
	}
	item.delivered?.("access");
	settleItem(item);
	reline(context);
	await postNotice(context, unread(item.handle, reason), undefined, ulid()).catch(err =>
		console.error("[chat] could not say that a waiting message was not read:", err)
	);
	await forgetRow(context, item.entry);
}

/**
 * Starts the line of a Chat that was opened again, or whose machine came back, if nothing holds
 * it: what waited before a restart, or while no machine could take it, starts now.
 */
export function resume(context: Room): void {
	let { chat } = context;
	// A closed Chat lets nothing go: the Chat that opens its document next reads its rows again.
	if (chat.closed) return;
	for (let row of chat.staleRows?.splice(0) ?? []) dropRow(context, row.entryId, row.since);
	if (startsHeld || !lineAhead(chat)) return;
	chat.queueHold ??= context.hold?.();
	advance(context);
}

/**
 * Lets go of every message waiting in line, for a reason that means none can be read: each entry
 * stops waiting, and Chat says, for each sender, that Chopin did not read it and why. Called as the
 * document is archived, and, saying nothing, as it is deleted (when its rows go with it); nothing
 * else lets the whole line go.
 */
export async function letGoQueued(
	context: Announcer & Partial<Pick<Room, "auth" | "threadRoot">>,
	why: "archived" | "deleted",
): Promise<void> {
	let { chat, room, server } = context;
	chat.lineClosed = why;
	releaseAll(chat);
	let gone = chat.queue.splice(0);
	if (gone.length === 0) return;
	for (let item of gone) {
		let entry = chat.entries.find(value => value.id === item.entry);
		if (entry) {
			leave(entry);
			announce(server, room, entry);
		}
		item.delivered?.(why);
		settleItem(item);
	}
	if (!chat.busy && !chat.starting) unhold(chat);
	if (why === "deleted") return;
	let reason = ARCHIVED;
	for (let handle of new Set(gone.map(item => item.handle))) {
		try {
			// A Chat's own context saves the notice as any other; a document's, under its queue.
			if ("persist" in context && typeof context.persist === "function") {
				await postNotice(context as Room, unread(handle, reason), undefined, ulid());
			} else await notice(context, unread(handle, reason));
		} catch (err) {
			console.error("[chat] could not say that a waiting message was not read:", err);
		}
	}
	// Each entry says it was let go: its row can go, or be tried again as the Chat opens.
	for (let item of gone) await forgetRow(context, item.entry);
}

/**
 * Ends the messages that wait in line for their session's machine (`Queued.machine`) and that
 * `ends` picks, as failed, with Retry: each leaves the line at once, before anything is awaited, so
 * the line never starts one afterwards (`startQueued` reads the line again after its own awaits).
 * Then each gets a failure notice saying why (`why`, of its sender's handle), its sender is told
 * it may retry it, and only once that is saved does its row go: a process that stops before then
 * finds it waiting still. Answers how many ended.
 */
export async function endWaitingForMachine(
	context: Room,
	why: (handle: string) => ClassifiedReason,
	ends: (entry: Wire.Entry) => boolean = () => true,
): Promise<number> {
	let { chat, room, server } = context;
	if (chat.closed) return 0;
	let gone = chat.queue.filter(item => {
		let entry = chat.entries.find(value => value.id === item.entry);
		return !!entry?.queued?.machine && ends(entry);
	});
	if (gone.length === 0) return 0;
	for (let item of gone) chat.queue.splice(chat.queue.indexOf(item), 1);
	for (let item of gone) {
		let entry = chat.entries.find(value => value.id === item.entry)!;
		leave(entry);
		let { machine: _machine, ...queued } = entry.queued!;
		entry.queued = queued;
		delete (entry as MemberEntry).heldRetry;
		announce(server, room, entry);
		item.delivered?.("removed");
		settleItem(item);
		// Its sender, whom its Retry asks for: it never started, so nothing else kept it.
		(chat.senders ??= new Map()).set(entry.id, item.userId);
		say(
			chat,
			server,
			room,
			failureEntry(
				why(item.handle),
				{
					kind: "error",
					code: "machine-didnt-start",
					request: entry.id,
					...(item.focus ? { focus: item.focus.channelId } : {}),
				},
				now(),
			),
		);
	}
	reline(context);
	// Each row's delete takes its place in that row's order now, before anything is awaited, in this
	// Chat or a later one of its document: whatever is asked for the row after it, as a Retry's
	// running row, comes after it. It deletes once the failure is saved, and keeps the row if that
	// save failed.
	let saved = Promise.withResolvers<boolean>();
	let thread = lineThread(context);
	let deletes = gone.map(item => {
		let asked = ++rowAsks;
		return rowTurn(context.room, thread, item.entry, async () => {
			if (await saved.promise) await deleteRow(context, item.entry, asked);
		});
	});
	// A Retry of one of them, in this Chat or one opened again, waits for its own message's end: its
	// failure saved or not, and its row let go or kept (`machineEnded`).
	let keys = gone.map(item => JSON.stringify([context.room, thread, item.entry]));
	keys.forEach((key, at) => machineEndings.set(key, deletes[at]!));
	try {
		try {
			await context.persist();
		} catch (err) {
			// As last saved, each still waits with its row: the Chat that opens it next ends it. Closed
			// first, so a Retry let go by this finds it so.
			console.error("[chat] could not save that messages waiting for their machine ended:", err);
			stopAfterPersistenceFailure(chat, server, room);
			saved.resolve(false);
			await Promise.all(deletes);
			return gone.length;
		}
		saved.resolve(true);
		// Only the latest failure may be retried: its sender's browsers hear it is theirs.
		let last = gone.at(-1)!;
		context.tellAccount?.(last.userId, { kind: "chat:yours", ts: 0, requests: [last.entry] });
		await Promise.all(deletes);
		return gone.length;
	} finally {
		keys.forEach((key, at) => {
			if (machineEndings.get(key) === deletes[at]) machineEndings.delete(key);
		});
	}
}

/**
 * The ends of messages that waited for their machine (`endWaitingForMachine`) under way in this
 * process, by document, thread and message, until each is saved, or not, and its row dealt with.
 */
let machineEndings = new Map<string, Promise<void>>();

/** Once the end of `message`'s wait for its machine, if one is under way, is done (`machineEndings`). */
async function machineEnded(context: Room, message: string): Promise<void> {
	await machineEndings.get(JSON.stringify([context.room, lineThread(context), message]));
}

/**
 * Places an orchestrated instruction that interrupts, its entry saved and waiting in line, by how
 * the Chat stands now. A background job gives way to it as to a person. A turn running that no
 * person asked for here, and no earlier instruction from the same document started, is stopped as
 * Stop stops it, saying so, and keeps what it did; the instruction starts next, as it does after
 * a turn already stopping. Chopin's own turns are stopped at most `MAX_PREEMPTIONS` in a row: the
 * next is let finish, with the instruction starting right after. A person's own request is never
 * cut short, nor an earlier instruction from the same document: the instruction waits behind it,
 * behind every person's message waiting and every instruction sent before it, and ahead of
 * Chopin's own turns.
 */
function place(
	context: Room,
	item: Queued,
	orchestrated: Orchestrated,
	started: Promise<true | LetGo>,
): Placed {
	let { chat, room, server } = context;
	let person = chat.queue.find(waiting => !waiting.orchestrated && !held(chat, waiting));
	let earlier = chat.queue.some(waiting => !!waiting.orchestrated && !held(chat, waiting));
	let controller = chat.turnController;
	let live = chat.busy && !!controller && !controller.signal.aborted;
	let kept = live
		&& (chat.answering !== undefined || chat.instructedFrom === orchestrated.source);
	let job = preemptible(chat);
	joinLine(context, item);
	// A process that is stopping stops nothing for it: it is kept in line, saved, and the process
	// that takes over starts it.
	if (startsHeld) return { kind: "restarting" };
	if (person || earlier || (kept && !job)) {
		let behind = person ? person.handle : earlier ? undefined : chat.answering;
		return { kind: "queued", ...(behind ? { behind } : {}) };
	}
	if (job || !live) return { kind: "next", interrupted: false, started };
	if (chat.instructedFrom === undefined) {
		let count = chat.interruptions ?? 0;
		if (count >= MAX_PREEMPTIONS) return { kind: "next", interrupted: false, started };
		chat.interruptions = count + 1;
	}
	chat.stopCause = `@${item.handle}'s instruction from ${orchestrated.from} stopped the turn`;
	controller!.abort();
	say(chat, server, room, {
		id: ulid(),
		author: { kind: "system" },
		text: `@${item.handle}'s instruction from ${orchestrated.from} stopped the turn.`,
		ts: now(),
	});
	return { kind: "next", interrupted: true, started };
}

/**
 * An instruction's caller waiting to hear whether it reached a turn; `sent` once it was steered, and
 * `lining` while it is being saved in line, which then says how it went (`lineUpSaved`).
 */
type Waiter = { tell: (outcome: Reached) => void; sent: boolean; lining?: boolean };

/** A message posted to the transcript for the Planner turn that is running to read. */
type Given = {
	entry: string;
	handle: string;
	text: string;
	references?: Wire.Reference[];
	focus?: Focus;
	userId: string;
	/** An MCP caller's instruction, which reaches the model as written. */
	invoked?: boolean;
	/** Sent by another document's orchestration, so it is not its person's own request. */
	orchestrated?: { source: string; from: string };
	/** Whoever waits to hear whether it reached a turn. */
	waiter?: Waiter;
	/**
	 * The running turn the message was checked against as it was sent (`canSteer`): it is given to
	 * that turn alone, never to one that started while it was saved.
	 */
	way?: Steering;
};

/**
 * Gives a posted message to the Planner turn that is running, to be read at its next step, after
 * every message given before it: one with files to read never lets a later one reach the turn
 * first. The session may not be ready for it yet, so this waits for it. When the turn ends first
 * or cannot take it, the message is not lost: a Planner that is idle by then starts a turn for it,
 * and otherwise it waits in line, where it would have been had it been sent then, for a turn of
 * its own. It resolves with whether the message reached a turn, or waits durably for one. An
 * instruction its turn may have taken, because the turn's session did not confirm the message, is
 * never given again, to that turn or a new one. A person's own message makes the turn theirs too:
 * an orchestrated instruction never cuts it short from then on.
 */
function give(context: Room, message: Given): Promise<Reached> {
	let { chat } = context;
	let way = message.way ?? chat.steering;
	let current = way !== undefined && way === chat.steering && ownTurn(context, message.userId);
	if (current && !message.orchestrated) chat.answering ??= message.handle;
	// Until it is known to have reached the turn, or gone into line, nothing that came after it may
	// start: it may yet need a turn of its own, ahead of them.
	chat.givingCount = (chat.givingCount ?? 0) + 1;
	let counted = true;
	let uncount = () => {
		if (!counted) return false;
		counted = false;
		chat.givingCount = Math.max(0, (chat.givingCount ?? 1) - 1);
		return true;
	};
	let given = chat.giving.then(() => deliver(context, message, way, uncount)).finally(() => {
		if (uncount() && !chat.givingCount) moveOn(context);
	});
	chat.giving = given.then(() => {}, () => {});
	return given;
}

/** Starts what the messages being given held back, once none is any more. */
function moveOn(context: Room): void {
	let { chat } = context;
	if (chat.closed || startsHeld || chat.lining || chat.givingCount) return;
	if (!chat.busy && !chat.starting && (lineAhead(chat) || chat.waiting.length > 0)) {
		void drain(context);
	}
}

/**
 * Whether the message reached a turn: the running one took it, or one started for it, or it waits
 * in line. `uncount` lets go of its hold on what comes after it, as it falls through to either.
 */
async function deliver(
	context: Room,
	message: Given,
	way: Steering | undefined,
	uncount: () => boolean,
): Promise<Reached> {
	let { chat } = context;
	// Refused by the turn's machine, which had not taken it (`SteerUnsent`).
	let unsent = false;
	let session = await way?.ready;
	// An instruction is not given to a turn that is being stopped, which would never read it.
	let stopping = message.invoked && !!chat.turnController?.signal.aborted;
	// Only to the turn it was checked against, and only while that turn is still its sender's own.
	if (
		session?.steer && chat.steering === way && !chat.closed && !stopping
		&& ownTurn(context, message.userId)
	) {
		let sent = false;
		try {
			let references = message.references ?? [];
			retainReferences(chat, references);
			let available = references.filter(reference => chat.referenceCache.has(reference.id));
			let prompt = compose(
				[],
				message.handle,
				message.text,
				references,
				available,
				message.invoked,
			);
			if (message.focus) prompt = `${focusContext(message.focus)}\n\n${prompt}`;
			if (chat.entries.find(value => value.id === message.entry)?.attachments?.length) {
				let sent = await context.auth.storage.chatAttachments.forEntry(context.room, message.entry);
				let parts: string[] = [];
				let images: string[] = [];
				for (let file of sent) {
					if (file.kind === "image") images.push(file.name);
					else {
						parts.push(
							`<file name=${JSON.stringify(file.name)}>\n${
								new TextDecoder().decode(file.bytes)
							}\n</file>`,
						);
					}
				}
				if (images.length) {
					parts.push(`(Sent with this message, shown in Chat: ${images.join(", ")}.)`);
				}
				if (parts.length) prompt = `${prompt}\n\n${parts.join("\n\n")}`;
			}
			sent = true;
			if (message.waiter) message.waiter.sent = true;
			await session.steer(prompt);
			// The turn has it: its end, saved, says it was given to a turn that ended. Taken only once that
			// end has settled what it took, it is settled here, as that end would have.
			let taken = chat.entries.find(value => value.id === message.entry);
			if (way?.ended && taken) {
				tookGiven(context, [taken], way.ended.reached);
				// That end was saved already: this is saved now, so a process that takes over finds it so.
				let saved = await context.persist().then(
					() => true,
					err => {
						console.error("[chat] could not save what a turn took after it ended:", err);
						return false;
					},
				);
				// Read by a turn that got to its end, and saved so, it reached one; else what is, or was last,
				// saved says it may not have been read.
				return saved && way.ended.reached ? "reached" : "unknown";
			}
			(chat.givenTaken ??= new Set()).add(message.entry);
			return "reached";
		} catch (err) {
			console.error("[chat] a message could not be given to the running turn:", err);
			// Its machine may have taken it without saying so: it is never given or started again, so
			// nothing is read twice, and Chat says it may not have been read. Unless nothing of it
			// reached the turn, which had ended (`SteerUnsent`): it goes on as one never given to it.
			if (sent && !(err instanceof SteerUnsent)) {
				if (!message.invoked) await unconfirmed(context, message.entry);
				return "unknown";
			}
			if (message.waiter) message.waiter.sent = false;
			unsent = err instanceof SteerUnsent;
		}
	}
	uncount();
	// One the turn never took waited on its machine's answer: it goes in line, where its sender's
	// access is asked again before it starts, as for any message that waited.
	if (!unsent && !chat.closed && !occupied(chat) && !behindOwn(chat, message.userId)) {
		startRun(
			{ ...context, ...(message.invoked ? { invokedBy: message.userId } : {}) },
			message.handle,
			message.text,
			undefined,
			context.claimantSessionId,
			false,
			{
				entryId: message.entry,
				userId: message.userId,
				...(message.focus ? { focus: message.focus } : {}),
				...(message.orchestrated ? { orchestrated: message.orchestrated.source } : {}),
			},
			message.references,
		);
		return "reached";
	}
	let entry = chat.entries.find(value => value.id === message.entry);
	if (!entry) return "unread";
	// Its caller was told, as the Chat closed, that no turn read it (`shut`): it doesn't go in line for
	// the Chat that opens next, which would read it after all. A retry of the caller delivers it.
	if (message.waiter && !chat.deliveries?.has(message.waiter)) return "unread";
	let item: Queued = {
		entry: entry.id,
		handle: message.handle,
		text: message.text,
		...(message.references?.length ? { references: message.references } : {}),
		userId: message.userId,
		...(context.claimantSessionId ? { sessionId: context.claimantSessionId } : {}),
		...(message.focus ? { focus: message.focus } : {}),
		...(message.orchestrated ? { orchestrated: message.orchestrated } : {}),
		...(message.invoked ? { invoked: true as const } : {}),
	};
	// Its caller hears how that went, from it: a Chat that closes meanwhile leaves the telling to it.
	if (message.waiter) message.waiter.lining = true;
	let reached = await lineUpSaved(context, entry, item);
	if (unsent) resume(context);
	return reached;
}

/**
 * Puts a message already saved in the transcript in line at once, where it goes among those
 * waiting, then saves its row and its place: nothing that comes after it can start ahead of it
 * meanwhile. Answers `reached` once both are saved and it still waits, which is as good as reaching
 * a turn, or once a turn the line started for it meanwhile has begun, its start saved. One whose
 * row or place could not be saved is let go at once, and Chat says so: as last saved, nothing would
 * keep it waiting were this process to stop. That one, once that is saved, one a document being
 * archived or deleted lets go, and one let go meanwhile answer `unread`; one let go whose notice
 * couldn't be saved either answers `unknown`, as what was last saved may yet run it, as does one put
 * in line as its Chat closes, whose fate the close's own save decides.
 */
async function lineUpSaved(context: Room, entry: Wire.Entry, item: Queued): Promise<Reached> {
	let { chat } = context;
	// A document being archived or deleted keeps no line: it is let go at once, saying why.
	if (chat.lineClosed) {
		item.delivered?.(chat.lineClosed);
		settleItem(item);
		if (chat.lineClosed === "archived") {
			await postNotice(context, unread(item.handle, ARCHIVED), undefined, ulid()).catch(err =>
				console.error("[chat] could not say that a waiting message was not read:", err)
			);
		}
		return "unread";
	}
	// Still given to the turn until its row is saved: a save meanwhile keeps the mark, so a process
	// that dies then says it may not have been read rather than nothing.
	lineUp(context, entry, item);
	// Closing, it starts nothing more: its row keeps it for the Chat that opens it next, and the close
	// saves the entry with its place.
	let closing = chat.closed;
	// Whether a turn the line starts for it meanwhile began, its start saved (`true`), or why not.
	let began = Promise.withResolvers<true | LetGo>();
	item.delivered = outcome => began.resolve(outcome);
	if (!closing) {
		joinLine(context, item);
		announce(context.server, context.room, entry);
	}
	let unsaved = (err: unknown) => {
		console.error("[chat] could not save a message's place in line:", err);
		return false;
	};
	let rowKept = await saveRow(context, item).then(() => true, unsaved);
	// No longer given to a turn, nor said maybe unread: it waits in line with its row, or it is let go,
	// which says so. Everyone is told as it is saved so.
	let wasUnconfirmed = !!entry.unconfirmed;
	delete (entry as MemberEntry).turnGiven;
	delete entry.unconfirmed;
	// Closing: whether it waits for the Chat that opens next is for the close's save to say, not this;
	// whoever waited to hear was told as the Chat closed (`shut`).
	if (closing && rowKept) return "unknown";
	let placeKept = rowKept && !closing && await context.persist().then(() => true, unsaved);
	if (!closing) {
		let at = chat.queue.indexOf(item);
		if (at === -1) {
			// Let go meanwhile, for another reason, which said so.
			if (entry.queued?.started === undefined) return "unread";
			// Started from the line meanwhile: with its own place saved it is kept either way, else only
			// once that turn has begun, its start saved. A start whose turn didn't begin is undone, and
			// the message let go, as nothing saved would keep or answer it.
			if (placeKept || await began.promise === true) return "reached";
			if (entry.queued) delete entry.queued.started;
			delete (entry as MemberEntry).turnRunning;
			delete (entry as MemberEntry).turnWrote;
		} else {
			if (placeKept) {
				if (wasUnconfirmed) announce(context.server, context.room, entry);
				return "reached";
			}
			chat.queue.splice(at, 1);
			reline(context);
		}
	}
	leave(entry);
	settleItem(item);
	// Said with whatever is saved next, closing or not, so it is never let go without a word.
	say(chat, context.server, context.room, {
		id: ulid(),
		author: { kind: "system" },
		text: unread(item.handle, LINE_UNSAVED),
		ts: now(),
	});
	announce(context.server, context.room, entry);
	// Closing, the close saves it, and no row of it was kept; whether that save is made is for it to say.
	if (closing) return "unknown";
	// Only once that is saved does its row go, and is it known not to be read: until then, a save that
	// another change made meanwhile may have kept it waiting, with its row, for the next process to run.
	let said = await context.persist().then(
		() => true,
		err => {
			console.error("[chat] could not say that a waiting message was not read:", err);
			return false;
		},
	);
	if (!said) return "unknown";
	if (rowKept) dropRow(context, item.entry);
	return "unread";
}

/** Why a message given up its place in line was not read: it couldn't be saved there. */
const LINE_UNSAVED = "its place in line couldn't be saved. Send it again.";

/**
 * Marks a message given to the running turn, whose machine did not confirm taking it, as one that
 * may not have been read, saved and shown to everyone; its sender can send it again.
 */
async function unconfirmed(context: Room, id: string): Promise<void> {
	let { chat, room, server } = context;
	let entry = chat.entries.find(value => value.id === id);
	if (!entry || chat.closed) return;
	entry.unconfirmed = true;
	delete (entry as MemberEntry).turnGiven;
	announce(server, room, entry);
	await context.persist().catch(err =>
		console.error("[chat] could not save that a message may not have been read:", err)
	);
}

/** How long a closing Chat waits for messages given to its last turn to go into line. */
const CLOSE_GIVING_MS = 1_000;

/**
 * Settles what a turn took of the messages given to it, as it ended: read, no longer given nor said
 * maybe unread, where it got to its end (`reached`); else ones that may not have been read
 * (`unreadGiven`). Saved with whatever the caller saves next.
 */
function tookGiven(context: Room, entries: readonly Wire.Entry[], reached: boolean): void {
	if (!reached) return unreadGiven(context, entries);
	for (let entry of entries) {
		delete (entry as MemberEntry).turnGiven;
		if (!entry.unconfirmed) continue;
		delete entry.unconfirmed;
		announce(context.server, context.room, entry);
	}
}

/**
 * Marks messages given to a turn that ended without being known to have read them as ones that may
 * not have been read (`unconfirmed`), shown to everyone; saved with whatever the caller saves next.
 */
function unreadGiven(context: Room, entries: readonly Wire.Entry[]): void {
	for (let entry of entries) {
		if (!(entry as MemberEntry).turnGiven) continue;
		delete (entry as MemberEntry).turnGiven;
		entry.unconfirmed = true;
		announce(context.server, context.room, entry);
	}
}

/** How long a sender whose access could not be read is held before it is asked again, at first. */
const HOLD_FIRST_MS = 30_000;
/** The longest a held sender waits between two asks: each wait doubles up to this. */
const HOLD_LONGEST_MS = 10 * 60_000;
/** How long a sender's access may stay unread before their waiting messages are let go. */
const HOLD_GIVE_UP_MS = 24 * 60 * 60_000;

/** Why a held sender's waiting messages are let go after a day of not knowing. */
const ACCESS_UNKNOWN = "whether its sender can still edit this document couldn't be checked.";

/** Why a message waiting in line is let go when its sender can no longer edit the document. */
const NO_ACCESS = "its sender can no longer edit this document.";

/** Why a message a restart sent back is let go when its sender signed out of Chopin since. */
const SIGNED_OUT_SINCE = "its sender signed out of Chopin after a restart stopped its reply.";

/** Why a message a restart sent back is let go when GitHub refused its sender's sign-in since. */
const GITHUB_REFUSED_SINCE =
	"GitHub refused its sender's sign-in after a restart stopped its reply.";

/**
 * Why an MCP caller's instruction kept for its machine is let go as it would start: the caller's
 * Chopin sign-in, or the MCP client's access it was sent with, ended while it waited.
 */
const CALLER_ENDED = "its sender's Chopin sign-in, or the access of the MCP client that sent it, "
	+ "ended while it waited for the Planner's machine.";

/**
 * Why an MCP caller's instruction kept for its machine is let go just before its prompt goes out,
 * when whether its caller still stands can't be told then.
 */
const CALLER_UNCONFIRMED = "whether its sender's Chopin sign-in, and the access of the MCP client "
	+ "that sent it, still stand couldn't be confirmed as its turn started.";

/**
 * Why a message a restart sent back is let go when, just before its prompt goes out, whether its
 * sender is still signed in can't be confirmed.
 */
const SIGN_IN_UNCONFIRMED =
	"whether its sender is still signed in to Chopin couldn't be confirmed after a restart stopped its reply.";

/** Why a message a restart sent back is let go, for its sender's sign-in as it was found. */
function signedInReason(signedIn: SignedIn | undefined): string {
	return signedIn === "refused"
		? GITHUB_REFUSED_SINCE
		: signedIn === "signed-out"
		? SIGNED_OUT_SINCE
		: SIGN_IN_UNCONFIRMED;
}

/** Why the messages waiting in line are let go when their document is archived. */
export const ARCHIVED = "this document was archived.";

/** What Chat says of a message Chopin will not read, and why. */
/**
 * How long a message waits for its session's machine to start (`Queued.machine`) before it ends
 * failed, with Retry: an hour, as a kept Build press does (`BUILD_HOLD_MS`).
 */
export const MACHINE_WAIT_MS = 60 * 60_000;

/**
 * Whether `entry` waits in line for its session's machine (`Queued.machine`) and has waited
 * `MACHINE_WAIT_MS` by `at`, in milliseconds since the epoch, counted from when it began to wait:
 * when it was sent, or when its sender's Retry of it was (`Queued.waitingSince`).
 */
export function machineWaitOver(entry: Wire.Entry, at: number): boolean {
	return !!entry.queued?.machine && entry.queued.position !== undefined
		&& ((entry as MemberEntry).heldRetry?.since ?? entry.ts) * 1000 + MACHINE_WAIT_MS <= at;
}

/**
 * What Chat says of a message that waited for its session's machine (`Queued.machine`) and ended
 * unanswered: why, in the refusal's own words where its start failed (`refused`), else that it
 * waited an hour, then whose message wasn't answered.
 */
export function machineDidntStart(refused?: Refusal): (handle: string) => ClassifiedReason {
	let why = refused === undefined
		? "This session's machine didn't start within an hour"
		: refusalWhy(refused);
	return handle => chopinWords(`${why}, so @${handle}'s message wasn't answered.`);
}

/**
 * Whether `refused` says nothing is starting the document's Planner now: its start failed, or no
 * machine or client will take it. What waits for its machine (`Queued.machine`) then ends.
 */
function endsMachineWait(refused: Refusal): boolean {
	return refused.reason === "cant-start" || refused.reason === "start-stalled"
		|| refused.reason === "pool-start-paused" || refused.reason === "no-machine"
		|| refused.reason === "no-client";
}

/**
 * Whether `refusal` says the document's Planner is being started, which a message to it asks for:
 * the message waits for it in line (`Queued.machine`) instead. A start that failed, or a machine
 * that is away, still refuses it.
 */
function startsMachine(refusal: Refusal): boolean {
	return refusal.reason === "waiting" || refusal.reason === "still-starting"
		|| refusal.reason === "runner-moving";
}

function unread(handle: string, reason: string): string {
	return `${PLANNER_NAME} did not read @${handle}'s message: ${reason}`;
}

/**
 * Whether an instruction reached a turn: its own turn started, the person's turn running took it,
 * or it waits in line for a turn of its own, saved there (`reached`); none of those, and none will
 * (`unread`); or it was given to the running turn, whose session did not confirm taking it
 * (`unknown`), so it may have been read and is never given again.
 */
export type Reached = "reached" | "unread" | "unknown";

/**
 * Whether a turn's prompt went out to its Planner (`sent`), may have (`unknown`), certainly did not
 * (`unsent`), or did not because someone stopped the turn first (`stopped`).
 */
export type Sent = "sent" | "unknown" | "unsent" | "stopped";

/** Where an MCP instruction is posted, and who hears whether it reached a turn. */
export type InvokedEntry = {
	/**
	 * The id its Chat entry, or system notice, takes. One Chat already holds was saved by an earlier
	 * call whose turn never started: it is not posted again, and only its turn is started.
	 */
	entryId: string;
	expiresAt?: number;
	/**
	 * For an automatic follow-up whose caller records its delivery itself, which its saved notice
	 * does not show: `begin` is awaited just before its prompt first goes out, and `false` stops the
	 * turn there, unsent; `outcome` is told once whether the prompt went out.
	 */
	sending?: { begin: () => Promise<boolean>; outcome: (sent: Sent) => void };
	/**
	 * Told once, after `invoke` answers nothing, whether the instruction reached a turn, or waits in
	 * line for one, saved there. One given to a turn whose session is still opening can be left
	 * unread by a Chat that closes first. Never told when `invoke` refuses.
	 */
	delivered?: (outcome: Reached) => void;
	/** Set when another document's orchestration sent the instruction. */
	orchestrated?: Orchestrated;
	/**
	 * For a member's instruction whose caller can be asked about again when it starts (an MCP
	 * caller's grant and Chopin login): one sent while a machine starts the document's Planner waits
	 * in line for it (`Queued.machine`), as a Chat message does, instead of being refused. `stands`
	 * reads the caller's standing again just before it is kept, `caller` is kept with it for its start
	 * to read again (`callerStands`), and `waiting` is told once it waits.
	 */
	keep?: { caller: KeptCaller; stands: () => Promise<boolean>; waiting: () => void };
};

/**
 * An instruction another document's orchestration sent (`orchestrate` or `create_document`),
 * posted as the person's message. Its turn is not that person's own request in this document, so
 * a later orchestrated instruction may stop it.
 */
export type Orchestrated = {
	/** The id of the document whose orchestration sent it. */
	source: string;
	/** That document's title, as Chat names it. */
	from: string;
	/**
	 * Interrupts and sends: a turn running that no person asked for here, and that no earlier
	 * instruction from the same document started, is stopped, as Stop stops it, and the instruction
	 * starts next, never given to it mid-run. A person's own request is not cut short: the
	 * instruction waits right behind it. Told once how it was placed, before `invoke` answers
	 * nothing; never when `invoke` refuses. See `place`.
	 */
	interrupt?: (placed: Placed) => void;
};

/** Where an orchestrated instruction that interrupts was placed. */
export type Placed =
	/**
	 * It starts next: at once, or as the turn it stopped (`interrupted`), a turn already stopping or
	 * a background job giving way, ends. `started` is `true` once it began, or why it left the line
	 * first (`LetGo`): `kept` when it stays saved in line for the Chat that opens it next.
	 */
	| { kind: "next"; interrupted: boolean; started: Promise<true | LetGo> }
	/**
	 * It waits behind a person's own request, running or about to start (`behind`, their handle), or
	 * an earlier orchestrated instruction waiting to start (no `behind`), and starts after it.
	 */
	| { kind: "queued"; behind?: string }
	/**
	 * The process is stopping: it stopped nothing, and the instruction waits in line, saved, for
	 * the process that takes over to start.
	 */
	| { kind: "restarting" };

/**
 * Accept an MCP instruction without waiting for its Planner turn.
 *
 * The caller is attributed on the posted message, and the turn runs under the
 * channel's Planner owner. A checkout matters only to the atomic harness, which
 * verifies it before anything is posted and remembers it for the channel. With a
 * `notice`, an automatic follow-up, Chat shows that notice instead of a message
 * and the text goes to the Planner alone, as for any other instruction. While a turn
 * runs, a message is given to it when its harness takes input mid-run and nothing waits in line;
 * otherwise it waits in line, saved there, as a person's message does, and `settled` runs once its
 * own turn has ended. An automatic follow-up needs a turn of its own and is refused while one runs.
 * An orchestrated instruction that interrupts (`invoked.orchestrated.interrupt`) is never given to
 * a running turn: see `place`.
 *
 * It answers nothing (`undefined`) once the instruction's turn has started, it has been handed to
 * the turn running, or it waits in line; `invoked.delivered` then hears whether it reached a turn.
 * A turn it starts holds the Chat from before its entry is saved, so no other turn takes the Chat
 * meanwhile. A stopping process starts no turn, gives nothing to a running one and stops none: an
 * instruction, one that interrupts too, waits in line there, saved, for the next process to start,
 * since an MCP caller doesn't ask again. An automatic follow-up, which needs a turn now, is answered
 * `planner-restarting` instead when any other process would start it now, for its route to keep for
 * the next process; otherwise it is refused as it would be anywhere. A turn reserved before the
 * process began stopping still starts once its entry is saved: the Chat is busy from the
 * reservation, and the stopping process waits for it as for any turn running.
 */
export async function invoke(
	context: Room,
	user: { id: string; login: string; avatarUrl?: string },
	text: string,
	checkout?: string,
	focus?: Focus,
	/** Called once, when the invoked turn ends or the message has been given to the one running; never when this refuses. */
	settled?: () => void,
	notice?: string,
	invoked: InvokedEntry = { entryId: ulid() },
): Promise<
	| "planner-unavailable"
	| "planner-not-attached"
	| "planner-owner-unavailable"
	| "planner-busy"
	| "queue-full"
	| "checkout-unverified"
	| "planner-restarting"
	| undefined
> {
	let { chat, server, room } = context;
	if (chat.pendingSends >= MAX_PENDING_SENDS) return "planner-busy";
	chat.pendingSends++;
	let post = async () => {
		if (!context.config.agent || chat.closed || context.rootChannelId) {
			return "planner-unavailable" as const;
		}
		// With no machine to take it, the instruction is refused. A member's own instruction sent while
		// a machine starts the Planner, which a member's instruction asks for, from a caller who can be
		// asked about again as it starts (`keep`), from the Chopin login it was sent from, waits in line
		// for it instead, as a Chat message does (`Queued.machine`). A start that failed, or a machine
		// that is away, still refuses it.
		let unattached = await context.plannerNotAttached?.();
		let keep = unattached && notice === undefined && !invoked.orchestrated
				&& context.claimantSessionId !== undefined && startsMachine(unattached)
			? invoked.keep
			: undefined;
		if (unattached && !keep) return "planner-not-attached" as const;
		// Its caller's grant and login are read again last before it is kept.
		if (keep && !await keep.stands()) return "planner-not-attached" as const;
		let verified: string | undefined;
		if (checkout !== undefined && context.config.harness === "atomic") {
			verified = await verifiedCheckout(context.repository, checkout);
			if (!verified) return "checkout-unverified" as const;
		}
		try {
			// One kept for its machine finds its owner as its turn starts, as a waiting message does: under
			// a remote harness only the Planner's attachment takes ownership.
			if (!keep) await resolveOwner(context.auth, context.repository, room, claimant(context));
		} catch {
			return "planner-owner-unavailable" as const;
		}
		if (chat.closed) return "planner-unavailable" as const;
		let expired = () =>
			invoked.expiresAt !== undefined
			&& context.auth.clock().getTime() >= invoked.expiresAt;
		// A process that is stopping starts no turn: an automatic follow-up that any other process
		// would start now is answered `planner-restarting`, for its route to keep for the next process.
		// One that no process would start now is answered as it would be anywhere, below.
		if (startsHeld && notice !== undefined && !engaged(chat) && !expired()) {
			return "planner-restarting" as const;
		}
		let posted = chat.entries.find(value => value.id === invoked.entryId);
		// The turn holds the Chat from here, as a message's does, so no other turn starts while its
		// entry is saved; one that would have waits behind it. People are told it runs once the
		// machine has its prompt, so letting go of a turn whose entry can't be saved tells nobody.
		let reserve = () => {
			chat.busy = true;
			chat.turn = begin(chat, user.login, chat.entries.length + (posted ? 0 : 1));
		};
		let unreserve = () => {
			chat.busy = false;
			chat.turn = undefined;
		};
		if (notice !== undefined) {
			if (expired()) return "planner-unavailable" as const;
			// An automatic follow-up needs a turn of its own, which a running one cannot give it.
			if (occupied(chat)) return "planner-busy" as const;
			reserve();
			if (!posted) {
				try {
					await postNotice(context, notice, undefined, invoked.entryId);
				} catch (error) {
					unreserve();
					throw error;
				}
			}
			if (chat.closed || expired()) {
				unreserve();
				return "planner-unavailable" as const;
			}
			if (verified) rememberCheckout(room, verified);
			let waiter = awaiting(chat, invoked.delivered);
			startRun(
				context,
				user.login,
				text,
				{
					quiet: true,
					...(focus ? { focus } : {}),
					...(settled ? { ended: () => settled() } : {}),
					payer: { userId: user.id, handle: user.login },
					...(invoked.sending
						? { sending: invoked.sending.begin, sent: invoked.sending.outcome }
						: {}),
				},
				context.claimantSessionId,
				true,
			);
			waiter?.tell("reached");
			return undefined;
		}
		// An instruction already posted by an earlier call that waits in line, or whose turn started
		// from it, is not started again: it reached, or will reach, a turn of its own. One the line let
		// go unread is delivered again, as one never delivered.
		if (posted?.queued?.position !== undefined || posted?.queued?.started !== undefined) {
			if (verified) rememberCheckout(room, verified);
			if (posted.queued.machine && posted.queued.position !== undefined) keep?.waiting();
			awaiting(chat, invoked.delivered)?.tell("reached");
			settled?.();
			return undefined;
		}
		let interrupt = invoked.orchestrated?.interrupt;
		let own = behindOwn(chat, user.id);
		// One kept for its machine waits in line, given to no turn.
		let idle = !keep && !occupied(chat) && !own;
		// An orchestrated instruction that interrupts is never given to a turn mid-run.
		// Nor is any given to a turn while the process stops: that turn may be cut off.
		let steer = !keep && !idle && !interrupt && canSteer(context, user.id) && !lineAhead(chat)
			&& !own && !chat.lining && !startsHeld;
		// The turn it may be given to, as checked now: a turn that starts while it is saved is not it.
		let way = steer ? chat.steering : undefined;
		if (!idle && !steer) {
			// A stopping process starts no turn: the instruction waits in line, saved, for the next
			// process to start.
			if (chat.queue.length >= MAX_QUEUED_MESSAGES) return "queue-full" as const;
		}
		// Its caller asked again: once it is delivered now, what said it may not have been read (as one
		// whose caller heard it wasn't, as its Chat closed) no longer holds. Not before: delivering it may
		// still fail. Until then it is marked as one being given (`turnGiven`), which each way of
		// delivering it clears in the save that makes it so (`markEntry`, the line's save, `lineUpSaved`,
		// `tookGiven`), and which a process that dies first turns back into the same notice.
		let unconfirmed = !!posted?.unconfirmed;
		if (unconfirmed) (posted as MemberEntry).turnGiven = true;
		if (idle) reserve();
		let source = invoked.orchestrated
			? { source: invoked.orchestrated.source, from: invoked.orchestrated.from }
			: undefined;
		let item: Queued | undefined = !idle && !steer
			? {
				entry: invoked.entryId,
				handle: user.login,
				text,
				userId: user.id,
				...(context.claimantSessionId ? { sessionId: context.claimantSessionId } : {}),
				...(focus ? { focus } : {}),
				...(source ? { orchestrated: source } : {}),
				invoked: true,
				...(keep ? { caller: keep.caller } : {}),
			}
			: undefined;
		let entry = posted;
		// Nothing starts ahead of a message while it is saved to wait in line.
		if (item) chat.lining = (chat.lining ?? 0) + 1;
		let lined = !!item;
		// A person's own instruction that starts a turn at once is saved marked as running, its row
		// first, so a process that dies before its turn saves anything else sends it back (`restore`).
		let rowKept = false;
		try {
			if (!entry) {
				let fresh: MemberEntry = {
					id: invoked.entryId,
					author: { kind: "member", handle: user.login },
					text,
					ts: now(),
					// Given to the running turn, it is saved so until that turn has it and ends (`turnGiven`).
					...(steer ? { turnGiven: true as const } : {}),
				};
				if (item) lineUp(context, fresh, item);
				if (keep) fresh.queued = { ...fresh.queued!, machine: true };
				let row = idle && !source && lineStore(context)
					? runningRow(
						{ ...context, invokedBy: user.id },
						fresh,
						{ userId: user.id, ...(focus ? { focus } : {}) },
						user.login,
						text,
						context.claimantSessionId,
					)
					: undefined;
				let saved = false;
				try {
					if (item) await saveRow(context, item);
					saved = true;
					rowKept = !!row && await keepRow(context, row);
					appendEntries(chat, fresh);
					// Saved marked as running whether or not its row was kept, as a message is (`processSend`).
					if (row) markEntry(context, fresh as MemberEntry);
					await context.persist();
				} catch (error) {
					chat.entries = chat.entries.filter(value => value !== fresh);
					if (item && saved) dropRow(context, item.entry);
					if (rowKept) dropRow(context, fresh.id);
					if (idle) unreserve();
					throw error;
				}
				entry = fresh;
			} else if (item) {
				lineUp(context, entry, item);
				if (keep) entry.queued = { ...entry.queued!, machine: true };
				try {
					await saveRow(context, item);
					// It waits in line with its row, saved so in the save that follows: no longer given, nor
					// said maybe unread.
					delete (entry as MemberEntry).turnGiven;
					delete entry.unconfirmed;
					await context.persist();
				} catch (error) {
					dropRow(context, item.entry);
					leave(entry);
					delete entry.queued;
					if (unconfirmed) {
						entry.unconfirmed = true;
						(entry as MemberEntry).turnGiven = true;
					}
					throw error;
				}
			}
		} catch (error) {
			if (lined) {
				lined = false;
				unline(context);
			}
			throw error;
		} finally {
			if (lined) chat.lining = Math.max(0, (chat.lining ?? 1) - 1);
		}
		if (chat.closed) return "planner-unavailable" as const;
		// The caller has no socket in the room, so nothing else has told it who they are.
		if (!posted) introduce(server, room, { login: user.login, avatarUrl: user.avatarUrl });
		if (verified) rememberCheckout(room, verified);
		let waiter = awaiting(chat, invoked.delivered);
		// A turn it was to be given to may have ended while it was saved, and messages sent before it
		// may have gone into line meanwhile: it goes behind them.
		if (steer && (lineAhead(chat) || chat.lining || behindOwn(chat, user.id))) {
			let behind: Queued = {
				entry: entry.id,
				handle: user.login,
				text,
				userId: user.id,
				...(context.claimantSessionId ? { sessionId: context.claimantSessionId } : {}),
				...(focus ? { focus } : {}),
				...(source ? { orchestrated: source } : {}),
				invoked: true,
				...(settled ? { settled } : {}),
			};
			// Its caller hears how that went, from it (`Waiter.lining`).
			if (waiter) waiter.lining = true;
			let reached = await lineUpSaved(context, entry, behind);
			waiter?.tell(reached);
		} else if (steer) {
			announce(server, room, entry);
			let given = give(context, {
				entry: entry.id,
				handle: user.login,
				text,
				...(focus ? { focus } : {}),
				userId: user.id,
				invoked: true,
				...(source ? { orchestrated: source } : {}),
				...(waiter ? { waiter } : {}),
				...(way ? { way } : {}),
			});
			// Once the turn has it, its end clears what said it may not have been read (`tookGiven`).
			void given.then(outcome => waiter?.tell(outcome), () => waiter?.tell("unread"));
			if (settled) void given.finally(settled).catch(() => {});
		} else if (item) {
			// It waits in line, saved there, which is as good as reaching a turn: it starts one of its
			// own once those ahead of it have ended, and the line keeps the room open meanwhile.
			let started = Promise.withResolvers<true | LetGo>();
			if (interrupt) item.delivered = began => started.resolve(began);
			// Its caller's hold on the room is let go once its own turn has ended.
			if (settled) item.settled = settled;
			if (interrupt) interrupt(place(context, item, invoked.orchestrated!, started.promise));
			else joinLine(context, item);
			announce(server, room, entry);
			keep?.waiting();
			waiter?.tell("reached");
		} else {
			if (!posted) announce(server, room, entry);
			let started = Promise.withResolvers<true | LetGo>();
			startRun(
				{ ...context, invokedBy: user.id },
				user.login,
				text,
				undefined,
				context.claimantSessionId,
				true,
				{
					entryId: entry.id,
					userId: user.id,
					...(focus ? { focus } : {}),
					...(source ? { orchestrated: source.source } : {}),
					...(rowKept ? { rowKept: true as const } : {}),
					...(waiter || interrupt
						? {
							delivered: began => {
								waiter?.tell(began === true ? "reached" : "unread");
								started.resolve(began);
							},
						}
						: {}),
				},
				[],
			);
			interrupt?.({ kind: "next", interrupted: false, started: started.promise });
			// Started here, so this promise holds this turn (and the waiting turns it starts).
			let turn = chat.running;
			if (settled) {
				if (turn) void turn.finally(settled).catch(() => {});
				else settled();
			}
		}
		chat.initiative?.cancel();
		context.memberMessagePersisted?.(entry, context.claimantSessionId, {
			userId: user.id,
			handle: user.login,
		});
		return undefined;
	};
	let enqueue = () => {
		let accepted = chat.sending.then(post, post);
		let completed = accepted.finally(() => chat.pendingSends--);
		chat.sending = completed.then(() => {}, () => {});
		return completed;
	};
	// A member's instruction waits for a starting Planner as a Chat message does; a system notice
	// doesn't ask for a machine.
	if (notice !== undefined || !context.plannerStarting) return enqueue();
	return context.plannerStarting(user.id).catch(() => {}).then(enqueue);
}

/**
 * The files a send names, read from the server's own records and bound to the message in the order
 * given. A file must be an upload of this sender to this document that no other message carries;
 * the count and total are the server's; and an image goes only where the model reads images. A
 * refusal is the words for the person, and `PASSING` where only storage was at fault.
 */
async function acceptAttachments(
	context: Room,
	ws: Socket,
	requestId: string,
	destination: Wire.Destination,
	supplied: unknown,
): Promise<
	| {
		attachments: Wire.Attachment[];
		bind: () => Promise<{ refusal: string; code?: typeof PASSING } | undefined>;
	}
	| { refusal: string; code?: typeof PASSING }
> {
	let limits = attachmentLimits(context.config);
	if (!limits) return { refusal: "files are not accepted here" };
	if (
		!Array.isArray(supplied) || supplied.length === 0
		|| supplied.some(id => typeof id !== "string" || id.length === 0 || id.length > 128)
		|| new Set(supplied).size !== supplied.length
	) return { refusal: "invalid files" };
	if (supplied.length > limits.maxCount) return { refusal: refusalText("too-many", { limits }) };
	let { chatAttachments } = context.auth.storage;
	let ids = supplied as string[];
	try {
		let found = await Promise.all(ids.map(id => chatAttachments.get(context.room, id)));
		let mine = found.filter(value =>
			value && value.uploadedBy === ws.data.principalId
			&& (value.entryId === undefined || value.entryId === requestId)
		);
		if (mine.length !== ids.length) return { refusal: refusalText("gone") };
		let files = mine as NonNullable<(typeof mine)[number]>[];
		let message = checkMessageAttachments(files.map(value => value.size), limits);
		if (message) return { refusal: refusalText(message, { limits }) };
		if (
			destination === "planner" && files.some(value => value.kind === "image")
			&& !await context.readsImages?.(ws.data.principalId)
		) return { refusal: refusalText("images-unavailable") };
		return {
			attachments: files.map(wireAttachment),
			bind: async () => {
				try {
					let bound = await chatAttachments.bind({
						channelId: context.room,
						userId: ws.data.principalId,
						ids,
						entryId: requestId,
					});
					return bound ? undefined : { refusal: refusalText("gone") };
				} catch (err) {
					console.error("[chat] could not bind a message's files:", err);
					return { refusal: "files are temporarily unavailable", code: PASSING };
				}
			},
		};
	} catch (err) {
		console.error("[chat] could not read a message's files:", err);
		return { refusal: "files are temporarily unavailable", code: PASSING };
	}
}

async function processSend(
	context: Room,
	ws: Socket,
	msg: Request<Wire.Send>,
	to: Wire.Destination = msg.to,
): Promise<void> {
	let { chat, room, server } = context;
	let suppliedRequestId = (msg as Request<Wire.Send> & { requestId?: unknown }).requestId;
	if (
		suppliedRequestId !== undefined && (
			typeof suppliedRequestId !== "string" || !REQUEST_ID.test(suppliedRequestId)
		)
	) {
		return fail(ws, msg.rid, "chat request id must be a UUIDv4");
	}
	// Pre-deploy browser tabs did not send request IDs. They keep legacy at-most-once behavior.
	let requestId = suppliedRequestId ?? crypto.randomUUID();
	let handle = ws.data.handle;
	let destination = to;
	if (destination !== "room" && destination !== "planner") {
		return fail(ws, msg.rid, "invalid message destination");
	}
	if (context.rootChannelId) {
		return fail(ws, msg.rid, "this document's Chat is on its root document");
	}
	if (typeof msg.text !== "string") return fail(ws, msg.rid, "invalid message text");
	if (Buffer.byteLength(msg.text) > MAX_MESSAGE_BYTES) {
		return fail(ws, msg.rid, "chat message exceeds the 64 KiB limit");
	}
	let request = requestFingerprint(msg, ws.data.principalId, ws.data.actor?.id);
	if (replay(chat, ws, msg, requestId, request)) return;
	if (chat.closed) return refuseClosed(ws, msg.rid);
	let focus: Focus | undefined;
	let suppliedFocus = (msg as { focus?: unknown }).focus;
	if (suppliedFocus !== undefined) {
		if (typeof suppliedFocus !== "string" || !isChannelId(suppliedFocus)) {
			return fail(ws, msg.rid, "invalid chat focus");
		}
		if (destination === "planner") {
			let child: Awaited<ReturnType<ChildDocuments["resolve"]>>;
			try {
				child = await context.children?.resolve(suppliedFocus);
			} catch (err) {
				// Storage detail stays in the log; the member only learns the child is unavailable,
				// for now: a child that did not resolve for storage's sake may resolve in a moment.
				console.error("[chat] could not resolve the focused child document:", err);
				return fail(ws, msg.rid, "the open child document is unavailable", PASSING);
			}
			if (!child) return fail(ws, msg.rid, "the open child document is unavailable");
			focus = { channelId: child.id, title: child.title };
		}
	}
	let projected: { text: string; references?: Wire.Reference[] };
	try {
		if (context.references) {
			// Asked only when a command is in the message: nothing else reads what the Planner offers.
			let commands = Array.isArray(msg.references)
					&& msg.references.some(item => (item as { kind?: unknown })?.kind === "command")
				? await context.commands?.()
				: undefined;
			projected = await context.references.resolve({
				channelId: room,
				repositoryId: context.repository.id,
				text: msg.text,
				destination,
				requests: msg.references,
				...(commands ? { commands } : {}),
				...(context.fileExists
					? { fileExists: (path: string) => context.fileExists!(path, ws.data.sessionId) }
					: {}),
			});
		} else {
			if (
				msg.references !== undefined && (!Array.isArray(msg.references) || msg.references.length)
			) {
				return fail(ws, msg.rid, "chat references are unavailable");
			}
			let text = msg.text.trim();
			projected = { text: destination === "planner" ? instruction(text) : text };
		}
	} catch (err) {
		// Only a reference the server found at fault is final. Anything else it threw, such as a
		// storage error while it looked a target up, passes: the same message is sent again.
		// A refused command says why: it is what the person reads under the draft they keep.
		if (err instanceof ChatCommandError || err instanceof ChatMentionError) {
			return fail(ws, msg.rid, err.message);
		}
		if (err instanceof ChatReferenceError) {
			return fail(ws, msg.rid, "invalid or unavailable chat reference");
		}
		console.error("[chat] could not resolve a message's references:", err);
		return fail(ws, msg.rid, "chat references are temporarily unavailable", PASSING);
	}
	let text = projected.text;
	let references = projected.references;
	let attached: Wire.Attachment[] = [];
	let bindAttachments:
		| (() => Promise<{ refusal: string; code?: typeof PASSING } | undefined>)
		| undefined;
	let suppliedAttachments = (msg as { attachments?: unknown }).attachments;
	if (suppliedAttachments !== undefined) {
		let accepted = await acceptAttachments(
			context,
			ws,
			requestId,
			destination,
			suppliedAttachments,
		);
		if ("refusal" in accepted) return fail(ws, msg.rid, accepted.refusal, accepted.code);
		attached = accepted.attachments;
		bindAttachments = accepted.bind;
	}
	if (!text && attached.length === 0) return fail(ws, msg.rid, "message text is empty");
	if (chat.closed) return refuseClosed(ws, msg.rid);
	let savedDelivery = delivery(destination, request, text, references);
	let withAttachments = attached.length ? { attachments: attached } : {};

	if (destination === "room") {
		let bindFailure = await bindAttachments?.();
		if (bindFailure) return fail(ws, msg.rid, bindFailure.refusal, bindFailure.code);
		let entry: MemberEntry = {
			id: requestId,
			author: { kind: "member", handle },
			text,
			ts: now(),
			...(references?.length ? { references } : {}),
			...withAttachments,
			delivery: savedDelivery,
		};
		if (!context.commitRoomMessage) appendEntries(chat, entry);
		try {
			if (context.commitRoomMessage) await context.commitRoomMessage(entry);
			else await context.persist();
		} catch {
			if (!context.commitRoomMessage) {
				chat.entries = chat.entries.filter(value => value.id !== entry.id);
			}
			return fail(ws, msg.rid, "could not save message", PASSING);
		}
		reply(ws, msg.rid, { kind: "chat:send", ts: 0, id: entry.id });
		announce(server, room, entry);
		context.roomMessagePublished?.();
		context.memberMessagePersisted?.(entry, context.claimantSessionId, sender(ws));
		chat.backscroll = remember(chat.backscroll, {
			entryId: entry.id,
			handle,
			text,
			...(references?.length ? { references } : {}),
		});
		contributed(context, ws, entry, suppliedFocus as string | undefined);
		return;
	}
	if (!context.config.agent) {
		let bindFailure = await bindAttachments?.();
		if (bindFailure) return fail(ws, msg.rid, bindFailure.refusal, bindFailure.code);
		let entries: MemberEntry[] = [{
			id: requestId,
			author: { kind: "member", handle },
			text,
			ts: now(),
			...(references?.length ? { references } : {}),
			...withAttachments,
			delivery: savedDelivery,
		}, {
			id: ulid(),
			author: { kind: "system" },
			text: "The agent is not running, so the plan has not been revised.",
			ts: now(),
		}];
		appendEntries(chat, ...entries);
		try {
			await context.persist();
		} catch {
			let ids = new Set(entries.map(entry => entry.id));
			chat.entries = chat.entries.filter(entry => !ids.has(entry.id));
			return fail(ws, msg.rid, "could not save message", PASSING);
		}
		reply(ws, msg.rid, { kind: "chat:send", ts: 0, id: entries[0]!.id });
		for (let entry of entries) announce(server, room, entry);
		context.memberMessagePersisted?.(entries[0]!, context.claimantSessionId, sender(ws));
		return;
	}

	// With no machine to take it (none attached, or its machine away) the message is refused, saying
	// so; one already waiting in line waits for the machine. One sent while its machine is being
	// started, which a message to the Planner asks for, waits in line for it (`machine`).
	let unattached = await context.plannerNotAttached?.();
	let machine = unattached !== undefined && startsMachine(unattached);
	if (unattached && !machine) {
		return fail(ws, msg.rid, unattached.message, "planner-not-attached", unattached.reason);
	}
	let noAccount = await context.aiAccount?.(ws.data.principalId);
	if (noAccount) return fail(ws, msg.rid, noAccount.message, noAccount.code);
	if (chat.closed) return refuseClosed(ws, msg.rid);

	chat.initiative?.cancel();
	// A turn that takes messages mid-run is given this one, unless messages already wait in line:
	// they were sent first, and this one waits behind them.
	// One whose sender already has a message in line, held or not, waits behind it: theirs keep
	// their own order.
	let own = behindOwn(chat, ws.data.principalId);
	let steer = !machine && canSteer(context, ws.data.principalId) && !lineAhead(chat)
		&& !chat.lining && !own;
	// The turn it may be given to, as checked now: a turn that starts while it is saved is not it.
	let way = steer ? chat.steering : undefined;
	let idle = !machine && !occupied(chat) && !own;
	// A process that is stopping starts no turn and keeps nothing new, and says nothing: the browser
	// sends the message again, with the same request id, to the next one. A turn still running that
	// takes messages is given it, as the process waits for that turn before it hands over.
	if (startsHeld && !steer) return refuseClosed(ws, msg.rid);
	if (!idle && !steer && chat.queue.length >= MAX_QUEUED_MESSAGES) {
		return fail(ws, msg.rid, QUEUE_FULL, "queue-full");
	}

	let bindFailure = await bindAttachments?.();
	if (bindFailure) return fail(ws, msg.rid, bindFailure.refusal, bindFailure.code);
	let entry: MemberEntry = {
		id: requestId,
		author: { kind: "member", handle },
		text,
		ts: now(),
		...(references?.length ? { references } : {}),
		...withAttachments,
		delivery: savedDelivery,
		// Given to the running turn, it is saved so until that turn has it and ends (`turnGiven`).
		...(steer && !idle ? { turnGiven: true as const } : {}),
	};
	let item: Queued | undefined;
	// The row of the turn it starts at once, saved before it: the message is saved marked as running,
	// so a process that dies before its turn saves anything else still sends it back (`restore`).
	let row: Queued | undefined;
	if (idle) {
		// The turn holds the Chat from here; people are told it is running once the machine has its
		// prompt.
		chat.busy = true;
		chat.turn = begin(chat, handle, chat.entries.length + 1);
		if (lineStore(context)) {
			let requester = { userId: ws.data.principalId, ...(focus ? { focus } : {}) };
			row = runningRow(context, entry, requester, handle, text, context.claimantSessionId);
		}
	} else if (!steer) {
		// No turn can take it now: it waits in line, saved with its place, for a turn of its own.
		item = {
			entry: entry.id,
			handle,
			text,
			...(references?.length ? { references } : {}),
			userId: ws.data.principalId,
			...(context.claimantSessionId ? { sessionId: context.claimantSessionId } : {}),
			...(focus ? { focus } : {}),
		};
		lineUp(context, entry, item);
		if (machine) entry.queued = { ...entry.queued!, machine: true };
		// Nothing starts ahead of it while it is saved.
		chat.lining = (chat.lining ?? 0) + 1;
	}
	let saved = false;
	try {
		// What its turn needs is saved first, so an entry that says it waits always has it.
		if (item) await saveRow(context, item);
		saved = true;
		let kept = !!row && await keepRow(context, row);
		appendEntries(chat, entry);
		// Saved marked as running whether or not its row was kept: without one, a process that dies
		// before its turn saves anything leaves it to the next one to say the reply was cut off.
		if (row) markEntry(context, entry);
		if (!kept) row = undefined;
		await context.persist();
	} catch {
		chat.entries = chat.entries.filter(value => value.id !== entry.id);
		if (item && saved) dropRow(context, item.entry);
		if (row) dropRow(context, row.entry);
		if (item) unline(context);
		if (idle) {
			chat.busy = false;
			chat.turn = undefined;
			state(chat, server, room);
		}
		return fail(ws, msg.rid, "could not save message", PASSING);
	}
	// In line before it is shown, so it is shown where it stands.
	if (item) {
		chat.lining = (chat.lining ?? 1) - 1;
		if (!chat.closed) joinLine(context, item);
	}
	reply(ws, msg.rid, { kind: "chat:send", ts: 0, id: entry.id });
	if (chat.closed) return;
	// A turn it was to be given to may have ended while it was saved, and messages sent before it
	// may have gone into line meanwhile: it goes behind them.
	if (
		!idle && !item
		&& (lineAhead(chat) || chat.lining || behindOwn(chat, ws.data.principalId))
	) {
		item = {
			entry: entry.id,
			handle,
			text,
			...(references?.length ? { references } : {}),
			userId: ws.data.principalId,
			...(context.claimantSessionId ? { sessionId: context.claimantSessionId } : {}),
			...(focus ? { focus } : {}),
		};
		await lineUpSaved(context, entry, item);
		context.memberMessagePersisted?.(entry, context.claimantSessionId, sender(ws));
		return;
	}
	announce(server, room, entry);
	if (idle) {
		startRun(
			context,
			handle,
			text,
			undefined,
			context.claimantSessionId,
			true,
			{
				entryId: entry.id,
				userId: ws.data.principalId,
				...(focus ? { focus } : {}),
				...(row ? { rowKept: true as const } : {}),
			},
			references,
		);
	} else if (!item) {
		void give(context, {
			entry: entry.id,
			handle,
			text,
			...(references?.length ? { references } : {}),
			...(focus ? { focus } : {}),
			...(way ? { way } : {}),
			userId: ws.data.principalId,
		});
	}
	context.memberMessagePersisted?.(entry, context.claimantSessionId, sender(ws));
}

/**
 * Run a failed Planner turn again for the message that began it: the same message, never a new
 * one. The failed attempt (its failure notice and what the agent wrote during it) leaves the
 * transcript and is saved gone before the room is told, so everyone reads one message and, in
 * time, one reply, and the turn's agent is given the message once and nothing of the attempt.
 * Serialized with sends, so a message and a retry never start two turns.
 */
export async function retry(context: Room, ws: Socket, msg: Request<Wire.Retry>): Promise<void> {
	let { chat } = context;
	let message = (msg as { message?: unknown }).message;
	if (typeof message !== "string" || !message || message.length > 128) {
		return fail(ws, msg.rid, "invalid message id");
	}
	if (context.rootChannelId) {
		return fail(ws, msg.rid, "this document's Chat is on its root document");
	}
	if (chat.pendingSends >= MAX_PENDING_SENDS) {
		return fail(ws, msg.rid, "too many chat messages are waiting to be processed", PASSING);
	}
	chat.pendingSends++;
	let process = () =>
		processRetry(context, ws, msg.rid, message).catch(err => {
			console.error("[chat] a retry failed before its turn started:", err);
			fail(ws, msg.rid, "could not retry the reply", PASSING);
		});
	let enqueue = () => {
		let completed = chat.sending.then(process, process).finally(() => chat.pendingSends--);
		chat.sending = completed.then(() => {}, () => {});
		return completed;
	};
	if (!context.plannerStarting) return enqueue();
	// A Retry that is refused asks for no machine: it would end a stalled document's stall and start
	// a runner for someone it refuses. Whatever it waits for is checked again as it runs.
	if (!await retryable(context, ws, msg.rid, message)) {
		chat.pendingSends--;
		return;
	}
	return context.plannerStarting(ws.data.principalId).catch(() => {}).then(enqueue);
}

/**
 * The room's transcript as a Retry reads it. The top-level Chat leaves out what a thread's turn
 * copied into it, which only that thread's Retry runs again.
 */
function ownEntries(context: Room): Wire.Entry[] {
	let entries = context.threadRoot === undefined
		? context.chat.entries.filter(entry => entry.fromThread === undefined)
		: context.chat.entries;
	return entries.map(publicEntry);
}

/**
 * The failed reply `message` names, if the account on `ws` may retry it now. Otherwise the Retry is
 * refused here, and this is undefined. It only reads the Chat, so it may be asked again.
 */
async function retryable(
	context: Room,
	ws: Socket,
	rid: string,
	message: string,
): Promise<RetryTarget | undefined> {
	let { chat } = context;
	if (chat.closed) return void refuseClosed(ws, rid);
	if (!context.config.agent) return void fail(ws, rid, `${PLANNER_NAME} is not running here`);
	// A message whose wait for its machine is still ending is retried once that end is done: if its
	// failure couldn't be saved, it still waits, as last saved, and this Chat has closed.
	await machineEnded(context, message);
	if (chat.closed) return void refuseClosed(ws, rid);
	let found = retryTarget(ownEntries(context), message);
	if ("refusal" in found) return void fail(ws, rid, found.refusal);
	// Its sender by account, never by login alone: another account may hold that login now.
	let sender = chat.senders?.get(message);
	if (sender === undefined) {
		return void fail(
			ws,
			rid,
			"Chopin restarted since this reply failed, so it can't be retried. Send the message again.",
		);
	}
	if (sender !== ws.data.principalId) {
		return void fail(ws, rid, "only the person who sent the message can retry its reply");
	}
	return found;
}

async function processRetry(
	context: Room,
	ws: Socket,
	rid: string,
	message: string,
): Promise<void> {
	let { chat, room, server } = context;
	let found = await retryable(context, ws, rid, message);
	if (!found) return;
	// One whose machine is being started, which a Retry asks for, waits in line for it as a message
	// sent then does (`holdRetry`); any other refusal says so in a Retry's words.
	let unattached = await context.plannerNotAttached?.();
	if (unattached && !startsMachine(unattached)) return refuseRetry(ws, rid, unattached);
	let noAccount = await context.aiAccount?.(ws.data.principalId);
	if (noAccount) return fail(ws, rid, noAccount.message, noAccount.code);
	let focus: Focus | undefined;
	if (found.failure.focus) {
		let child: Awaited<ReturnType<ChildDocuments["resolve"]>>;
		try {
			child = await context.children?.resolve(found.failure.focus);
		} catch (err) {
			console.error("[chat] could not resolve the focused child document:", err);
			return fail(ws, rid, "the open child document is unavailable", PASSING);
		}
		if (!child) return fail(ws, rid, "the open child document is unavailable");
		focus = { channelId: child.id, title: child.title };
	}
	// Asked again after what was awaited: the machine may have gone meanwhile, and a Retry takes the
	// failed reply out only for a turn that can start, or that waits in line for its machine.
	unattached = await context.plannerNotAttached?.();
	if (unattached && !startsMachine(unattached)) return refuseRetry(ws, rid, unattached);
	if (chat.closed) return refuseClosed(ws, rid);
	if (chat.busy || chat.starting) return fail(ws, rid, `${PLANNER_NAME} is already replying`);
	if (lineAhead(chat) || chat.lining) {
		return fail(
			ws,
			rid,
			`${PLANNER_NAME} has messages waiting to be answered first. Try again once they are.`,
		);
	}
	// A process that is stopping starts no turn, and says nothing: the browser may ask the next one.
	if (startsHeld) return refuseClosed(ws, rid);
	// Read again: the transcript may have moved on while the machine and the child were checked.
	let target = retryTarget(ownEntries(context), message);
	if ("refusal" in target) return fail(ws, rid, target.refusal);
	let { request, removed } = target;
	if (unattached) return holdRetry(context, ws, rid, message, target, focus);
	chat.busy = true;
	let turn = begin(chat, request.author.handle, chat.entries.length);
	chat.turn = turn;
	// Its row is saved first, while the failed attempt and its Retry still show: a save of the
	// transcript meanwhile keeps both. Then the attempt goes and the message is marked running at
	// once, in the save that follows, so a process that dies before the turn saves anything else
	// still sends the message back (`restore`).
	let retried = chat.entries.find(entry => entry.id === request.id) as MemberEntry | undefined;
	let requester = { userId: ws.data.principalId, ...(focus ? { focus } : {}) };
	let row = retried && lineStore(context)
		? runningRow(
			context,
			retried,
			requester,
			request.author.handle,
			request.text,
			context.claimantSessionId,
		)
		: undefined;
	let marked = row && await keepRow(context, row) ? retried : undefined;
	/** Lets go of the Retry: the failed reply stays, or comes back, and nothing starts. */
	let undo = (before?: Wire.Entry[]) => {
		if (before) {
			let added = chat.entries.filter(entry => !before.includes(entry));
			chat.entries = [...before, ...added];
		}
		if (marked) {
			delete marked.turnRunning;
			delete marked.turnWrote;
			dropRow(context, marked.id);
		}
		chat.busy = false;
		chat.turn = undefined;
		state(chat, server, room);
	};
	/**
	 * Why the Retry can't go on after what it awaited, if it can't: its Planner no longer attached,
	 * its Chat closed, or this process stopping, which starts no turn.
	 */
	let stopped = async (): Promise<(() => void | Promise<void>) | undefined> => {
		let gone: Awaited<ReturnType<NonNullable<Room["plannerNotAttached"]>>>;
		try {
			gone = await context.plannerNotAttached?.();
		} catch (err) {
			console.error("[chat] could not tell whether the Planner is attached for a Retry:", err);
			return () => fail(ws, rid, "could not retry the reply", PASSING);
		}
		// A closing Chat, or a stopping process, holds nothing either.
		if (chat.closed || startsHeld) return () => refuseClosed(ws, rid);
		// Its machine is being started again meanwhile: it waits for it, as one selected then does.
		if (gone && startsMachine(gone)) {
			return () => holdRetry(context, ws, rid, message, target, focus);
		}
		if (gone) return () => refuseRetry(ws, rid, gone);
		return undefined;
	};
	// Asked again once the row is saved, last before the failed reply is taken out: the machine may
	// have gone meanwhile.
	let refusal = await stopped();
	if (refusal) {
		undo();
		return refusal();
	}
	// A row that couldn't be saved would leave nothing to send the message back by, were the process
	// to stop before the turn saves anything: the failed reply stays, and the Retry may be asked again.
	if (row && !marked) {
		undo();
		return fail(ws, rid, "could not retry the reply", PASSING);
	}
	let before = chat.entries;
	takeOut(chat, removed);
	turn.entryOffset = chat.entries.length;
	if (marked) markEntry(context, marked);
	try {
		await context.persist();
	} catch {
		undo(before);
		return fail(ws, rid, "could not retry the reply", PASSING);
	}
	// A process that started to stop while that was saved starts no turn, and says nothing: the
	// message, saved as running with its row, is the next process's to pick up (`restore`), as one
	// cut off as it ran.
	if (startsHeld || chat.closed) {
		chat.busy = false;
		chat.turn = undefined;
		state(chat, server, room);
		return refuseClosed(ws, rid);
	}
	// From here it goes on as a message sent now does: a machine that goes while that was saved ends
	// the turn it starts as dropped, with a Retry of its own.
	reply(ws, rid, { kind: "chat:retry", ts: 0, message });
	if (chat.closed) return;
	broadcast(server, room, { kind: "chat:removed", ts: 0, ids: removed });
	chat.initiative?.cancel();
	startRun(
		context,
		request.author.handle,
		request.text,
		undefined,
		context.claimantSessionId,
		true,
		{
			entryId: request.id,
			userId: ws.data.principalId,
			...(focus ? { focus } : {}),
			retry: true,
			...(marked ? { rowKept: true as const } : {}),
		},
		request.references,
	);
}

/** Refuses a Retry its Planner can't take, saying why in a Retry's words. */
function refuseRetry(ws: Socket, rid: string, refusal: Refusal): void {
	fail(ws, rid, retryRefusalWords(refusal), "planner-not-attached", refusal.reason);
}

/**
 * Holds a Retry whose machine is being started, which the Retry asked for, as a message sent then
 * is held (`processSend`): the failed reply is taken back, and the message waits in line for its
 * machine (`Queued.machine`), saved with its row. It runs once, as a Retry, when the Planner
 * attaches, or ends failed again, with Retry, if the machine doesn't start (`endWaitingForMachine`).
 */
async function holdRetry(
	context: Room,
	ws: Socket,
	rid: string,
	message: string,
	{ request, removed }: Pick<RetryTarget, "request" | "removed">,
	focus: Focus | undefined,
): Promise<void> {
	let { chat, room, server } = context;
	let entry = chat.entries.find(value => value.id === request.id);
	if (!entry) return fail(ws, rid, "could not retry the reply", PASSING);
	let item: Queued = {
		entry: entry.id,
		handle: request.author.handle,
		text: request.text,
		...(request.references?.length ? { references: request.references } : {}),
		userId: ws.data.principalId,
		...(context.claimantSessionId ? { sessionId: context.claimantSessionId } : {}),
		...(focus ? { focus } : {}),
		// Saved with its row, for a process that takes over to resume its line by.
		repository: context.repository,
	};
	// What its turn needs is saved first, so an entry that says it waits always has it; nothing starts
	// ahead of it meanwhile.
	chat.lining = (chat.lining ?? 0) + 1;
	try {
		await saveRow(context, item);
	} catch {
		unline(context);
		return fail(ws, rid, "could not retry the reply", PASSING);
	}
	// A Chat that closed, or a process that began stopping, while that was saved holds nothing: as
	// for any Retry then, the browser may ask the next one.
	if (chat.closed || startsHeld) {
		dropRow(context, item.entry);
		unline(context);
		return refuseClosed(ws, rid);
	}
	let before = chat.entries;
	let queued = entry.queued;
	takeOut(chat, removed);
	lineUp(context, entry, item);
	entry.queued = { ...entry.queued!, machine: true };
	// A Retry, run as one, its hour counted from now, not from when its message was sent.
	(entry as MemberEntry).heldRetry = { since: now() };
	try {
		await context.persist();
	} catch {
		let added = chat.entries.filter(value => !before.includes(value));
		chat.entries = [...before, ...added];
		if (queued) entry.queued = queued;
		else delete entry.queued;
		delete (entry as MemberEntry).heldRetry;
		dropRow(context, item.entry);
		unline(context);
		return fail(ws, rid, "could not retry the reply", PASSING);
	}
	chat.lining = Math.max(0, (chat.lining ?? 1) - 1);
	reply(ws, rid, { kind: "chat:retry", ts: 0, message });
	broadcast(server, room, { kind: "chat:removed", ts: 0, ids: removed });
	// Closing, it waits for the Chat that opens next, which its row and place keep it for.
	if (chat.closed) return;
	joinLine(context, item);
	announce(server, room, entry);
}

/**
 * Change the words of one's own message while it waits in line, keeping its place, or take it out
 * of the line and the transcript. Only its sender may, and only until its turn starts. Serialized
 * with sends, so an edit never races the message's own acceptance.
 */
export function editQueued(
	context: Room,
	ws: Socket,
	msg: Request<Wire.EditQueued> | Request<Wire.CancelQueued>,
): Promise<void> {
	let { chat } = context;
	let process = () =>
		processQueued(context, ws, msg).catch(err => {
			console.error("[chat] a waiting message could not be changed:", err);
			fail(ws, msg.rid, "could not change the message", PASSING);
		});
	let completed = chat.sending.then(process, process);
	chat.sending = completed.then(() => {}, () => {});
	return completed;
}

async function processQueued(
	context: Room,
	ws: Socket,
	msg: Request<Wire.EditQueued> | Request<Wire.CancelQueued>,
): Promise<void> {
	let { chat, room, server } = context;
	let message = (msg as { message?: unknown }).message;
	if (typeof message !== "string" || !message || message.length > 128) {
		return fail(ws, msg.rid, "invalid message id");
	}
	if (chat.closed) return refuseClosed(ws, msg.rid);
	let item = chat.queue.find(waiting => waiting.entry === message);
	let entry = chat.entries.find(value => value.id === message);
	if (!item || !entry) return fail(ws, msg.rid, "this message is no longer waiting");
	// A message held because its sender's access can't be read may be taken out by any writer, who
	// reached here with write access; otherwise only its sender changes it.
	let heldOut = msg.kind === "chat:cancel-queued" && chat.heldSenders?.has(item.userId);
	if (item.userId !== ws.data.principalId && !heldOut) {
		return fail(ws, msg.rid, "only the person who sent a message can change it");
	}
	if (msg.kind === "chat:cancel-queued") {
		let before = chat.entries;
		let at = chat.queue.indexOf(item);
		chat.queue.splice(at, 1);
		takeOut(chat, [message]);
		try {
			await context.persist();
		} catch {
			let added = chat.entries.filter(value => !before.includes(value));
			chat.entries = [...before, ...added];
			chat.queue.splice(Math.min(at, chat.queue.length), 0, item);
			return fail(ws, msg.rid, "could not take the message out", PASSING);
		}
		reply(ws, msg.rid, { kind: "chat:cancel-queued", ts: 0, message });
		if (!chat.queue.some(waiting => waiting.userId === item.userId)) release(context, item.userId);
		await forgetRow(context, item.entry);
		item.delivered?.("removed");
		settleItem(item);
		broadcast(server, room, { kind: "chat:removed", ts: 0, ids: [message] });
		reline(context);
		return;
	}
	let words = (msg as { text?: unknown }).text;
	if (typeof words !== "string") return fail(ws, msg.rid, "invalid message text");
	if (Buffer.byteLength(words) > MAX_MESSAGE_BYTES) {
		return fail(ws, msg.rid, "chat message exceeds the 64 KiB limit");
	}
	let text = instruction(words.trim());
	if (!text && !entry.attachments?.length) return fail(ws, msg.rid, "message text is empty");
	let saved = entry as MemberEntry;
	let previous = {
		text: entry.text,
		references: entry.references,
		queued: entry.queued,
		delivery: saved.delivery,
	};
	// Plain words: the references the message was sent with named places in its old words. Its
	// delivery record is kept true to its words, as a stored transcript is checked against it.
	entry.text = text;
	delete entry.references;
	if (saved.delivery) {
		saved.delivery = {
			...saved.delivery,
			canonicalFingerprint: canonicalFingerprint(saved.delivery.destination, text, []),
		};
	}
	let edited = { ...entry.queued!, rev: entry.queued!.rev + 1, edited: now() };
	entry.queued = edited;
	// Its turn, should it start while this is saved, reads the new words.
	item.text = text;
	delete item.references;
	try {
		await context.persist();
	} catch {
		// Only what the edit changed goes back, and only if its turn has not started since.
		if (entry.queued === edited) {
			entry.text = previous.text;
			if (previous.references) entry.references = previous.references;
			if (previous.delivery) saved.delivery = previous.delivery;
			entry.queued = previous.queued;
			item.text = previous.text;
			if (previous.references) item.references = previous.references;
		}
		return fail(ws, msg.rid, "could not save the message", PASSING);
	}
	reply(ws, msg.rid, { kind: "chat:edit-queued", ts: 0, message });
	announce(server, room, entry);
}

/** Say something in the transcript without asking the agent for anything. */
export let { notice, noticeOnce, noticeExclusive, refreshNoticeExclusive } = createNotices({
	now,
	announce,
});

function instructionNotice(
	context: Room,
	text: string,
	comment?: Instruction["comment"],
	id = ulid(),
): void | Promise<void> {
	return postNotice(context, text, comment, id);
}

/** Saves a system notice, then shows it. */
function postNotice(
	context: Room,
	text: string,
	comment: Instruction["comment"] | undefined,
	id: string,
): Promise<void> {
	let { chat, room, server } = context;
	let entry: Wire.Entry = {
		id,
		author: { kind: "system" },
		text,
		ts: now(),
		...(comment ? { comment } : {}),
	};
	appendEntries(chat, entry);
	return context.persist().then(
		() => {
			announce(server, room, entry);
		},
		error => {
			chat.entries = chat.entries.filter(value => value !== entry);
			throw error;
		},
	);
}

/**
 * Start a Planner turn from something other than a message.
 *
 * Accepting a comment is an instruction in a way prose is not — the `@chopin` rule
 * exists to separate conversation from instruction, and a button press is
 * already the latter. What it is not is a thing anybody said, so the transcript
 * gets a system entry explaining why the agent started moving; an agent that
 * begins editing for no visible reason is worse than a noisy log.
 *
 * One a person asked for (`about.asked`) is refused while a turn runs. One the server wrote
 * itself, which nobody is waiting on, waits for the turn to end.
 */
export function instruct(
	context: Room,
	handle: string,
	text: string,
	said: string,
	about: Instruction = {},
): void | Promise<void> {
	let { chat, config, room, server } = context;
	// A child has no Chat to explain the turn in, and its root's Planner reaches it there.
	let reservation = about.reservation;
	if (context.rootChannelId) {
		reservation?.release();
		return report(about, { status: "skipped" });
	}
	let proceed = (): void | Promise<void> => {
		if (chat.closed || about.spent?.() || about.signal?.aborted) {
			reservation?.release();
			return report(about, { status: "skipped" });
		}
		// `AGENT=off` runs the room without one. The decision that got here is
		// still a decision and is already recorded; only the turn is impossible,
		// and saying so beats a session failing to open.
		if (!config.agent) {
			reservation?.release();
			let entry: Wire.Entry = {
				id: ulid(),
				author: { kind: "system" },
				text: "The agent is not running, so the plan has not been revised.",
				ts: now(),
			};
			appendEntries(chat, entry);
			return context.persist().then(() => announce(server, room, entry));
		}

		// Held for it since it was admitted: its turn takes the hold in this same step. A process that
		// began stopping meanwhile starts no turn: the note is said to have failed, as before.
		if (reservation) {
			if (startsHeld) {
				reservation.release();
				return report(about, { status: "failed", unsent: true });
			}
			reservation.take();
			startRun(context, handle, text, about, about.reader ? undefined : context.claimantSessionId);
			return;
		}
		if (occupied(chat)) {
			if (full(chat)) {
				// Saved as it is said: nothing else saves Chat until the turn running now ends.
				let text = `${PLANNER_NAME} has too much to do already. Try again when it has caught up.`;
				return postNotice(context, text, undefined, ulid()).then(
					() => report(about, { status: "failed" }),
					err => {
						console.error("[chat] could not save that the Planner has too much to do:", err);
						return report(about, { status: "failed" });
					},
				);
			}
			let { comment: _comment, notice: _notice, asked: _asked, reservation: _held, ...rest } =
				about;
			chat.waiting.push({
				id: ulid(),
				handle,
				text,
				...rest,
				sessionId: about.reader ? undefined : context.claimantSessionId,
			});
			return;
		}

		startRun(context, handle, text, about, about.reader ? undefined : context.claimantSessionId);
	};
	if (about.spent?.() || about.signal?.aborted) {
		reservation?.release();
		return report(about, { status: "skipped" });
	}
	// An instruction a person asked for (`asked`) cannot wait for the one running: it is refused
	// before it is noticed, unless the Chat was held for it as it was admitted (`reservation`).
	// One handing a person's saved answer over (`requester`) waits.
	if (about.asked && !reservation && occupied(chat)) return report(about, { status: "failed" });
	// Automatic participation replies like any member would, so it announces nothing.
	if (!said) return proceed();
	let announced = instructionNotice(context, said, about.comment, about.notice);
	return announced instanceof Promise
		? announced.then(proceed, error => {
			reservation?.release();
			throw error;
		})
		: proceed();
}

function drafting(
	server: Server<SocketData>,
	room: string,
	draft: TaskDraft,
	state: "running" | "ended",
): void {
	broadcast(server, room, {
		kind: "implementation:drafting",
		ts: 0,
		id: draft.id,
		planRevision: draft.planRevision,
		state,
	});
}

/**
 * The draft that is still running, if one is.
 *
 * A record whose turn has gone without reaching the end of one (a closed room, a failed save)
 * is dropped here rather than tracked down every path that can discard it.
 */
function liveDraft(chat: Chat): TaskDraft | undefined {
	let draft = chat.draft;
	if (!draft) return;
	if (chat.busy && (!draft.turn || chat.turn?.id === draft.turn)) return draft;
	chat.draft = undefined;
}

export type TaskDraftResult =
	| {
		ok: true;
		draft: TaskDraft;
		/** As of the reply: a turn can finish before its request is answered. */
		state: "running" | "ended";
		existing: boolean;
	}
	| { ok: false; reason: string; code?: "planner-not-attached"; refusal?: RefusalCode };

/**
 * Ask the Planner for implementation tasks without a member message.
 *
 * Like an accepted comment, this is an instruction rather than something said:
 * the transcript gets a system line saying who asked, and the instruction goes
 * to the model alone. One draft per document is live, whatever revision it was
 * asked for, since its instruction reads the latest document; asking again
 * returns it, so collaborators opening Build together start one turn. It needs a turn
 * of its own, so it is refused while another one runs. `userId` is the asker's (`handle`): the
 * turn runs on their AI accounts.
 */
export async function draftTasks(
	context: Room,
	handle: string,
	planRevision: number,
	text: string,
	said: string,
	onEnded?: (failure?: string) => void,
	userId?: string,
): Promise<TaskDraftResult> {
	let { chat } = context;
	if (chat.pendingSends >= MAX_PENDING_SENDS) {
		return { ok: false, reason: `${PLANNER_NAME} is busy. Try again in a moment.` };
	}
	chat.pendingSends++;
	let by = userId === undefined ? undefined : { userId, handle };
	let post = () => postDraft(context, handle, planRevision, text, said, onEnded, by);
	let accepted = chat.sending.then(post, post);
	let completed = accepted.finally(() => chat.pendingSends--);
	chat.sending = completed.then(() => {}, () => {});
	return completed;
}

async function postDraft(
	context: Room,
	handle: string,
	planRevision: number,
	text: string,
	said: string,
	onEnded?: (failure?: string) => void,
	by?: Payer,
): Promise<TaskDraftResult> {
	let { chat, config, server, room } = context;
	if (!config.agent) return { ok: false, reason: `${PLANNER_NAME} is not running` };
	if (chat.closed) return { ok: false, reason: "chat is closed" };
	let unattached = await context.plannerNotAttached?.();
	if (unattached) {
		return {
			ok: false,
			reason: unattached.message,
			code: "planner-not-attached",
			refusal: unattached.reason,
		};
	}
	let existing = liveDraft(chat);
	if (existing) {
		if (onEnded) {
			existing.ended ??= [];
			existing.ended.push(onEnded);
		}
		return { ok: true, draft: existing, state: existing.state, existing: true };
	}
	if (occupied(chat)) return { ok: false, reason: BUSY_DRAFT };
	let draft: TaskDraft = {
		id: ulid(),
		planRevision,
		state: "running",
		...(by ? { by } : {}),
		...(onEnded ? { ended: [onEnded] } : {}),
	};
	chat.draft = draft;
	let abandon = (reason: string): TaskDraftResult => {
		if (chat.draft === draft) chat.draft = undefined;
		return { ok: false, reason };
	};
	// Held as the Chat's busy turn while the notice saves, so no other turn starts meanwhile.
	chat.busy = true;
	chat.turn = begin(chat, handle, chat.entries.length);
	state(chat, server, room);
	try {
		await instructionNotice(context, said);
	} catch {
		chat.busy = false;
		chat.turn = undefined;
		state(chat, server, room);
		return abandon("could not save the request");
	}
	if (chat.closed) return abandon("chat is closed");
	startRun(
		{ ...context, draft: draft.id },
		handle,
		text,
		undefined,
		context.claimantSessionId,
		true,
	);
	return {
		ok: true,
		draft,
		state: liveDraft(chat) === draft ? "running" : "ended",
		existing: false,
	};
}

export const BUSY_DRAFT =
	`${PLANNER_NAME} is working on something else. Try again when it has finished.`;

let jobState = safeProjection(state);
let { job, cancelQueuedJobs, stopAfterPersistenceFailure } = createJobQueue({
	state: jobState,
	announce,
	startRun,
	shut,
	lineAhead,
	MAX_QUEUE,
});
export { cancelQueuedJobs, job };

/**
 * Stops the running turn when it is the draft of tasks `draftId` names (`TaskDraft.id`), with
 * `cause` as why it stopped; false when that draft's turn isn't the one running, so a later draft
 * or any other turn runs on. The server's own stop, as a CI system ends a job that produced nothing
 * for too long: whoever needs telling is told by its caller.
 */
export function stopDraft(context: Pick<Room, "chat">, draftId: string, cause: string): boolean {
	let { chat } = context;
	let draft = chat.draft;
	let turn = chat.turnController;
	if (
		!chat.busy || !draft || draft.id !== draftId || !turn || turn.signal.aborted
		|| (draft.turn !== undefined && chat.turn?.id !== draft.turn)
	) return false;
	chat.stopCause = cause;
	turn.abort();
	return true;
}

/**
 * Stop the running turn, or, with none running, withdraw the question a kept Planner session
 * waits on. Anyone may, and the transcript says who did.
 */
export async function abort(context: Room, ws: Socket): Promise<void> {
	let { chat, room, server } = context;
	let turn = chat.busy && !chat.turnController?.signal.aborted
		? chat.turnController
		: undefined;
	chat.initiative?.cancel();
	if (!turn) {
		// A Planner that only waits on a question it asked has nothing else to stop: Stop withdraws it.
		if (chat.retained && chat.retained.session.inputs?.open()) {
			await chat.retained.release({ withdraw: true });
			say(chat, server, room, {
				id: ulid(),
				author: { kind: "system" },
				text: `@${ws.data.handle} stopped ${PLANNER_NAME} and withdrew its open question.`,
				ts: now(),
			});
		}
		return;
	}
	chat.stopCause = `@${ws.data.handle} stopped the turn`;
	turn.abort();
	say(chat, server, room, {
		id: ulid(),
		author: { kind: "system" },
		text: `@${ws.data.handle} stopped the turn.`,
		ts: now(),
	});
}

/**
 * Whether a question this session asked is still open, or an answer to one has
 * not yet reached the client that asked it: letting the session go before then
 * would turn the answer into a cancellation.
 */
function owesInput(session: PlannerSession): boolean {
	let inputs = session.inputs;
	return !!inputs && (inputs.open() > 0 || inputs.held() > 0);
}

/**
 * Keep a Planner session that waits on a question it asked instead of destroying it with its
 * turn: the question belongs to the session, and the next turn reuses it. It is let go once no
 * question is open and every answer has reached its client, when its owner binding ends, or when
 * the chat closes.
 */
function retain(
	context: Room,
	opened: { session: PlannerSession; binding: ActiveOwnerBinding },
): boolean {
	let { chat } = context;
	if (chat.retained && chat.retained.session !== opened.session) return false;
	// A credential renewed as the turn closed is taken below, like one renewed later.
	if (opened.binding.signal.aborted && !credentialRenewed(opened.binding)) return false;
	// A question no member has answered is open work: its request ends with the session. So does
	// an answer its client has not received.
	if (!owesInput(opened.session)) return false;
	if (!chat.retained) {
		let unhold = context.hold?.();
		let releaseWhenIdle = async () => {
			if (chat.busy) await chat.running;
			if (chat.busy || chat.retained?.session !== opened.session) return;
			if (owesInput(opened.session)) return;
			await chat.retained.release();
		};
		let stopInputs = opened.session.inputs?.watch(() => {
			if (chat.retained?.session !== opened.session) return;
			void releaseWhenIdle().catch(err =>
				console.error("[chat] releasing a Planner session that waited on a question failed:", err)
			);
		});
		let released: Promise<void> | undefined;
		let retained: Retained = {
			...opened,
			ended: () => {},
			release: options => {
				if (options?.withdraw) opened.session.withdrawInputs?.();
				return released ??= (async () => {
					if (chat.retained === retained) chat.retained = undefined;
					stopInputs?.();
					retained.binding.signal.removeEventListener("abort", ended);
					try {
						await opened.session.destroy();
					} finally {
						retained.binding.release();
						unhold?.();
						if (chat.agent === opened.session) {
							chat.agent = undefined;
							if (!chat.busy) chat.owner = undefined;
						}
					}
				})();
			},
		};
		let ended = () => {
			if (!retained.binding.signal.aborted) return;
			// A Planner whose client is away keeps its work through a renewed credential, however
			// long that is; its session takes the renewed one when it is next used.
			if (opened.session.suspended?.() && credentialRenewed(retained.binding)) return;
			// One whose client is here takes the renewed credential at once, so its open questions stay
			// open; only an owner who left, or a credential that can't be renewed, ends them.
			if (credentialRenewed(retained.binding)) {
				void rebindRetained(context, retained).then(rebound => {
					if (!rebound) void retained.release();
				}, () => void retained.release());
				return;
			}
			void retained.release();
		};
		retained.ended = ended;
		chat.retained = retained;
		if (opened.binding.signal.aborted) ended();
		else opened.binding.signal.addEventListener("abort", ended, { once: true });
	}
	return true;
}

function currentMemberRequest(chat: Chat): ActiveMemberRequest | undefined {
	let active = chat.activeRequest;
	if (
		!active || chat.closed || !chat.busy || !chat.turnController
		|| chat.turnController.signal.aborted || chat.lifecycle !== active.lifecycle
		|| chat.turn?.id !== active.turnId || !active.userId
	) return undefined;
	let entry = chat.entries.find(value => value.id === active.entryId);
	if (
		entry?.author.kind !== "member" || entry.author.handle !== active.handle
		|| entry.text !== active.text
	) return undefined;
	return active;
}

/**
 * The person the current turn is a request of: whoever's message drives it, or else whoever's saved
 * Decision answer it hands to the Planner, while that answer stands. Undefined in a turn nobody
 * asked for, and once the turn is stopped, has ended or was replaced.
 */
function currentRequester(
	chat: Chat,
): Pick<ActiveMemberRequest, "userId" | "handle" | "claimantSessionId"> | undefined {
	let member = currentMemberRequest(chat);
	if (member) return member;
	let saved = chat.savedRequest;
	if (
		!saved || chat.closed || !chat.busy || !chat.turnController
		|| chat.turnController.signal.aborted || chat.lifecycle !== saved.lifecycle
		|| chat.turn?.id !== saved.turnId || !saved.stands()
	) return undefined;
	return { userId: saved.userId, handle: saved.handle, claimantSessionId: saved.claimantSessionId };
}

/**
 * When the member's request the current Planner turn acts on was made, in server milliseconds: the
 * start of the second their Chat message came in, or when they saved the Decision answer. Nothing
 * in a turn nobody asked for, in a background job, or when it isn't known.
 */
function turnRequestedAt(chat: Chat): number | undefined {
	if (chat.job) return undefined;
	let member = currentMemberRequest(chat);
	if (member) {
		let entry = chat.entries.find(value => value.id === member.entryId);
		return entry ? entry.ts * 1000 : undefined;
	}
	return currentRequester(chat) ? chat.savedRequest?.at : undefined;
}

/** A root's children as a turn of `chat` edits them: what it writes is its payer's doing. */
function causedBy(children: ChildDocuments, cause: () => string | null): ChildDocuments {
	return {
		...children,
		open: (childId, action) =>
			children.open(childId, child =>
				action({
					...child,
					publish: mutation =>
						Service.publish(child.plan, child.server, child.id, mutation, {
							agent: true,
							cause: cause(),
						}),
					cause,
				})),
	};
}

/**
 * The document as a Planner session of `context`'s Chat writes to it. What it writes is the doing of
 * whoever caused the turn writing it (`DocumentTarget.cause`), whichever Chat (root or thread) it
 * runs in: `turn` gives the room a turn's tools write through, with that person fixed as the turn
 * starts, so a tool of a turn that has ended and committed late is never credited to the next one's.
 */
export function documentRoom(context: Room): DocumentRoom {
	let payer = () => context.chat.payer?.userId ?? null;
	return {
		...causedRoom(context, payer),
		turn: () => {
			let cause = payer();
			return causedRoom(context, () => cause);
		},
	};
}

function causedRoom(context: Room, cause: () => string | null): DocumentRoom {
	let { chat, plan, room, server } = context;
	return {
		investigations: context.investigations,
		id: room,
		plan,
		server,
		publish: mutation =>
			Service.publish(plan, server, room, mutation, { agent: true, cause: cause() }),
		cause,
		persist: () => Promise.resolve(context.persist()).then(() => {}),
		exclusive: action => Service.exclusive(plan, action),
		anchors: () => Service.anchors(plan, server, room),
		changes: found => Service.changes(plan, server, room, found),
		jobs: context.jobs,
		...(context.children ? { children: causedBy(context.children, cause) } : {}),
		turnSignal: () => chat.turnController?.signal,
		beforeWrite: async () => await chat.beforeWrite?.(),
		toolFinished: (id, output, success) => chat.toolFinished?.(id, output, success),
		...(context.threadAsked && { decisionsAsked: context.threadAsked }),
		...(context.unsentDecisions && { unsentDecisions: context.unsentDecisions }),
		...(!chat.job && {
			checkReply: (text, signal) =>
				checkPlannerReply(
					text,
					context.decide,
					signal && chat.turnController
						? AbortSignal.any([signal, chat.turnController.signal])
						: signal ?? chat.turnController?.signal ?? new AbortController().signal,
				),
		}),
		currentMemberRequest: () => currentMemberRequest(chat),
		memberRequestedAt: () => turnRequestedAt(chat),
		...(!chat.job && {
			setNeeds: async needs => {
				if (
					chat.closed || !chat.busy || !chat.turnController?.signal
					|| chat.turnController.signal.aborted
				) {
					throw new Error("a document's needs can be set only during a Planner turn");
				}
				let channel = await context.auth.storage.channels.get(room);
				if (!channel) throw new Error("this document is unavailable");
				let set = await (context.setNeeds
					?? ((channel, needs) => setDocumentNeeds(context.auth.storage.channels, channel, needs)))(
						channel,
						needs,
					);
				return set.kind === "os-fixed"
					? { refused: set.kind, message: set.message }
					: { needs: set.channel.needs ?? [] };
			},
			uploadImage: async ({ alt, bytes, mimeType }) => {
				if (
					chat.closed || !chat.busy || !chat.turnController || chat.turnController.signal.aborted
				) {
					throw new Error("images can be stored only during a Planner turn");
				}
				let images = turnImages(chat);
				let channel = await context.auth.storage.channels.get(room);
				if (!channel) throw new Error("this document is unavailable");
				if (channel.archivedAt) throw new Error("this document is archived");
				let uploadedBy = await imageOwner(context);
				let sha256 = createHash("sha256").update(bytes).digest("hex");
				await context.auth.storage.images.put({
					channelId: room,
					sha256,
					mimeType,
					bytes,
					uploadedBy,
					now: context.auth.clock(),
				});
				let path = imagePath(sha256, mimeType);
				let size = imageSize(mimeType, bytes);
				if (chat.turnImages === images) {
					later(images, () =>
						size
							? showImages(context, images, [{
								src: path,
								...(alt === undefined ? {} : { alt }),
								...size,
								generated: true,
							}])
							: showImages(context, images, [], undefined, [{
								before: 0,
								reason: `${headerRefusal(mimeType)}${alt ? ` Alt: ${alt}` : ""}`,
							}]));
				}
				return { path };
			},
		}),
		focusedChild: () =>
			!chat.closed && chat.busy && chat.turnController && !chat.turnController.signal.aborted
				? chat.focus?.channelId
				: undefined,
		readinessInvestigationRequest: async () => {
			let eligible = () =>
				chat.readiness || context.draft && chat.draft?.id === context.draft
					&& chat.draft.state === "running" && chat.draft.turn === chat.turn?.id;
			if (
				!eligible() || chat.closed || !chat.busy || !chat.turnController
				|| chat.turnController.signal.aborted || !chat.turn
			) return;
			let turn = chat.turn.id;
			let binding = await context.activeOwner?.();
			if (!binding) return;
			try {
				let owner = await context.auth.sessions.resolve(binding.ownerSessionId);
				if (
					!owner || !eligible() || chat.turn?.id !== turn
					|| !chat.turnController || chat.turnController.signal.aborted
				) return;
				return { userId: owner.user.id, entryId: `readiness:${turn}` };
			} finally {
				binding.release();
			}
		},
		readReference: async (id, repositoryId) => {
			let reference = chat.referenceCache.get(id);
			if (!reference) throw new Error("reference is not available in this Planner session");
			if (!context.references) throw new Error("chat references are unavailable");
			return context.references.read({
				channelId: room,
				repositoryId,
				reference,
			});
		},
		...(!chat.job && context.createDocument && !context.rootChannelId && {
			createDocument: async (args, signal) => {
				let request = creatorRequest(context, signal);
				if (!request) {
					return {
						ok: false,
						reason: "member-request-required",
						message: MEMBER_REQUEST_REQUIRED.create,
					};
				}
				return context.createDocument!({ ...request, arguments: args });
			},
		}),
		...(!chat.job && context.orchestrate && !context.rootChannelId && {
			orchestrate: async (args, index, signal) => {
				let request = creatorRequest(context, signal);
				if (!request) {
					return {
						ok: false,
						reason: "member-request-required",
						message: MEMBER_REQUEST_REQUIRED.orchestrate,
					};
				}
				return context.orchestrate!({ ...request, arguments: args, index });
			},
		}),
		createResearch: async _question => {
			let active = currentMemberRequest(chat);
			if (!active) {
				throw new Error(
					"research workspaces require the explicit member message driving the current turn",
				);
			}
			let createResearch = context.createResearch;
			if (!createResearch) throw new Error("research workspaces are unavailable");
			return createResearch({
				entryId: active.entryId,
				userId: active.userId,
				handle: active.handle,
				text: active.text,
				question: active.text,
			});
		},
	};
}

/**
 * Who creates or instructs documents for the current turn: the person it is a request of (see
 * `currentRequester`), with the turn's cancellation. Undefined in a turn nobody asked for and in a
 * background job.
 */
function creatorRequest(
	context: Room,
	signal: AbortSignal | undefined,
): Omit<NewDocumentRequest, "sourceId" | "arguments"> | undefined {
	let { chat } = context;
	let active = currentRequester(chat);
	if (chat.job || !active) return undefined;
	let signals = [signal, chat.turnController?.signal].filter(
		(value): value is AbortSignal => !!value,
	);
	return {
		creator: {
			userId: active.userId,
			handle: active.handle,
			...(active.claimantSessionId ? { claimantSessionId: active.claimantSessionId } : {}),
		},
		...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
		announce: document => createdNotice(context, active.handle, document),
	};
}

/**
 * Saves, then shows, the line naming a document the Planner created in the Chat or thread whose
 * turn asked, unless it already holds one.
 */
async function createdNotice(
	context: Room,
	handle: string,
	document: { id: string; title: string; path: string },
): Promise<void> {
	let { chat, room, server } = context;
	if (chat.entries.some(value => value.document?.channelId === document.id)) return;
	let entry: Wire.Entry = {
		id: ulid(),
		author: { kind: "system" },
		text: `${PLANNER_NAME} created ${document.title} for @${handle}.`,
		ts: now(),
		document: { channelId: document.id, title: document.title, path: document.path },
	};
	chat.entries.push(entry);
	try {
		await context.persist();
	} catch (error) {
		chat.entries = chat.entries.filter(value => value !== entry);
		throw error;
	}
	announce(server, room, entry);
}

export function retainReferences(chat: Chat, references: Wire.Reference[]): void {
	for (let reference of references) {
		chat.referenceCache.delete(reference.id);
		chat.referenceCache.set(reference.id, reference);
		while (chat.referenceCache.size > MAX_SESSION_REFERENCES) {
			let oldest = chat.referenceCache.keys().next().value;
			if (typeof oldest !== "string") break;
			chat.referenceCache.delete(oldest);
		}
	}
}

/**
 * What a reply sent from a thread with Also send to Chat does in the top-level Chat once it is
 * there, as a message said in Chat does: the room hears of it, and one to the room may draw the
 * Planner's initiative. One to the Planner is answered in its thread, and copied here as it is.
 */
export function copiedToChat(context: Room, ws: Socket, entry: Wire.Entry, focus?: string): void {
	let { chat } = context;
	context.roomMessagePublished?.();
	context.memberMessagePersisted?.(entry, context.claimantSessionId, sender(ws));
	if (entry.author.kind !== "member") return;
	chat.backscroll = remember(chat.backscroll, {
		entryId: entry.id,
		handle: entry.author.handle,
		text: entry.text,
		...(entry.references?.length ? { references: entry.references } : {}),
	});
	if (publicEntry(entry).to !== "planner") contributed(context, ws, entry, focus);
}

export function sessionBootstrap(
	chat: Chat,
	cursor: number,
	summary: string,
	currentEntryId?: string,
	currentReferences: Wire.Reference[] = [],
	overrideEntries?: Wire.Entry[],
): string | undefined {
	let start = Number.isSafeInteger(cursor) && cursor >= 0 && cursor <= chat.entries.length
		? cursor
		: 0;
	let candidates = (overrideEntries
		?? (chat.forkBootstrap
			? [...chat.forkBootstrap, ...chat.entries.slice(start)]
			: chat.entries.slice(start)))
		.filter(entry => entry.id !== currentEntryId)
		.slice(-100);
	let allReferenceIds = new Set(
		candidates.flatMap(entry => entry.references?.map(reference => reference.id) ?? []),
	);
	let line = (entry: Wire.Entry, readable: Set<string>) => {
		let speaker = entry.author.kind === "member"
			? `@${entry.author.handle}`
			: entry.author.kind === "agent"
			? "Planner"
			: "System";
		// A thread's reply also sent to Chat, and the Planner's answer to it: said in the thread.
		if (entry.fromThread !== undefined) speaker = `${speaker} (in a thread, also sent to Chat)`;
		return `${speaker}: ${annotatedText(entry.text, entry.references, readable)}`;
	};
	let selected: Wire.Entry[] = [];
	let used = 0;
	let partial = false;
	for (let entry of candidates.toReversed()) {
		let rendered = line(entry, allReferenceIds);
		let separator = selected.length > 0 ? 1 : 0;
		if (used + separator + rendered.length > 50_000) {
			if (selected.length === 0) {
				selected.unshift(entry);
				partial = true;
			}
			break;
		}
		selected.unshift(entry);
		used += separator + rendered.length;
	}
	let selectedIds = new Set(selected.map(entry => entry.id));
	let remainingBackscroll = chat.backscroll.filter(said =>
		!said.entryId || !selectedIds.has(said.entryId)
	);
	chat.referenceCache.clear();
	retainReferences(chat, selected.flatMap(entry => entry.references ?? []));
	retainReferences(chat, [
		...remainingBackscroll.flatMap(said => said.references ?? []),
		...currentReferences,
	]);
	let readable = new Set(chat.referenceCache.keys());
	let lines = selected.map(entry => line(entry, readable));
	if (partial && lines[0]) lines[0] = lines[0].slice(-50_000);
	chat.bootstrapEntries = new Set(selected.map(entry => entry.id));
	let transcript = lines.join("\n");
	if (!transcript && !summary) return undefined;
	let durableIds = new Set(
		selected.flatMap(entry => entry.references?.map(reference => reference.id) ?? []),
	);
	let catalog = referenceCatalog(
		[...chat.referenceCache.values()].filter(reference => durableIds.has(reference.id)),
	);
	return [
		"A fresh Planner session starts for each turn.",
		summary ? `Earlier durable summary:\n${summary}` : "",
		transcript ? `Durable conversation context follows:\n${transcript}` : "",
		catalog ?? "",
	].filter(Boolean).join("\n\n");
}

export function consumeBootstrapBackscroll(chat: Chat): void {
	let entries = chat.bootstrapEntries;
	chat.bootstrapEntries = undefined;
	if (!entries?.size) return;
	let unread = (said: Said) => !said.entryId || !entries.has(said.entryId);
	chat.backscroll = chat.backscroll.filter(unread);
	// What a Retry would be given again, the fresh session's transcript already gives it.
	if (chat.givenBackscroll) {
		chat.givenBackscroll = {
			...chat.givenBackscroll,
			said: chat.givenBackscroll.said.filter(unread),
		};
	}
}

/** Readiness is a scheduling hint; the turn and live tools still revalidate ownership. */
export async function jobReady(
	context: Room,
	claimantSessionId: string | undefined,
	job?: Pick<Job, "kind">,
): Promise<boolean> {
	if (!context.config.agent || context.chat.closed || Service.implementationActive(context.plan)) {
		return false;
	}
	if (
		job?.kind === "decision-followup" && context.chat.busy
		&& full(context.chat)
	) return false;
	if (await context.plannerNotAttached?.()) return false;
	try {
		await resolveOwner(
			context.auth,
			context.repository,
			context.room,
			context.plannerNotAttached ? undefined : claimantSessionId,
		);
		return true;
	} catch {
		return false;
	}
}

async function repositorySession(
	context: Room,
	claimantSessionId: string | undefined,
	currentEntryId?: string,
	currentReferences: Wire.Reference[] = [],
	retry = false,
	bootstrapInPrompt = false,
	/** The session of a turn the process before handed over, which this one takes back. */
	adopt?: string,
	/**
	 * The stop of the turn opening it: a session that opens once its turn has stopped serves no one,
	 * so it takes no one's payer and is ended instead of becoming the Planner's session.
	 */
	stop?: AbortSignal,
): Promise<{ session: PlannerSession; binding: ActiveOwnerBinding; bootstrap?: string }> {
	/** Once its turn has stopped, an opening changes nothing of Chat's: the next turn's may be under way. */
	let fence = () => {
		if (stop?.aborted) throw new TurnStoppedWhileOpening();
	};
	let retained = context.chat.retained;
	let reader = !!context.chat.reader;
	let isolated = reader || !!context.chat.job;
	// A background job keeps its isolated session: it never borrows or ends the retained Planner.
	if (retained && !isolated && !adopt) {
		if (!retained.binding.signal.aborted && !retained.binding.currentToken()) {
			await retained.binding.waitForRebind?.();
		}
		let initial = retained.binding;
		if (
			context.chat.retained === retained
			&& !initial.signal.aborted
			&& await initial.revalidate()
			&& context.chat.retained === retained
		) {
			fence();
			context.chat.agent = retained.session;
			context.chat.owner = {
				sessionId: retained.binding.ownerSessionId,
				generation: retained.binding.ownerGeneration,
				revision: retained.binding.credentialRevision,
			};
			return { session: retained.session, binding: retained.binding };
		}
		let rebound = context.chat.retained === retained
			&& ((retained.binding !== initial && !retained.binding.signal.aborted)
				|| await rebindRetained(context, retained));
		if (
			rebound
			&& context.chat.retained === retained
			&& await retained.binding.revalidate()
			&& context.chat.retained === retained
		) {
			fence();
			context.chat.agent = retained.session;
			context.chat.owner = {
				sessionId: retained.binding.ownerSessionId,
				generation: retained.binding.ownerGeneration,
				revision: retained.binding.credentialRevision,
			};
			return { session: retained.session, binding: retained.binding };
		}
		fence();
		await retained.release();
	}
	fence();
	let { ownership, owner, repository } = await resolveOwner(
		context.auth,
		context.repository,
		context.room,
		context.plannerNotAttached ? undefined : claimantSessionId,
	);
	fence();
	if (context.ownerAvailable && context.chat.job?.kind !== "decision-followup") {
		void context.ownerAvailable().catch(() => {});
	}
	let { chat, auth } = context;
	let lifecycle = chat.lifecycle;
	let ownerSessionId = ownership.ownerSessionId!;
	let openingOwner = {
		sessionId: ownerSessionId,
		generation: ownership.generation,
		revision: owner.access.revision,
	};
	chat.openingOwner = openingOwner;
	let binding: ActiveOwnerBinding | undefined;
	let opened: PlannerSession | undefined;
	/** Whether the session became the Planner's; until then it serves only a turn not stopped. */
	let published = false;
	let serving = () => published || !stop?.aborted;
	try {
		binding = await context.activeOwner?.();
		fence();
		if (
			!binding || binding.ownerSessionId !== ownerSessionId
			|| binding.ownerGeneration !== ownership.generation
			|| binding.credentialRevision !== owner.access.revision
			|| binding.repository.id !== repository.id
			|| chat.lifecycle !== lifecycle || chat.openingOwner !== openingOwner
		) {
			throw new OwnerChangedWhileOpening(
				`${PLANNER_NAME}'s owner changed while opening. Try again.`,
			);
		}
		fence();
		await auth.storage.channels.updateAgentContext({
			channelId: context.room,
			ownerSessionId,
			generation: ownership.generation,
			summary: ownership.summary,
			transcriptCursor: ownership.transcriptCursor,
			status: "ready",
			now: new Date(),
		});
		fence();
		chat.referenceCache.clear();
		// A reader's session has no tools and no history of its own, so it neither forks nor moves the
		// Planner's session tree: its reply stays untracked, for the next Planner turn to be told.
		let forkSetup = !isolated && !adopt
			? context.sessionForks?.prepareTurn(currentEntryId, retry)
			: undefined;
		let fullBootstrap = sessionBootstrap(
			chat,
			ownership.transcriptCursor,
			ownership.summary,
			currentEntryId,
			currentReferences,
		);
		let nativeBootstrap = forkSetup?.skipBootstrap
			? sessionBootstrap(
				chat,
				ownership.transcriptCursor,
				ownership.summary,
				currentEntryId,
				currentReferences,
				forkSetup.untrackedEntries ?? [],
			)
			: fullBootstrap;
		let open = context.openPlannerSession
			?? (await import("../harness/session")).openPlannerSession;
		// A session made again starts on the document's choice, not its harness's default.
		let choice = await context.sessionChoice?.(chat.payer).catch((error): undefined => {
			console.error("[chat] could not read the model choice for a new session:", error);
			return undefined;
		});
		// What the room said changes every turn, and a fresh session starts for each one, so it goes
		// before the turn's prompt: the instructions stay the same from turn to turn, and the model
		// provider can reuse its cache of them instead of reading them all again.
		let bootstrap: string | undefined;
		let noting = !!context.tellChat && !isolated && context.config.harness === "atomic";
		let result = await open(binding, {
			room: documentRoom(context),
			repository,
			chat,
			...(forkSetup?.fork ? { fork: forkSetup.fork } : {}),
			...(noting ? { tellChat: context.tellChat } : {}),
			instructions: reader ? READER_INSTRUCTIONS : workspace => {
				let usedNative = !!forkSetup?.skipBootstrap
					&& !(workspace && "remote" in workspace && workspace.forkedNatively === false);
				let chosen = usedNative ? nativeBootstrap : fullBootstrap;
				if (bootstrapInPrompt) bootstrap = chosen;
				return plannerInstructions(
					`${repository.owner}/${repository.name}`,
					bootstrapInPrompt ? undefined : chosen,
					workspace,
					noting,
				);
			},
			model: context.config.model || undefined,
			...(choice?.model || choice?.thinkingLevel ? { choice } : {}),
			harness: context.config.harness,
			...(reader ? { reader: true as const } : {}),
			...(context.threadRoot !== undefined ? { thread: true as const } : {}),
			...(adopt ? { adopt: { sessionId: adopt } } : {}),
			// Read as each turn of the session starts: the session serves turns of several people.
			payer: () => serving() ? chat.payer : undefined,
			sent: () => chat.sent?.(),
			...(context.config.harness === "copilot-sdk"
				? { payerToken: () => serving() ? chat.payerToken : undefined }
				: {}),
		});
		if (!result.ok) {
			fence();
			if (binding.signal.aborted) {
				throw new PlannerOwnerUnavailableError("Chopin's owner is unavailable");
			}
			let cause = (result.error as { cause?: unknown }).cause;
			// The binding failed its recheck as the session began to open: as the check below.
			if (cause instanceof OwnerRecheckFailed) {
				throw new OwnerChangedWhileOpening(
					`${PLANNER_NAME}'s session changed while opening. Try again.`,
				);
			}
			// A session refused for whoever caused the turn says why, in their name.
			let code = (cause as { code?: unknown } | undefined)?.code;
			if (
				cause instanceof Error
				&& (code === "no-ai-account" || code === "no-payer" || code === "planner-outdated"
					|| code === "planner-restoring")
			) throw cause;
			// Its machine went before the turn could start there: the turn ends as dropped, as one its
			// link closed under does.
			if (isPlannerDisconnectedError(cause)) throw cause;
			throw new Error(`Chopin's session is unavailable (${result.error.kind})`);
		}
		opened = result.value;
		if (
			chat.lifecycle !== lifecycle || chat.openingOwner !== openingOwner
			|| binding.signal.aborted || !await binding.revalidate()
		) {
			throw new OwnerChangedWhileOpening(
				`${PLANNER_NAME}'s session changed while opening. Try again.`,
			);
		}
		// Its turn stopped while it opened: nothing has changed for the document, so its context
		// stays as it was, and the session ends below without ever being the Planner's.
		fence();
		chat.agent = opened;
		chat.owner = openingOwner;
		published = true;
		if (!isolated) consumeBootstrapBackscroll(chat);
		else chat.bootstrapEntries = undefined;
		return { session: opened, binding, ...(bootstrap ? { bootstrap } : {}) };
	} catch (err) {
		await opened?.destroy();
		binding?.release();
		// An opening whose turn has stopped, however it failed, leaves Chat's state to the next turn.
		if (err instanceof TurnStoppedWhileOpening || stop?.aborted) throw err;
		chat.bootstrapEntries = undefined;
		await auth.storage.channels.updateAgentContext({
			channelId: context.room,
			ownerSessionId,
			generation: ownership.generation,
			summary: ownership.summary,
			transcriptCursor: ownership.transcriptCursor,
			status: "unavailable",
			now: new Date(),
		}).catch(() => {});
		throw err;
	} finally {
		if (chat.openingOwner === openingOwner) chat.openingOwner = undefined;
	}
}

/**
 * What a turn runs: the document's chosen model and thinking level, checked against what its
 * harness offers now, for every turn a person typed or nobody did, a background job's included. A
 * choice the harness no longer offers, or that could not be read, falls back to its default, and
 * Chat says so once; the composers are told whether the choice could be read.
 */
async function turnChoice(context: Room): Promise<PlannerChoice> {
	let { chat, server, room } = context;
	let unreadable = false;
	let picked = await context.modelChoice?.(chat.payer).catch((error): TurnModel => {
		console.error("[chat] could not read the model choice:", error);
		unreadable = true;
		return { notice: UNREADABLE_NOTICE };
	});
	if (picked?.notice && picked.notice !== chat.modelNotice) {
		say(chat, server, room, {
			id: ulid(),
			author: { kind: "system" },
			text: picked.notice,
			ts: now(),
		});
	}
	chat.modelNotice = picked?.notice;
	if (unreadable !== !!chat.modelUnreadable) {
		chat.modelUnreadable = unreadable;
		broadcast(server, room, { kind: "chat:model-unreadable", ts: 0, unreadable });
	}
	// A turn of a person whose own models couldn't be listed, with nothing naming one, runs none: for
	// want of an AI account where they have none (and are told where to add one), else to be tried
	// again.
	if (picked?.unread && chat.payer) {
		let refusal = await context.aiAccount?.(chat.payer.userId);
		if (refusal?.code === "no-ai-account") {
			// Never "has none" where Copilot couldn't be asked whether they have one.
			throw new NoAiAccountTurnError(
				refusal.message === AI_ACCOUNT_UNCHECKED
					? aiAccountUncheckedFor(chat.payer.handle)
					: noAiAccountFor(chat.payer.handle),
			);
		}
		throw new ModelsUnreadError(modelsUnreadFor(chat.payer.handle));
	}
	let { notice: _, unread: __, ...choice } = picked ?? {};
	return choice;
}

/** The login that may claim Planner ownership for the room; none where only an attachment may. */
function claimant(context: Room): string | undefined {
	return context.plannerNotAttached ? undefined : context.claimantSessionId;
}

class PlannerOwnerUnavailableError extends ChopinTurnError {}

/** The owner, or its binding, changed between the turn's checks while its session opened. */
class OwnerChangedWhileOpening extends PlannerOwnerUnavailableError {}

/**
 * The channel's Planner owner, claimed for the claimant when it has none.
 * Without a claimant only an owner the channel already has will do.
 */
export async function resolveOwner(
	auth: HostedAuth,
	repository: HostedRepository,
	channelId: string,
	claimantSessionId: string | undefined,
) {
	let ownership = claimantSessionId
		? await auth.storage.channels.claimAgentOwner(channelId, claimantSessionId, new Date())
		: (await auth.storage.channels.readAgent(channelId, new Date()))?.agent;
	let ownerSessionId = ownership?.ownerSessionId;
	if (!ownership || !ownerSessionId) {
		throw new PlannerOwnerUnavailableError("This channel's Copilot owner is unavailable.");
	}
	let owner = await auth.sessions.resolve(ownerSessionId);
	if (!owner) {
		throw new PlannerOwnerUnavailableError(
			"The Copilot owner must sign in again or reset this channel's agent.",
		);
	}
	let checked = await auth.sessions.use(
		owner,
		token => auth.github.repositoryAccess(token, repository.owner, repository.name),
	);
	owner = checked.authenticated;
	let current = checked.value;
	if (
		!current
		|| current.id !== repository.id
		|| (!current.permissions.push && !current.permissions.admin)
	) {
		throw new PlannerOwnerUnavailableError(
			"The Copilot owner no longer has repository write access.",
		);
	}
	return { ownership, owner, repository };
}

/**
 * What a call says it came to when its turn ended before it reported: why the turn ended, and
 * whether the call was made at all. One whose input was still being written was never made, so a
 * write it would have made was not; one made may have done its work, and its line says so.
 */
export function cutOff(activity: Pick<Wire.Activity, "name" | "args">, cause: string): string {
	let writes = WRITE_TOOLS.has(activity.name);
	if (activity.args === undefined) {
		return `${writes ? "Not applied" : "Not run"}: ${cause} before the call was made.`;
	}
	return `No result: ${cause} before this call reported one.${
		writes ? " It may have been applied." : ""
	}`;
}

/**
 * Finish anything left mid-sentence, and every call left running, saying `cause`, what ended the
 * turn.
 *
 * A message is normally completed by `assistant.message`, which arrives at the
 * end of a stream. An aborted or failed turn never sends one, so without this
 * the entry keeps its streaming flag and every client goes on drawing a caret
 * after a message that will never be added to.
 */
function settle(chat: Chat, server: Server<SocketData>, room: string, cause: string): void {
	for (let entry of chat.entries) {
		let running = entry.tools?.filter(tool => tool.status === "running");
		if (!entry.streaming && !running?.length) continue;
		for (let activity of running ?? []) {
			let started = chat.timings.get(activity.id) ?? activity.startedAt;
			let finished: Wire.Activity = {
				...activity,
				status: "failed",
				result: cutOff(activity, cause),
				...(started ? { took: Date.now() - started } : {}),
				rev: (activity.rev ?? 0) + 1,
			};
			Object.assign(activity, finished);
			broadcast(server, room, { kind: "chat:tool", ts: 0, entry: entry.id, activity: finished });
		}
		delete entry.streaming;
		announce(server, room, entry);
	}
	chat.timings.clear();
}

/**
 * Who caused a turn, whose AI accounts its models run on: the sender of the message it answers (an
 * orchestrated instruction's is the person whose orchestration posted it as theirs), the person who
 * asked for a task draft, a background job's (`JobTurn.payer`), the person an instruction names
 * (`Instruction.payer`), or whose saved Decision answer it hands over; a turn taken back from the
 * process before keeps the one it had. None for a turn nobody caused (see `namedPayer` for one
 * named by a handle alone).
 */
function turnPayer(
	handle: string,
	member: MemberRequest | undefined,
	about: Instruction | undefined,
	jobTurn: JobTurn | undefined,
	draft: TaskDraft | undefined,
	adopted: Adopting | undefined,
): Payer | undefined {
	if (adopted?.chat.payer) return adopted.chat.payer;
	if (member) return { userId: member.userId, handle };
	if (jobTurn) return jobTurn.payer;
	if (draft) return draft.by;
	if (about?.payer) return about.payer;
	let requester = about?.requester;
	return requester ? { userId: requester.userId, handle: requester.handle } : undefined;
}

/**
 * The person a turn with no payer of its own was set off by, named by their id alone
 * (`Instruction.payerId`) or by their login: whoever answered the Decisions it hands over
 * (`Instruction.answered`, an agent's answer through `/mcp` or `orchestrate` included), or the
 * decision a follow-up job writes the scope of. Undefined when no one signed in to Chopin as them.
 */
async function namedPayer(
	context: Room,
	about: Instruction | undefined,
	jobTurn: JobTurn | undefined,
): Promise<Payer | undefined> {
	if (about?.payerId) {
		let user = await context.auth.storage.users.get(about.payerId);
		return user ? { userId: user.id, handle: user.login } : undefined;
	}
	let job = jobTurn?.job;
	let handle = about?.answered
		?? (job?.kind === "decision-followup"
			? context.plan.records.get(job.target)?.owner
			: undefined);
	if (!handle) return undefined;
	let [user] = await context.auth.storage.users.byLogins([handle]);
	return user ? { userId: user.id, handle: user.login } : undefined;
}

/**
 * Under `HARNESS=copilot-sdk`, the GitHub token of whoever caused the running turn, which its
 * Copilot calls run on: from the login it was sent from where that is theirs, else any login of
 * theirs in this process. A turn nobody caused runs no model (`NoPayerError`), and one whose payer
 * isn't signed in here runs on nobody else's (`PayerRefusedError`).
 */
async function payerToken(context: Room, claimantSessionId: string | undefined): Promise<string> {
	let payer = context.chat.payer;
	if (!payer) throw new NoPayerError();
	let sessions = context.auth.sessions;
	let own = claimantSessionId ? await sessions.resolve(claimantSessionId) : undefined;
	let login = own?.user.id === payer.userId ? own : await sessions.forUser(payer.userId);
	if (!login) throw new PayerRefusedError(signedOutFor(payer.handle));
	return login.access.token;
}

/** Run one turn, then start the next of Chopin's own that waited behind it. */
async function run(
	context: Room,
	handle: string,
	text: string,
	about: Instruction | undefined,
	claimantSessionId: string | undefined,
	reserved = false,
	member?: MemberRequest,
	references: Wire.Reference[] = [],
	jobTurn?: JobTurn,
	adopted?: Adopting,
): Promise<void> {
	let { chat, plan, room, server } = context;
	if (adopted?.handedOn) {
		// Handed on to the next process before this run began: it goes on there.
		if (chat.taking === adopted) chat.taking = undefined;
		forgetHandedTurn(adopted.handed);
		adopted.done.resolve();
		return;
	}
	if (chat.closed) {
		if (jobTurn) finishJob(jobTurn, { status: "failed", reason: DOCUMENT_CLOSED });
		member?.delivered?.("closed");
		about?.sent?.("unsent");
		adopted?.handed.abandon();
		adopted?.done.resolve();
		return;
	}
	// Whose message this turn answers, by account, which only may Retry it: every member turn starts
	// here, sent, from the line, taken back from the process before, or retried.
	if (member) (chat.senders ??= new Map()).set(member.entryId, member.userId);
	let thread = about?.thread;
	// Where this turn's own messages begin, so its last word can be found again. A turn taken back
	// from the process before began where its first entry is.
	let firstEntry = adopted
		? Math.min(
			chat.entries.length,
			...adopted.chat.entries.map(id => chat.entries.findIndex(entry => entry.id === id))
				.filter(at => at >= 0),
		)
		: chat.entries.length;
	let failed = false;
	// What Chat said when the turn failed, which a draft's listeners hear.
	let failedWords: string | undefined;
	/**
	 * The message a restart cut this turn off from, offered Retry rather than sent back: its row is
	 * kept, so the next process knows which account sent it (`restore`).
	 */
	let cutForRetry: string | undefined;
	// The turn a failure notice names, kept past `finally`, which clears the live fields.
	let began: { request?: string; focus?: string } = {};
	let skipped = false;
	// An instruction's turn this process's stop cut off before anything of it was sent.
	let unsent = false;
	// What the room said that this turn's prompt took, and whether its prompt went out: a turn that
	// failed before it did (refused for its payer, a link that dropped, a stop) gives it back for the
	// next turn.
	let drained: Said[] = [];
	let noted = false;
	let delivered = false;
	// Whether it got to its end, not stopped: what it took of messages given to it, it had.
	let reachedEnd = false;
	// Whether its prompt was handed to the session, so it may have gone out; whether `sending`
	// refused it; and whether `sent` has been told.
	let streamed = false;
	let refused = false;
	let told = false;
	let tell = (sent: Sent) => {
		if (told || !about?.sent) return;
		told = true;
		about.sent(sent);
	};
	let confirm = () => {
		delivered = true;
		tell("sent");
	};
	let reader = !!about?.reader;
	let isolated = reader || !!jobTurn;
	chat.backgroundTurn = jobTurn;

	if (!reserved) {
		chat.busy = true;
		// A background job's turn is neither saved nor shown: Chat draws nothing for it.
		chat.turn = begin(chat, handle, chat.entries.length, !!jobTurn);
		chat.acting = thread;
		chat.actingChannel = about?.threadChannel;
		(jobTurn ? jobState : state)(chat, server, room);
	} else {
		chat.acting = thread;
		chat.actingChannel = about?.threadChannel;
	}
	// A turn a person can talk to takes their messages as it works. A background job's session is
	// isolated: it takes none.
	let steered = !jobTurn && chat.turn ? steering(chat.turn.id) : undefined;
	chat.steering = steered;
	let draft = context.draft && chat.draft?.id === context.draft ? chat.draft : undefined;
	// Whose own request the turn carries, before the messages given to it make it theirs too.
	chat.answering = adopted
		? adopted.chat.answering
		: (member && !member.orchestrated) || about?.asked || draft
		? handle
		: about?.answered === undefined
		? undefined
		: about.requester?.handle ?? about.answered;
	// Whoever caused the turn: its models run on their AI accounts, never on those of the turn before.
	chat.payer = turnPayer(handle, member, about, jobTurn, draft, adopted);
	// Nothing in this process waits on how it ends, so a restart may hand it to the next process.
	chat.handable = !jobTurn && !reader && !draft && !about?.ended && !about?.signal
		&& !about?.readiness;
	chat.instructedFrom = member?.orchestrated;
	// One of Chopin's own, which orchestrated instructions stop only so many times in a row.
	let chopins = !jobTurn && !member && chat.answering === undefined;
	member?.delivered?.(true);
	try {
		about?.started?.();
	} catch (err) {
		console.error("[chat] an instruction's start could not be recorded:", err);
	}
	if (draft) {
		draft.state = "running";
		draft.turn = chat.turn?.id;
		drafting(server, room, draft, "running");
	}

	chat.readiness = about?.readiness;
	chat.focus = about?.focus ?? member?.focus;
	began = {
		request: member && chat.turn ? member.entryId : undefined,
		focus: chat.focus?.channelId,
	};
	chat.activeRequest = member && chat.turn
		? {
			entryId: member.entryId,
			userId: member.userId,
			handle,
			text,
			claimantSessionId,
			turnId: chat.turn.id,
			lifecycle: chat.lifecycle,
			...(member.focus ? { focus: member.focus } : {}),
		}
		: undefined;
	chat.savedRequest = !member && !jobTurn && !reader && about?.requester && chat.turn
		? { ...about.requester, turnId: chat.turn.id, lifecycle: chat.lifecycle }
		: undefined;
	chat.messageIds = new Map(adopted?.chat.messageIds);
	chat.toolEntries = new Map(adopted?.chat.toolEntries);
	if (!jobTurn) chat.captured = new Set(adopted?.chat.captured);
	if (jobTurn) {
		chat.job = jobTurn.job;
		chat.jobOutput = undefined;
		chat.jobFailures = 0;
		chat.jobFailureCode = undefined;
		chat.jobCalls = new Map();
	}
	if (reader) chat.reader = true;
	let sendStarted = false;
	let outcome: JobOutcome | undefined;
	let persistenceError: unknown;
	let releaseJobAbort: (() => void) | undefined;
	// What ended the turn, when it failed and nobody stopped it.
	let ending: string | undefined;

	let opened: { session: PlannerSession; binding: ActiveOwnerBinding } | undefined;
	let ownerWatch: ReturnType<typeof ownerSignal> | undefined;
	let turnController = new AbortController();
	let retiring = chat.turn?.id;
	turnController.signal.addEventListener("abort", () => {
		chat.retiredTurn = retiring;
		composed(chat);
	}, { once: true });
	let invalidate = () => turnController.abort();
	if (about?.signal?.aborted) invalidate();
	else about?.signal?.addEventListener("abort", invalidate, { once: true });
	chat.stopCause = undefined;
	chat.turnController = turnController;
	let giveUp: GiveUp = { signal: turnController.signal, done: false };
	let held = isolated ? chat.retained : undefined;
	let heldBinding = held?.binding;
	let heldOwner = chat.owner;
	let heldReferences = held ? new Map(chat.referenceCache) : undefined;
	let handedOver = false;
	// A turn taken back from the process before goes on running the message it was answering.
	let marked = adopted?.chat.request
		? chat.entries.find(entry =>
			entry.id === adopted.chat.request?.entryId && (entry as MemberEntry).turnRunning
		) as MemberEntry | undefined
		: undefined;
	try {
		if (member && !member.orchestrated && chat.turn) {
			marked = await markRunning(context, member, handle, text, claimantSessionId);
		}
		chat.beforeWrite = marked ? aheadOfWrites(context, marked) : undefined;
		if (about?.authorize && !await about.authorize()) {
			skipped = true;
			turnController.abort();
			throw new Error("The turn is no longer authorized.");
		}
		// Only a remote Planner's launches and a Copilot SDK Planner's tokens are each person's, so
		// only there is a payer looked for.
		let harness = context.config.harness;
		if (harness === "remote" || harness === "copilot-sdk") {
			chat.payer ??= await namedPayer(context, about, jobTurn);
		}
		if (harness === "copilot-sdk") {
			chat.payerToken = await payerToken(context, claimantSessionId);
		}
		// Whether the turn can run at all, and what it runs, before anything is opened, read or taken
		// for it: a turn refused here leaves the session, its launch and what the room said as they
		// were. A machine that can't run their turn says so first: their models don't matter there.
		let refusal = context.plannerRefusal?.(chat.payer);
		if (refusal) throw refusal;
		// Under the Copilot SDK this reads the payer's Copilot list once: a model it names is one their
		// Copilot offers, and where the list can't be read, their Copilot decides on their own token.
		let choice = await turnChoice(context);
		// A skill or a prompt template has to open the prompt, as a background job's header does, so
		// their fresh sessions are told what the room said in their instructions instead.
		let command = jobTurn || reader ? undefined : commandReference(references);
		await context.sessionForks?.load?.();
		let openSession = () => {
			let opening = repositorySession(
				context,
				claimantSessionId,
				member?.entryId,
				references,
				!!member?.retry,
				!jobTurn && command === undefined,
				adopted?.handed.sessionId,
				turnController.signal,
			);
			// A session that opens only after the turn gave up on it is nobody's: it is ended, never left
			// open beside the next turn's.
			void opening.then(late => {
				if (!giveUp.done) return;
				if (chat.agent === late.session) chat.agent = undefined;
				late.binding.release();
				return late.session.destroy();
			}, () => {}).catch(err =>
				console.error("[chat] could not end a session that opened late:", err)
			);
			return untilStopped(giveUp, opening);
		};
		let lifecycle = chat.lifecycle;
		let sessionOpened: Awaited<ReturnType<typeof openSession>>;
		try {
			sessionOpened = await openSession();
		} catch (err) {
			// An owner or session that changed while the session opened is a race, not a refusal: the
			// turn opens once more, every check made again. Not once the Chat was reset or closed, the
			// turn was stopped or given up on, or the process began stopping, which opens nothing new;
			// and not for a background job, which waits for its owner to be available again instead.
			if (
				!(err instanceof OwnerChangedWhileOpening) || jobTurn || startsHeld || chat.closed
				|| chat.lifecycle !== lifecycle || turnController.signal.aborted || giveUp.done
			) throw err;
			sessionOpened = await openSession();
		}
		let { bootstrap, ...repositoryOpened } = sessionOpened;
		opened = repositoryOpened;
		// Given once, with the session's first prompt.
		let withBootstrap = (text: string) => {
			let told = bootstrap;
			bootstrap = undefined;
			return withSessionContext(told, text);
		};
		if (about?.signal && about.spent?.()) turnController.abort();
		if (chat.agent !== opened.session || turnController.signal.aborted) {
			throw new Error(`${PLANNER_NAME}'s session changed before the turn started. Try again.`);
		}
		chat.jobToolNames = jobTurn
			? new Set(opened.session.activeTools ?? PLANNER_TOOL_NAMES)
			: undefined;
		let prompt: string;
		// The files sent with the message that began the turn, given with the first attempt's prompt.
		let files: PlannerFiles | undefined;
		// What this turn is told before its prompt when the prompt itself has to open with a command.
		let turnContext: string | undefined;
		if (jobTurn) {
			prompt = jobTurn.prompt;
		} else if (member?.continued) {
			// What its saved session holds of the message isn't known after a restart: the message is
			// given again, after what became of the cut reply, or before it where the message is a
			// command, which has to open the prompt.
			retainReferences(chat, references);
			let available = references.filter(reference => chat.referenceCache.has(reference.id));
			let message = compose([], handle, text, references, available, !!context.invokedBy);
			if (commandReference(references)) {
				prompt = message;
				turnContext = member.continued;
			} else {
				let focus = chat.focus;
				prompt = [member.continued, ...(focus ? [focusContext(focus)] : []), message].join("\n\n");
			}
		} else if (adopted) {
			// Its client already has its prompt: the harness takes the turn it runs.
			prompt = "Go on with the turn Chopin handed over.";
		} else if (reader) {
			// The backscroll and references are the writers' to take.
			prompt = text;
		} else {
			// A skill or a prompt template is Atomic's own `/name args`, which has to open the prompt:
			// what the room said and the focus line wait for the next turn instead of standing before it.
			let opening = command !== undefined;
			// Drained rather than copied: what the agent has been told once should
			// not arrive again on the next turn.
			// A Retry is given again first what the attempt it takes back was given.
			let replayed = member?.retry && chat.givenBackscroll?.entryId === member.entryId
				? chat.givenBackscroll.said
				: [];
			let backscroll = opening ? [] : [...replayed, ...chat.backscroll];
			if (!opening) {
				chat.backscroll = [];
				drained = backscroll;
				chat.givenBackscroll = member ? { entryId: member.entryId, said: backscroll } : undefined;
			}
			let promptReferences = [
				...backscroll.flatMap(said => said.references ?? []),
				...references,
			];
			retainReferences(chat, promptReferences);
			let available = promptReferences.filter(reference => chat.referenceCache.has(reference.id));
			prompt = compose(backscroll, handle, text, references, available, !!context.invokedBy);
			let focus = chat.focus;
			if (focus && !opening) prompt = `${focusContext(focus)}\n\n${prompt}`;
			let notes = await context.sessionForks?.takeNotes?.(member?.entryId, !!member?.retry);
			noted = !!notes;
			if (notes && opening) turnContext = notes;
			else if (notes) prompt = `${notes}\n\n${prompt}`;
		}
		// The message's files go with it, as given again to a continuation too.
		if (
			member && !jobTurn && !adopted && !reader
			&& chat.entries.find(value => value.id === member.entryId)?.attachments?.length
		) {
			let sent = await context.auth.storage.chatAttachments.forEntry(room, member.entryId);
			if (sent.length) {
				files = {
					attachments: sent,
					readsImages: !!await context.readsImages?.(chat.payer?.userId).catch(() => false),
				};
			}
		}
		// A message a restart sent back runs again only for a sender still signed in, asked again here,
		// after every wait of the turn's start: they may have signed out since the line asked.
		if (member?.sentBack && context.signedIn) {
			let signedIn = await context.signedIn(member.userId, claimantSessionId).catch(() =>
				undefined
			);
			if (signedIn !== "live") {
				skipped = true;
				turnController.abort();
				await postNotice(context, unread(handle, signedInReason(signedIn)), undefined, ulid())
					.catch(err => console.error("[chat] could not say that a message was not read:", err));
				throw new Error("The sender of a message a restart sent back is no longer signed in.");
			}
		}
		// So does a kept MCP caller's instruction, only while its caller still stands: its grant or
		// login may have ended while the turn's session opened. Where that can't be told now, it isn't
		// sent either.
		if (member?.caller) {
			let stands = context.callerStands
				? await context.callerStands(member.userId, claimantSessionId, member.caller).catch(() =>
					undefined
				)
				: false;
			if (stands !== true) {
				skipped = true;
				turnController.abort();
				let reason = stands === false ? CALLER_ENDED : CALLER_UNCONFIRMED;
				await postNotice(context, unread(handle, reason), undefined, ulid())
					.catch(err => console.error("[chat] could not say that a message was not read:", err));
				throw new Error("The caller of a kept instruction no longer stands.");
			}
		}
		// Recorded as sending first, so a restart never sends it again; one that can't be is not sent.
		if (about?.sending && !await about.sending()) {
			refused = true;
			skipped = true;
			turnController.abort();
			throw new Error("The instruction is no longer this turn's to send.");
		}
		sendStarted = true;
		chat.sent = confirm;
		// A remote client's link arms the turn with what Chat needs to take it back after a crash. Only
		// the document's own Chat takes a turn back (`adopt`): a thread's turn is not armed, and a crash
		// ends it with its notice and Retry, as a link that drops does.
		if (!jobTurn && chat === context.plan.chat) {
			opened.session.arming?.(turn => armedChat(chat, turn) as unknown as JsonValue | undefined);
		}
		if (!jobTurn) {
			chat.toolFinished = (id, output, success) =>
				finished(context, id, output, success, turnController.signal.aborted);
			chat.toolProgress = (id, output) => progressed(context, id, output);
		}
		ownerWatch = ownerSignal(context, opened);
		let signal = AbortSignal.any([ownerWatch.signal, turnController.signal]);
		if (jobTurn) releaseJobAbort = watchJobAbort(chat, jobTurn, signal);
		if (jobTurn) {
			let session = opened.session;
			let streaming = (async () => {
				let result = await session.stream(prompt, signal, choice);
				for await (let part of result.fullStream) {
					if (turnController.signal.aborted) break;
					translate(context, part);
				}
			})();
			await untilStopped(giveUp, streaming);
		} else {
			let existingDecisions = new Set(plan.records.keys());
			let session = opened.session;
			// Only the first attempt runs the message again; a repair continues it.
			let retrying = !!member?.retry;
			let replies = publishPlannerReplies({
				session: {
					stream: async (text, abort, _choice, sent) => {
						let answers = member
							? { id: member.entryId, ...(retrying ? { retry: true as const } : {}) }
							: undefined;
						retrying = false;
						let context = turnContext;
						turnContext = undefined;
						// A harness of this process has the prompt as it is asked; a machine, once sent.
						streamed = true;
						if (!session.sendsLater) confirm();
						let result = await session.stream(
							withBootstrap(text),
							abort,
							choice,
							sent,
							answers,
							context,
						);
						if (giveUp.done) return result;
						// Its first call is made: a message given to the turn now reaches it, and
						// people are told the turn is running, as the machine has its prompt.
						steered?.open(session);
						if (reserved) state(chat, server, room);
						return result;
					},
				},
				prompt,
				...(files ? { files } : {}),
				signal,
				decide: context.decide,
				repair: !reader,
				// Only a card still holding its question counts: one a person discarded, or that
				// was cancelled, leaves nothing for the people in the room to decide.
				capturedDecisions: () =>
					[...plan.records.values()].filter(record =>
						!existingDecisions.has(record.id) && record.origin === "planner" && !!record.followUp
						&& holdsQuestion(record.status)
					).length,
				keptDecisions: () =>
					[...plan.records.values()].filter(record =>
						existingDecisions.has(record.id) && chat.captured?.has(record.id)
						&& record.origin === "planner" && !!record.followUp && holdsQuestion(record.status)
					).length,
				publish: part => {
					if (giveUp.done) return;
					context.turnOutput?.();
					translate(context, part);
				},
				quiet: quiet => {
					if (!giveUp.done) quieten(chat, server, room, quiet);
				},
				beginAttempt: () => {
					if (giveUp.done) return;
					chat.toolEntries = new Map();
					if (chat.turnImages) chat.turnImages.calls = new Set();
				},
			});
			await untilStopped(giveUp, replies);
		}
		if (jobTurn && chat.closed) throw new ChopinTurnError(DOCUMENT_CLOSED);
		if (chat.interruption) throw new ChopinTurnError(chat.interruption);
		if (jobTurn && turnController.signal.aborted) {
			throw new ChopinTurnError("The Planner turn was stopped.");
		}
		if (jobTurn) {
			outcome = chat.jobOutput === undefined
				? {
					status: "failed",
					reason: chopinWords(
						chat.jobFailureCode
							?? `The Planner ended without calling ${JOB_TOOLS[jobTurn.job.kind]}.`,
					),
				}
				: { status: "done", output: chat.jobOutput };
		}
		// It got to its end, not stopped: what it was given, it had.
		reachedEnd = !turnController.signal.aborted;
	} catch (err) {
		// A turn whose prompt never went out read nothing the room said, nor what threads told it:
		// the next one does.
		if (!delivered && drained.length) {
			chat.backscroll = [...drained, ...chat.backscroll];
			// Back where the next turn takes it, and not given again by a Retry as well.
			chat.givenBackscroll = undefined;
		}
		if (!delivered && noted) {
			void context.sessionForks?.returnNotes?.().catch(error =>
				console.error("[chat] could not give back an unsent turn's thread notes:", error)
			);
		}
		// A turn whose owner or session could not be had because this process began stopping as it
		// opened sent nothing: the restart cut it off before it began, as it cuts a running turn.
		let cut = chat.restartCut
			|| (startsHeld && !sendStarted && err instanceof PlannerOwnerUnavailableError);
		unsent = cut && startsHeld && !sendStarted && !jobTurn && !member;
		// A job whose turn found its machine away before its prompt went out ran nothing: it waits for
		// the machine.
		let machineAway = !!jobTurn && !sendStarted && !chat.interruption && !chat.closed
			&& isPlannerDisconnectedError(err);
		// A job that gave way to a person's turn, or to its machine being away, did not fail: it runs
		// again later.
		if (!jobTurn?.preempted && !machineAway) {
			console.error("[chat] turn failed:", loggedFailure(err));
		}
		// A stop the room asked for is not a failure; an interruption is.
		failed = !turnController.signal.aborted || !!chat.interruption;
		turnController.abort();
		if (jobTurn) {
			// A restart's cut takes nothing from the job: it runs again later, its attempts unspent.
			outcome = cut && startsHeld && !chat.closed
				? PREEMPTED
				: machineAway
				? WAITS_FOR_MACHINE
				: chat.closed
				? { status: "failed", reason: DOCUMENT_CLOSED }
				: {
					status: sendStarted || chat.interruption
						? "failed"
						: jobTurn.job.kind === "decision-followup"
								&& err instanceof PlannerOwnerUnavailableError
						? "deferred"
						: "skipped",
					reason: reasonOf(err),
				};
		} else if (
			// A server going down says nothing of what its closing links ended, only of what it cut off.
			!chat.closed && failed && (!!chat.interruption || !opened?.session.shuttingDown?.())
		) {
			let suspended = !!opened?.session.suspended?.();
			let dropped = suspended || isPlannerDisconnectedError(err);
			if (dropped) ending = "the machine's connection dropped";
			// Read before `chat.interruption` is cleared below.
			let failure = turnFailureOf({
				error: err,
				interruption: chat.interruption,
				suspended: dropped,
				request: chat.activeRequest?.entryId,
				focus: chat.focus?.channelId,
			});
			let notice = ulid();
			// A person's message a restart cut off waits in line again, in the same commit as the notice,
			// for the next process to pick up; one that cannot says so, and offers Retry.
			let requeued = cut && startsHeld && member && !member.orchestrated
				&& await requeueCut(context, notice, !sendStarted && !adopted);
			if (requeued) {
				let { request: _request, ...waits } = failure;
				failure = waits;
			} else if (chat.restartCut && startsHeld) cutForRetry = failure.request;
			let text = requeued
				? chopinWords(
					`A restart interrupted this reply, so @${handle}'s message waits to be answered again.`,
				)
				: dropped
				? chopinWords(
					// A link closed for good took what it had open with it; one kept for its client keeps it.
					// Only a reply a member's message asked for can be run again (`failure.request`).
					err instanceof PlannerLinkClosedError
						? failure.request
							? "This session's machine disconnected during this reply. Whoever sent the message "
								+ "can retry it once the machine is back."
							: "This session's machine disconnected during this reply."
						: failure.request
						? "This session's machine disconnected during this reply. Its open questions are kept, "
							+ "and whoever sent the message can retry it once the machine is back."
						: "This session's machine disconnected during this reply. Its open questions are kept.",
				)
				: failure.kind === "tool"
				? TOOL_UNAVAILABLE
				: err instanceof Error
				? failureText(failure, err, chat.interruption)
				: chopinWords("The agent could not be reached.");
			failedWords = text;
			// Its sender's own browsers hear it is theirs to retry, before the notice reaches them.
			let sender = failure.request ? chat.senders?.get(failure.request) : undefined;
			if (sender && failure.request) {
				context.tellAccount?.(sender, { kind: "chat:yours", ts: 0, requests: [failure.request] });
			}
			say(chat, server, room, failureEntry(text, failure, now(), notice));
		}
		chat.interruption = undefined;
		chat.restartCut = undefined;
	} finally {
		tell(
			streamed
				? "unknown"
				: !refused && !failed && turnController.signal.aborted && !chat.closed
				? "stopped"
				: "unsent",
		);
		ownerWatch?.release();
		steered?.end();
		if (chat.steering === steered) chat.steering = undefined;
		about?.signal?.removeEventListener("abort", invalidate);
		releaseJobAbort?.();
		chat.activeRequest = undefined;
		chat.savedRequest = undefined;
		chat.answering = undefined;
		chat.payer = undefined;
		chat.sent = undefined;
		chat.payerToken = undefined;
		chat.instructedFrom = undefined;
		chat.focus = undefined;
		chat.readiness = undefined;
		chat.turnController = undefined;
		chat.captured = undefined;
		chat.toolFinished = undefined;
		chat.toolProgress = undefined;
		chat.handable = undefined;
		let armed = chat.armed;
		chat.armed = undefined;
		opened?.session.arming?.(undefined);
		// Handed to the next process: the turn goes on there, so its session is neither kept nor
		// ended here, and nothing of its end is said or done here.
		handedOver = chat.handingOver?.held === true || !!adopted?.handedOn;
		let kept = false;
		try {
			// A turn that failed, or whose link dropped under it, still leaves its open questions to the
			// session: a member can answer them, and the client may come back for them.
			if (handedOver) {
				opened?.binding.release();
				if (chat.agent === opened?.session) chat.agent = undefined;
				chat.owner = undefined;
				kept = true;
			} else if (opened && !chat.closed && !isolated && !giveUp.done) {
				kept = retain(context, opened);
			}
			if (!kept) {
				let ending = !isolated && chat.retained?.session === opened?.session
					? chat.retained?.release()
					: opened?.session.destroy();
				// A session the turn gave up on may not answer its end either: it is ended without waiting,
				// and said in the log once its end has waited `END_WARN_MS`, so none runs on unseen.
				if (giveUp.done && ending) {
					let unended = setTimeout(() =>
						console.warn(
							`[chat] a session of document ${room} that stopped answering hasn't ended after `
								+ `${END_WARN_MS / 1000} s`,
						), END_WARN_MS);
					unended.unref?.();
					void ending.catch(err =>
						console.error("[chat] could not end a session that stopped answering:", err)
					).finally(() => clearTimeout(unended));
				} else await ending;
			}
		} catch (err) {
			console.error("[chat] could not close a finished turn:", err);
			if (jobTurn) persistenceError = err;
			else {
				// Fence late tool work, then keep transcript persistence and queue cleanup reachable.
				let stopped = turnController.signal.aborted;
				turnController.abort();
				if (!stopped && !chat.closed) {
					try {
						say(
							chat,
							server,
							room,
							failureEntry(
								chopinWords(`${PLANNER_NAME}'s session could not close cleanly. Try again.`),
								turnFailureOf({ error: err, suspended: false, ...began }),
								now(),
							),
						);
					} catch (noticeError) {
						console.error("[chat] could not announce a failed turn:", noticeError);
					}
				}
			}
		} finally {
			if (!kept) {
				opened?.binding.release();
				if (chat.agent === opened?.session) chat.agent = undefined;
				chat.owner = undefined;
				// The job's own session briefly stood in for the retained one; hand it back,
				// with the references the retained Planner can read.
				if (held && chat.retained === held) {
					chat.agent = held.session;
					chat.owner = held.binding !== heldBinding
						? {
							sessionId: held.binding.ownerSessionId,
							generation: held.binding.ownerGeneration,
							revision: held.binding.credentialRevision,
						}
						: heldOwner;
					if (heldReferences) chat.referenceCache = heldReferences;
				}
			}
		}
		await endTurnImages(chat);
		chat.messageIds = undefined;
		chat.toolEntries = undefined;
		chat.writing = undefined;
		chat.tooling = undefined;
		if (!handedOver) {
			settle(
				chat,
				server,
				room,
				chat.stopCause ?? ending ?? (failed
					? "the turn failed"
					: turnController.signal.aborted
					? "the turn was stopped"
					: "the turn ended"),
			);
		}
		chat.stopCause = undefined;
		if (jobTurn) {
			chat.job = undefined;
			chat.jobOutput = undefined;
			chat.jobFailures = undefined;
			chat.jobFailureCode = undefined;
			chat.jobCalls = undefined;
		}
		chat.jobToolNames = undefined;
		chat.reader = undefined;
		if (!isolated && context.sessionForks && !handedOver) {
			try {
				await context.sessionForks.finishTurn(began.request, chat.entries.slice(firstEntry));
			} catch (err) {
				console.error("[chat] could not save session fork state:", err);
			}
		}
		// The turn ended here, so its message is no longer running: saved so, then its row goes, unless
		// a restart sent the message back to wait in line (`requeueCut`), whose row it is now.
		chat.beforeWrite = undefined;
		if (marked && !handedOver) {
			delete marked.turnRunning;
			delete marked.turnWrote;
		}
		// What was given to it and it took ended with it, saved so with its end: as read where the turn
		// finished, and as one that may not have been read where it didn't (it failed, was stopped or
		// cut). Handed on, the turn goes on in the next process with them still marked given.
		if (!handedOver) {
			let taken = chat.entries.filter(entry => chat.givenTaken?.has(entry.id));
			chat.givenTaken = undefined;
			if (steered) steered.ended = { reached: reachedEnd };
			tookGiven(context, taken, reachedEnd);
		}
		let ended = false;
		try {
			if (!chat.closed) {
				// Saved with the reply, so a process that takes over after this save leaves the turn ended.
				if (armed && !handedOver) markEnded(chat, armed, began.request);
				await context.persist();
				ended = true;
				// Its end saved, a remote turn armed as it ran is kept for the next process no more.
				opened?.session.endSaved?.();
			}
		} catch (err) {
			persistenceError = err;
			console.error("[chat] could not save a finished turn:", err);
		}
		// Its row goes only once the turn's end is saved: until then, what was saved still says the
		// turn runs, and a process that takes over needs the row to send its message back.
		if (
			marked && ended && !handedOver && !waitsInLine(marked, lineThread(context))
			&& marked.id !== cutForRetry
		) await forgetRow(context, marked.id);
		if (jobTurn) {
			if (chat.closed) outcome = { status: "failed", reason: DOCUMENT_CLOSED };
			else if (persistenceError) {
				outcome = { status: "failed", reason: SAVE_FAILED };
			} else if (chat.interruption) {
				outcome = { status: "failed", reason: chat.interruption };
			}
			if (jobTurn.preempted && !chat.closed && !persistenceError) {
				// What its own tool wrote before it gave way is its result; with none, it runs again.
				let output = jobTurn.output ?? (outcome?.status === "done" ? outcome.output : undefined);
				outcome = output === undefined ? PREEMPTED : { status: "done", output };
			}
			if (outcome?.status !== "preempted") {
				chat.preemptions?.delete(`${jobTurn.job.kind}:${jobTurn.job.target}`);
			}
		}

		/*
		 * The agent's cursor outlives the turn by a moment.
		 *
		 * Somebody who looks over just as it finishes should still see where it
		 * got to, and a caret that vanished on the same tick as the last token
		 * would deny them that. Restarted rather than stacked: a queued turn
		 * starting inside the linger must cancel this, or it would take down a
		 * cursor the next turn had just placed.
		 */
		clearTimeout(chat.lingering);
		if (!chat.closed && !handedOver) {
			chat.lingering = setTimeout(() => {
				chat.lingering = undefined;
				Service.release(plan, server, room);
			}, LINGER_MS);
		}
		// After the turn's own persistence, so a read prompted by `ended` sees its tasks.
		if (draft) {
			if (chat.draft === draft) chat.draft = undefined;
			drafting(server, room, draft, "ended");
			let listeners = draft.ended?.splice(0) ?? [];
			for (let notify of listeners) {
				try {
					notify(failedWords);
				} catch (error) {
					console.error("[chat] draft completion hook failed:", error);
				}
			}
		}
	}

	if (persistenceError) {
		stopAfterPersistenceFailure(chat, server, room);
	}
	if (adopted) {
		// A run that failed before the harness took the turn leaves its client told to abort it.
		adopted.handed.abandon();
		forgetHandedTurn(adopted.handed);
		if (chat.taking === adopted) chat.taking = undefined;
		adopted.done.resolve();
	}
	if (handedOver) {
		// It runs on in the next process: nothing here waits on it, and nothing starts after it.
		chat.busy = false;
		return;
	}
	// One of Chopin's own turns that ran to its end lets orchestrated instructions stop the next.
	if (chopins && !turnController.signal.aborted) chat.interruptions = undefined;
	if (jobTurn) {
		finishJob(
			jobTurn,
			outcome ?? { status: "failed", reason: chopinWords("The Planner turn ended.") },
		);
	}

	// Before the drain, so what it records is in place before the next turn reads anything.
	// A failed save closes the chat, and its owner still needs to hear that the turn failed.
	if (about?.ended && (!chat.closed || persistenceError || about.readiness || about.signal)) {
		// The turn is over: nothing it does can be attributed to the thread any more,
		// and anyone joining before the drain must not read it as still working.
		if (chat.acting === thread && chat.actingChannel === about.threadChannel) {
			chat.acting = undefined;
			chat.actingChannel = undefined;
		}
		let said = chat.entries.slice(firstEntry).findLast(entry => entry.author.kind === "agent");
		let stopped = turnController.signal.aborted && !failed;
		await report(about, {
			status: failed || persistenceError
				? "failed"
				: skipped
				? "skipped"
				: stopped
				? "stopped"
				: "done",
			...(unsent && !persistenceError ? { unsent: true as const } : {}),
			...(said?.text.trim() ? { text: said.text } : {}),
		});
	}

	if (chat.closed) return;
	return drain(context, { job: !!jobTurn, outcome });
}

/**
 * Holds `delivered` on the Chat until it is told, once, so a Chat that closes before the
 * instruction reaches a turn tells it so.
 */
function awaiting(
	chat: Chat,
	delivered: ((outcome: Reached) => void) | undefined,
): Waiter | undefined {
	if (!delivered) return undefined;
	let waiting = chat.deliveries ??= new Set();
	let waiter: Waiter = {
		sent: false,
		tell: outcome => {
			if (waiting.delete(waiter)) delivered(outcome);
		},
	};
	waiting.add(waiter);
	return waiter;
}

/**
 * Closes the Chat: it starts no turn from now. Every way it closes comes here (`close`, and a save
 * that failed), so every instruction still waiting to reach a turn it was given to hears that it
 * did not, or, if it was steered to a turn that has not confirmed it, that it may have. What waits
 * in line is kept with the transcript, as it was last saved, for the Chat that opens it next
 * (`resume`): nothing in it is let go. Returns the notes the caller is to show, which are none.
 */
function shut(chat: Chat): Wire.Entry[] {
	chat.closed = true;
	// Each leaves the set as it is told, which a Set's iteration allows. One being saved in line is
	// told how that went once it is (`lineUpSaved`): whether its place was saved decides.
	for (let waiter of chat.deliveries ?? []) {
		if (!waiter.lining) waiter.tell(waiter.sent ? "unknown" : "unread");
	}
	for (let item of chat.queue) settleItem(item);
	unhold(chat);
	return [];
}

/**
 * Starts the next turn, if one may start: the first message waiting in line, else the next of
 * Chopin's own waiting turns. Called when a turn has ended (`ended` says how) and, with none
 * running, when something that held them is over (`ended` absent).
 */
async function drain(
	context: Room,
	ended?: { job: boolean; outcome: JobOutcome | undefined },
): Promise<void> {
	let { chat } = context;
	if (chat.closed) return;
	// Called with nothing running, another call is already starting the next turn.
	if (!ended && chat.starting) return;
	chat.starting = true;
	try {
		await startNext(context, ended);
	} finally {
		chat.starting = false;
	}
}

/**
 * Starts the first message waiting in line as a turn of its own, as its sender's request, after
 * saving that it started, so a restart never starts it twice. One whose sender can no longer edit
 * the document is let go, saying so, and the next is tried. One whose sender's access cannot be read
 * now is held, with every later one of that sender's (`hold`), and the next of anyone else's is
 * tried: a held message no longer orders the others. Says `started`; `empty` when nothing that may
 * start waits; `held` when no machine can take it now, or the process is stopping: the line waits,
 * saved, for one (`resume`, or the next process), and nothing starts ahead of it; or `closed` when
 * the Chat closed as it started.
 */
async function startQueued(
	context: Room,
	ended?: { job: boolean; outcome: JobOutcome | undefined },
): Promise<"started" | "empty" | "held" | "closed"> {
	let { chat, room, server } = context;
	for (;;) {
		let item = chat.queue.find(waiting => !held(chat, waiting));
		if (!item) return "empty";
		let entry = chat.entries.find(value => value.id === item.entry);
		if (!entry) {
			chat.queue.splice(chat.queue.indexOf(item), 1);
			reline(context);
			continue;
		}
		// A person's message still being saved goes ahead of an orchestrated instruction.
		if (item.orchestrated && chat.lining) return "held";
		// An MCP caller's kept instruction asks first whether its caller still stands, whatever its
		// machine is doing: one whose caller ended is let go, saying so, and one whose caller can't be
		// told about now is held and asked about again (`hold`), rather than ended for a machine nothing
		// could ask for on its behalf meanwhile, as after a restart.
		if (item.caller) {
			let first = await callerStanding(context, item);
			if (chat.closed) return "closed";
			if (chat.queue.find(waiting => !held(chat, waiting)) !== item) continue;
			if (first === undefined) {
				await hold(context, item);
				continue;
			}
			if (!first) {
				release(context, item.userId);
				await letGoUnread(context, item, CALLER_ENDED);
				continue;
			}
			// Known to stand again: it waits as any other does.
			release(context, item.userId);
		}
		let refused = await context.plannerNotAttached?.();
		// Its caller stands and nothing is starting its machine, as when a restart held it before
		// anything asked for one: it asks for its machine itself, through the line's gate. Where the
		// gate doesn't ask, that one message is held, let go, or ends its hour, as the gate says, and
		// nothing else in line ends for a machine nobody asked for.
		if (refused?.reason === "no-machine" && item.caller && context.askForWaiting) {
			let asked = await context.askForWaiting(item).catch(err => {
				console.error("[chat] could not ask for a waiting instruction's machine:", err);
				return "unknown" as const;
			});
			if (chat.closed) return "closed";
			if (asked === "gone") continue;
			if (asked === "unknown") {
				if (chat.queue.includes(item)) await hold(context, item);
				continue;
			}
			if (asked === "denied" || asked === "ended") {
				release(context, item.userId);
				if (chat.queue.includes(item)) {
					await letGoUnread(context, item, asked === "denied" ? NO_ACCESS : CALLER_ENDED);
				}
				continue;
			}
			if (asked === "over") {
				await endWaitingForMachine(context, machineDidntStart(), value => value.id === item.entry);
				continue;
			}
			refused = await context.plannerNotAttached?.();
			// Asked, and still nothing starts it: the pool has no machine for it.
		}
		if (refused) {
			// What waits for its machine ends once nothing is starting it, or once its hour is up, as
			// the start stands now.
			let at = Date.now();
			let ends = endsMachineWait(refused);
			// Every other kept instruction waits for its own turn in line, where its caller is asked
			// about and its machine asked for through the gate: nothing asked for one yet.
			let kept = new Set(
				chat.queue.filter(waiting => waiting.caller && waiting !== item).map(waiting =>
					waiting.entry
				),
			);
			await endWaitingForMachine(
				context,
				machineDidntStart(ends ? refused : undefined),
				entry => (ends && !kept.has(entry.id)) || machineWaitOver(entry, at),
			);
			// Ended, so the next in line, a kept instruction among them, is looked at in its turn.
			if (ends && !chat.queue.includes(item)) continue;
			return "held";
		}
		let writes = context.writes
			? await context.writes(item.userId, item.sessionId, item.handle).catch(() => undefined)
			: true;
		// A message a restart sent back runs again only for a sender still signed in to Chopin, as
		// storage says now: not after they signed out, or GitHub refused them, since.
		let recovery = (entry as MemberEntry).recovery;
		let sentBack = !!recovery?.pending;
		let signedIn: SignedIn | undefined = sentBack && context.signedIn
			? await context.signedIn(item.userId, item.sessionId).catch(() => undefined)
			: "live";
		// An MCP caller's instruction kept for its machine starts only while its caller still stands
		// (`KeptCaller`), read again last: never where that can't be asked.
		let stands = !item.caller || await callerStanding(context, item);
		if (chat.closed) return "closed";
		if (startsHeld) return "held";
		// Edited, taken out or started by another call meanwhile: the line is read again.
		if (chat.queue.find(waiting => !held(chat, waiting)) !== item) continue;
		// One that waited its hour for its machine never starts, however soon the Planner attached.
		if (machineWaitOver(entry, Date.now())) {
			await endWaitingForMachine(context, machineDidntStart(), value => value.id === entry.id);
			continue;
		}
		if (
			writes === undefined || signedIn === undefined || signedIn === "pending"
			|| stands === undefined
		) {
			// Who may edit, or whether GitHub refused them, could not be read yet: this sender's
			// messages wait, and the others go on.
			await hold(context, item);
			continue;
		}
		release(context, item.userId);
		chat.queue.splice(chat.queue.indexOf(item), 1);
		if (writes === false || signedIn !== "live" || !stands) {
			if (recovery) delete recovery.pending;
			leave(entry);
			announce(server, room, entry);
			item.delivered?.("access");
			settleItem(item);
			reline(context);
			let reason = writes === false
				? NO_ACCESS
				: !stands
				? CALLER_ENDED
				: signedInReason(signedIn);
			await postNotice(context, unread(item.handle, reason), undefined, ulid()).catch(err =>
				console.error("[chat] could not say that a waiting message was not read:", err)
			);
			await forgetRow(context, item.entry);
			continue;
		}
		leave(entry, now());
		// A Retry that waited for its machine runs as a Retry, and waits no longer (`heldRetry`).
		let waitedRetry = (entry as MemberEntry).heldRetry;
		let retried = !!waitedRetry;
		delete (entry as MemberEntry).heldRetry;
		// A person's own message keeps its row while its turn runs, and is saved as running with its
		// start, for a process that dies under it to send it back (`restore`).
		let rowKept = !item.orchestrated;
		// A message a restart sent back is picked up as its record says, once.
		let picked = pickUp(chat, entry as MemberEntry, item.handle, lineThread(context));
		if (picked.removed.length) takeOut(chat, picked.removed);
		if (rowKept) markEntry(context, entry as MemberEntry);
		reline(context);
		try {
			await context.persist();
		} catch (err) {
			// The line as last saved still holds it, so the Chat that opens it next starts it.
			console.error("[chat] could not save that a waiting message started:", err);
			delete (entry as MemberEntry).turnRunning;
			delete (entry as MemberEntry).turnWrote;
			if (waitedRetry) (entry as MemberEntry).heldRetry = waitedRetry;
			item.delivered?.("kept");
			settleItem(item);
			stopAfterPersistenceFailure(chat, server, room);
			return "closed";
		}
		if (chat.closed) {
			// Its start is saved, but its turn won't begin here: whoever waits to hear is told so.
			item.delivered?.("closed");
			settleItem(item);
			return "closed";
		}
		if (picked.removed.length) {
			broadcast(server, room, { kind: "chat:removed", ts: 0, ids: picked.removed });
		}
		announce(server, room, entry);
		// Its start is saved, so a restart does not start it again: any other's row can go.
		if (!rowKept) await forgetRow(context, item.entry);
		// Its own request, read as it was sent: an MCP caller's or another document's instruction as
		// written, a person's message as theirs.
		let { invokedBy: _invokedBy, draft: _draft, ...shared } = context;
		let turnContext: Room = {
			...shared,
			...(item.invoked || item.orchestrated ? { invokedBy: item.userId } : {}),
		};
		let turn = [
			turnContext,
			item.handle,
			item.text,
			undefined,
			item.sessionId,
			false,
			{
				entryId: item.entry,
				userId: item.userId,
				...(item.focus ? { focus: item.focus } : {}),
				...(item.orchestrated ? { orchestrated: item.orchestrated.source } : {}),
				...(item.delivered ? { delivered: item.delivered } : {}),
				...(picked.retry || retried ? { retry: true as const } : {}),
				...(picked.continued ? { continued: picked.continued } : {}),
				...(rowKept ? { rowKept: true as const } : {}),
				...(sentBack ? { sentBack: true as const } : {}),
				...(item.caller ? { caller: item.caller } : {}),
			},
			item.references ?? [],
		] as const;
		// The turn marks the Chat busy as it begins, which ends the wait to start.
		chat.starting = false;
		if (ended) await run(...turn).finally(() => settleItem(item));
		else {
			startRun(...turn);
			if (chat.running) void chat.running.finally(() => settleItem(item)).catch(() => {});
			else settleItem(item);
		}
		return "started";
	}
}

/** Whether an item waits while its sender's access is asked about again (`hold`). */
function held(chat: Chat, item: Queued): boolean {
	let sender = chat.heldSenders?.get(item.userId);
	return !!sender && Date.now() < sender.next;
}

/**
 * Whether `userId` already has a message in line, held or not: one more of theirs waits behind it,
 * so their messages keep their own order whatever happens to the others'.
 */
function behindOwn(chat: Chat, userId: string): boolean {
	return chat.queue.some(item => item.userId === userId);
}

/** Whether a message waits in line that may start now: one whose sender is not held. */
function lineAhead(chat: Chat): boolean {
	return chat.queue.some(item => !held(chat, item));
}

/**
 * Holds a sender's waiting messages because whether they may still edit could not be read: none of
 * theirs starts, in their own order, and the others go on. They are asked about again after
 * `HOLD_FIRST_MS`, then twice as long each time up to `HOLD_LONGEST_MS`; after `HOLD_GIVE_UP_MS`
 * still unknown, their messages are let go, saying their access could not be checked.
 */
async function hold(context: Room, item: Queued): Promise<void> {
	let { chat, room, server } = context;
	let senders = chat.heldSenders ??= new Map();
	let now = Date.now();
	let sender = senders.get(item.userId);
	if (sender && now - sender.since >= HOLD_GIVE_UP_MS) {
		release(context, item.userId);
		let gone = chat.queue.filter(waiting => waiting.userId === item.userId);
		chat.queue = chat.queue.filter(waiting => waiting.userId !== item.userId);
		for (let waiting of gone) {
			let entry = chat.entries.find(value => value.id === waiting.entry);
			if (entry) {
				leave(entry);
				announce(server, room, entry);
			}
			waiting.delivered?.("access");
			settleItem(waiting);
		}
		reline(context);
		await postNotice(context, unread(item.handle, ACCESS_UNKNOWN), undefined, ulid()).catch(err =>
			console.error("[chat] could not say that a waiting message was not read:", err)
		);
		for (let waiting of gone) await forgetRow(context, waiting.entry);
		return;
	}
	let delay = sender ? Math.min(sender.delay * 2, HOLD_LONGEST_MS) : HOLD_FIRST_MS;
	clearTimeout(sender?.timer);
	let timer = setTimeout(() => resume(context), delay);
	timer.unref?.();
	senders.set(item.userId, { since: sender?.since ?? now, delay, next: now + delay, timer });
	for (let waiting of chat.queue) {
		if (waiting.userId !== item.userId) continue;
		let entry = chat.entries.find(value => value.id === waiting.entry);
		if (!entry?.queued || entry.queued.held) continue;
		entry.queued = { ...entry.queued, rev: entry.queued.rev + 1, held: true };
		announce(server, room, entry);
	}
}

/** Lets a held sender's messages wait as any others do again: their access was read. */
function release(context: Pick<Room, "chat" | "server" | "room">, userId: string): void {
	let { chat, room, server } = context;
	let sender = chat.heldSenders?.get(userId);
	if (!sender) return;
	clearTimeout(sender.timer);
	chat.heldSenders!.delete(userId);
	for (let waiting of chat.queue) {
		if (waiting.userId !== userId) continue;
		let entry = chat.entries.find(value => value.id === waiting.entry);
		if (!entry?.queued?.held) continue;
		let { held: _held, ...rest } = entry.queued;
		entry.queued = { ...rest, rev: rest.rev + 1 };
		announce(server, room, entry);
	}
}

/** Lets every held sender go, as the Chat closes or its line is let go. */
function releaseAll(chat: Chat): void {
	for (let sender of chat.heldSenders?.values() ?? []) clearTimeout(sender.timer);
	chat.heldSenders = undefined;
}

async function startNext(
	context: Room,
	ended?: { job: boolean; outcome: JobOutcome | undefined },
): Promise<void> {
	let { chat, room, server } = context;
	// What waits in line goes first: people's messages, then orchestrated instructions. A process
	// that is stopping starts none of it: the line is saved with the transcript, and the process
	// that takes over starts it.
	// Read at once when nothing waits, so a turn that ends with nothing after it settles in the same
	// step.
	let line = startsHeld || chat.givingCount
		? "held"
		: !lineAhead(chat)
		? (chat.lining ? "held" : "empty")
		: await startQueued(context, ended);
	if (line === "started" || line === "closed") return;
	let next = line === "held" ? undefined : pending(chat);
	if (next) {
		if (next.job) chat.handoffJob = next.job;
		try {
			await context.persist();
		} catch (err) {
			if (chat.handoffJob === next.job) chat.handoffJob = undefined;
			console.error("[chat] could not save a waiting turn:", err);
			if (next.job) finishJob(next.job, { status: "failed", reason: SAVE_FAILED });
			stopAfterPersistenceFailure(chat, server, room);
			return;
		}
		if (chat.handoffJob === next.job) chat.handoffJob = undefined;
		if (chat.closed) {
			if (next.job) finishJob(next.job, { status: "failed", reason: DOCUMENT_CLOSED });
			return;
		}
		if (next.job?.settled) {
			// Settled while its handoff save was pending: it never runs, and the next one is tried.
			return startNext(context, ended);
		}
		if (lineAhead(chat)) {
			// A person asked while it was handed the Chat: it waits behind the line.
			chat.waiting.unshift(next);
			return startNext(context, ended);
		}
		if (startsHeld) {
			// The process began stopping while it was handed the Chat: it starts nothing, as if that had
			// begun first, and the turn waits for the Chat's close to say it did not run.
			chat.waiting.unshift(next);
			return startNext(context, ended);
		}
		let turn = [
			context,
			next.handle,
			next.text,
			next,
			claimantOf(context, next),
			false,
			undefined,
			undefined,
			next.job,
		] as const;
		// The turn marks the Chat busy as it begins, which ends the wait to start.
		chat.starting = false;
		// Called with nothing running, the turn runs on its own, so what called is not held up by it.
		if (ended) await run(...turn);
		else startRun(...turn);
		return;
	}
	// Nothing to start. What the end of a turn wakes may start its own now.
	chat.starting = false;
	// Called with nothing running, there is nothing to settle.
	if (!ended) return;
	chat.busy = false;
	chat.backgroundTurn = undefined;
	chat.turn = undefined;
	chat.acting = undefined;
	chat.actingChannel = undefined;
	(ended.job ? jobState : state)(chat, server, room);
	unhold(chat);
	// A pre-start availability deferral must wait for a real owner or queue change, and so must a job
	// that found its machine away: its own end is neither.
	if (
		context.ownerAvailable && !chat.closed && ended.outcome?.status !== "deferred"
		&& ended.outcome !== WAITS_FOR_MACHINE
	) {
		void context.ownerAvailable().catch(() => {});
	}
}

/** A turn stopped while its session opened: the session was ended, never the Planner's. */
class TurnStoppedWhileOpening extends Error {
	constructor() {
		super("The turn was stopped while its session opened.");
	}
}

/** How long a stopped turn's session has to wind down before the turn ends without it. */
const STOP_GRACE_MS = 2_000;
/** How long the end of a session a stopped turn gave up on may take before the log says so. */
const END_WARN_MS = 30_000;

/** A turn's stop, and whether the turn gave up waiting on its session after it. */
type GiveUp = { signal: AbortSignal; done: boolean };

/**
 * `work`, or, once the turn has been stopped for `STOP_GRACE_MS` without `work` settling, a
 * rejection: a stopped turn ends even when its session never opens or never answers, so Chat moves
 * on and whoever waits on it is told. What its session says after that (`giveUp.done`) is dropped.
 */
function untilStopped<T>(giveUp: GiveUp, work: Promise<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let stopped = () => {
			timer = setTimeout(() => {
				giveUp.done = true;
				reject(new Error("The turn was stopped."));
			}, STOP_GRACE_MS);
		};
		if (giveUp.signal.aborted) stopped();
		else giveUp.signal.addEventListener("abort", stopped, { once: true });
		work.then(resolve, reject).finally(() => {
			clearTimeout(timer);
			giveUp.signal.removeEventListener("abort", stopped);
		});
	});
}

function startRun(
	context: Room,
	handle: string,
	text: string,
	about: Instruction | undefined,
	claimantSessionId: string | undefined,
	reserved = false,
	member?: MemberRequest,
	references?: Wire.Reference[],
	jobTurn?: JobTurn,
): void {
	if (context.chat.closed) {
		if (jobTurn) finishJob(jobTurn, { status: "failed", reason: DOCUMENT_CLOSED });
		member?.delivered?.("closed");
		about?.sent?.("unsent");
		return;
	}
	let running = run(
		context,
		handle,
		text,
		about,
		claimantSessionId,
		reserved,
		member,
		references ?? [],
		jobTurn,
	);
	context.chat.running = running;
	void running.finally(() => {
		if (context.chat.running === running) context.chat.running = undefined;
	}).catch(() => {});
}

/**
 * The next waiting turn worth running.
 *
 * A turn whose work is already done is dropped rather than run: an initiative proposal for a
 * message somebody has since answered is not worth a pass over the plan. Only something that waited
 * behind a turn can be spent, which is why the question is asked here and not when it was accepted.
 */
export function pending(chat: Chat): Waiting | undefined {
	let next = chat.waiting.shift();
	while (next?.spent?.()) {
		void report(next, { status: "skipped" });
		next = chat.waiting.shift();
	}
	return next;
}

/** The login whose Copilot entitlement runs a waiting turn. */
function claimantOf(context: Room, next: Waiting): string | undefined {
	if (next.job?.job.kind === "decision-followup" || next.reader) return undefined;
	return next.sessionId ?? context.claimantSessionId;
}

function readTokenNumber(value: unknown): number {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
		return Math.floor(value);
	}
	if (value && typeof value === "object" && "total" in value) {
		let total = (value as { total?: unknown }).total;
		if (typeof total === "number" && Number.isFinite(total) && total >= 0) {
			return Math.floor(total);
		}
	}
	return 0;
}

function readCachedTokens(value: unknown): number {
	if (!value || typeof value !== "object") return 0;
	let item = value as { cachedInputTokens?: unknown; inputTokens?: unknown };
	if (typeof item.cachedInputTokens === "number" && item.cachedInputTokens > 0) {
		return Math.floor(item.cachedInputTokens);
	}
	if (item.inputTokens && typeof item.inputTokens === "object") {
		let cacheRead = (item.inputTokens as { cacheRead?: unknown }).cacheRead;
		if (typeof cacheRead === "number" && cacheRead > 0) return Math.floor(cacheRead);
	}
	return 0;
}

function recordUsage(context: Room, rawUsage: unknown): void {
	if (!rawUsage || typeof rawUsage !== "object") return;
	let item = rawUsage as { inputTokens?: unknown; outputTokens?: unknown; totalTokens?: unknown };
	let inputTokens = readTokenNumber(item.inputTokens);
	let outputTokens = readTokenNumber(item.outputTokens);
	let totalTokens = readTokenNumber(item.totalTokens) || inputTokens + outputTokens;
	if (totalTokens <= 0) return;
	let cachedTokens = readCachedTokens(rawUsage);
	let contextWindow = context.chat.contextWindow && context.chat.contextWindow > 0
		? context.chat.contextWindow
		: 128_000;
	let usage: Wire.ContextUsage = {
		messages: totalTokens,
		inputTokens,
		outputTokens,
		...(cachedTokens > 0 ? { cachedTokens } : {}),
		totalTokens,
		contextWindow,
	};
	context.chat.usage = usage;
	broadcast(context.server, context.room, { kind: "chat:context", ts: 0, usage });
	void Promise.resolve(context.onSessionMetaChanged?.()).catch(err =>
		console.error("[chat] could not persist context usage:", err)
	);
}

function isHarnessCompactionCall(
	part: { toolCallId: string; toolName: string; providerExecuted?: boolean },
): boolean {
	return part.providerExecuted === true && part.toolName === "compaction"
		&& part.toolCallId.startsWith("harness-compaction-");
}

/** Project one AI SDK stream part into the shared Conversation. */
export function translate(context: Room, part: TextStreamPart<ToolSet>): void {
	let { chat, room, server } = context;
	if (chat.job || chat.jobToolNames) return translateJob(context, part);
	let ids = chat.messageIds ??= new Map();
	switch (part.type) {
		case "raw": {
			let raw = part.rawValue as Record<string, unknown> | null | undefined;
			if (!raw || typeof raw !== "object") return;
			if (raw.type === "compacting") {
				chat.compacting = true;
				broadcast(server, room, { kind: "chat:compaction", ts: 0, status: "compacting" });
			} else if (raw.type === "compaction-idle") {
				chat.compacting = false;
				broadcast(server, room, { kind: "chat:compaction", ts: 0, status: "idle" });
			} else if (
				raw.type === "context-window" && typeof raw.contextWindow === "number"
				&& raw.contextWindow > 0
			) {
				chat.contextWindow = Math.floor(raw.contextWindow);
			}
			return;
		}
		case "finish-step":
			recordUsage(context, part.usage);
			return;
		case "finish":
			chat.tooling = undefined;
			recordUsage(context, part.totalUsage);
			return;
		case "text-start": {
			let id = ulid();
			ids.set(part.id, id);
			chat.writing = id;
			chat.tooling = undefined;
			chat.repliedTurn = undefined;
			composed(chat);
			return;
		}
		case "text-delta": {
			let id = ids.get(part.id);
			if (!id) {
				id = ulid();
				ids.set(part.id, id);
			}
			let entry = chat.entries.find(item => item.id === id);
			if (part.text.trim() && !entry?.text.trim()) chat.initiative?.replied();
			if (!entry) {
				chat.writing = id;
				chat.tooling = undefined;
				chat.repliedTurn = undefined;
				composed(chat);
				say(chat, server, room, {
					id,
					author: { kind: "agent" },
					text: part.text,
					ts: now(),
					streaming: true,
					...answeringReaction(chat),
				} as Line);
			} else {
				let at = entry.text.length;
				entry.text += part.text;
				broadcast(server, room, { kind: "chat:delta", ts: 0, id, text: part.text, at });
			}
			responded(chat, server, room, part.text);
			return;
		}
		case "text-end": {
			let id = ids.get(part.id);
			let entry = chat.entries.find(item => item.id === id);
			if (entry) {
				delete entry.streaming;
				announce(server, room, entry);
				if (entry.text.trim()) {
					chat.repliedTurn = chat.turn?.id;
					composed(chat);
				}
			}
			if (chat.writing === id) chat.writing = undefined;
			return;
		}
		case "tool-input-start": {
			if (!permitted(context, part.toolName)) return;
			begun(chat, part.id);
			publish(context, {
				id: part.id,
				name: part.toolName,
				status: "running",
				startedAt: chat.timings.get(part.id),
			});
			return;
		}
		case "tool-call": {
			if (isHarnessCompactionCall(part)) return;
			if (!permitted(context, part.toolName)) return;
			begun(chat, part.toolCallId);
			publish(context, {
				id: part.toolCallId,
				name: part.toolName,
				status: "running",
				args: argsText(part.input),
				startedAt: chat.timings.get(part.toolCallId),
			});
			// A call the machine runs itself is not Chopin's to hold back: that it may change something
			// is saved, with its row, as soon as it is seen.
			if (!READ_TOOLS.has(part.toolName)) void chat.beforeWrite?.().catch(() => {});
			return;
		}
		case "tool-result":
		case "tool-error":
		case "tool-output-denied": {
			if (part.type === "tool-result" && isHarnessCompactionCall(part)) {
				let output = (part.output ?? {}) as {
					trigger?: unknown;
					summary?: unknown;
					tokensBefore?: unknown;
					tokensAfter?: unknown;
				};
				let priorSummarized = (chat.compactions ?? []).reduce(
					(sum, item) => sum + item.messagesSummarized,
					0,
				);
				let allMessages = [
					...(chat.forkBootstrap ?? []),
					...chat.entries,
				].filter(entry => entry.author.kind !== "system").length;
				let messagesSummarized = Math.max(1, allMessages - priorSummarized);
				let compaction: Wire.CompactionRecord = {
					id: ulid(),
					...(chat.entries.at(-1)?.id ? { afterEntryId: chat.entries.at(-1)!.id } : {}),
					summary: typeof output.summary === "string" ? output.summary : "",
					messagesSummarized,
					...(typeof output.tokensBefore === "number"
						? { tokensBefore: Math.floor(output.tokensBefore) }
						: {}),
					...(typeof output.tokensAfter === "number"
						? { tokensAfter: Math.floor(output.tokensAfter) }
						: {}),
					trigger: output.trigger === "manual" ? "manual" : "auto",
					ts: now(),
				};
				(chat.compactions ??= []).push(compaction);
				chat.compacting = false;
				broadcast(server, room, {
					kind: "chat:compaction",
					ts: 0,
					status: "compacted",
					compaction,
				});
				void Promise.resolve(context.onSessionMetaChanged?.()).catch(err =>
					console.error("[chat] could not persist compaction:", err)
				);
				return;
			}
			let preliminary = part.type === "tool-result" && part.preliminary === true;
			let success = part.type === "tool-result";
			let output = part.type === "tool-result"
				? part.output
				: part.type === "tool-error"
				? part.error
				: "Refused.";
			let staged: ToolImage[] = [];
			let refused: Wire.ImageRefusal[] = [];
			if (success && !preliminary && !chat.turnImages?.calls.has(part.toolCallId)) {
				({ images: staged, refusals: refused } = inspectImages(output));
				if (staged.length || refused.length) turnImages(chat).calls.add(part.toolCallId);
			}
			conclude(
				context,
				part.toolCallId,
				output,
				preliminary ? "running" : success ? "done" : "failed",
				success,
				part.type === "tool-output-denied",
			);
			if (staged.length || refused.length) stageImages(context, staged, refused, part.toolCallId);
			return;
		}
		case "tool-approval-request":
			chat.interruption = chopinWords("Chopin's tool approval was denied.");
			chat.turnController?.abort();
			return;
		case "error": {
			chat.tooling = undefined;
			let reported = part.error instanceof Error ? part.error : new Error(String(part.error));
			console.error("[chat] a reply's stream failed:", loggedFailure(reported));
			let failure = turnFailureOf({
				error: reported,
				suspended: false,
				request: chat.activeRequest?.entryId,
				focus: chat.focus?.channelId,
			});
			say(
				chat,
				server,
				room,
				failureEntry(
					failure.kind === "tool" ? TOOL_UNAVAILABLE : failureText(failure, reported),
					failure,
					now(),
				),
			);
			return;
		}
	}
}

/**
 * Publish a tool's outcome once.
 *
 * The harness holds a host tool's result until its model step ends, so the
 * tool's own execution reports first and the buffered part finds the row
 * already settled with the real duration. `note` opens the row's result.
 */
function conclude(
	context: Room,
	id: string,
	output: unknown,
	status: Wire.ToolStatus,
	success: boolean,
	refused = false,
	note?: string,
): void {
	let { chat } = context;
	let name = named(chat, id);
	let existing = tool(chat, id);
	if (existing && existing.status !== "running") return;
	let started = chat.timings.get(id);
	if (status !== "running") chat.timings.delete(id);
	let failure = status === "failed" && !refused && name !== "read_reference"
		? toolError(output)
		: undefined;
	let detail = name === "read_reference"
		? success
			? `Reference content was returned privately to ${PLANNER_NAME}.`
			: "The reference could not be read."
		: failure
		? textOutput(failure.message)
		: outputText(toolRowOutput(output));
	if (note) detail = detail ? `${note}\n${detail}` : note;
	publish(context, {
		id,
		name,
		status,
		...(refused ? { refused: true as const } : {}),
		...(failure
			? {
				error: {
					code: failure.code,
					...(failure.kind === undefined ? {} : { kind: failure.kind }),
				},
			}
			: {}),
		...(started && status !== "running" ? { took: Date.now() - started } : {}),
		...(detail ? { result: detail } : {}),
	});
}

/**
 * A failed tool's structured error, sent as the envelope or as its JSON text.
 * Only a plain object holding a plain `error` object is an envelope, read from
 * its own enumerable properties: an Error or other class instance at either
 * level shows as the raw result, which never shows its hidden properties.
 * Its code and kind are plain identifiers shown as written, so one that the
 * redactor would change is not recognised and shows as the raw result.
 */
function toolError(output: unknown): ToolError["error"] | undefined {
	if (typeof output === "string") {
		try {
			output = JSON.parse(output);
		} catch {
			return undefined;
		}
	}
	if (!plain(output) || !plain(output.error)) return undefined;
	let error = toolErrorSchema.safeParse({ ...output, error: { ...output.error } }).data?.error;
	if (!error) return undefined;
	let shown = [error.code, error.kind ?? ""];
	return shown.every(text => textOutput(text) === text) ? error : undefined;
}

/** Whether a value is an object literal or a null-prototype object. */
function plain(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	let prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** Whether the session offers this tool; one it does not offer ends the turn. */
function permitted(context: Room, name: string): boolean {
	let { chat } = context;
	if (!chat.reader && (chat.agent?.activeTools ?? PLANNER_TOOL_NAMES).includes(name)) return true;
	console.error(`[chat] boundary failure: inactive tool ${name}`);
	chat.interruption = chopinWords(`Chopin's tool boundary failure: ${name}`);
	chat.turnController?.abort();
	return false;
}

function begun(chat: Chat, id: string): void {
	if (!chat.timings.has(id)) chat.timings.set(id, Date.now());
}

function publish(context: Room, activity: Wire.Activity): void {
	let { room, server } = context;
	let filed = attach(context, activity);
	broadcast(server, room, {
		kind: "chat:tool",
		ts: 0,
		entry: filed.entry,
		activity: filed.report,
	});
}

/**
 * A host tool's own execution ended; settle its open row now rather than at step end.
 *
 * `stopped` says its turn was stopped first. A write then says what came of it, applied before the
 * stop or not applied because of it; anything else is left for the turn's end to say the stop cut
 * it short. A write that a stop kept from being made never reads as done.
 */
export function finished(
	context: Room,
	id: string,
	output: unknown,
	success: boolean,
	stopped = false,
): void {
	let { chat } = context;
	let activity = tool(chat, id);
	if (activity?.status !== "running") return;
	// A read a hand-over cut short is run again by the process that takes the turn back.
	if (chat.handingOver && READ_TOOLS.has(activity.name)) return;
	let writes = WRITE_TOOLS.has(activity.name);
	if (stopped && !writes) return;
	if (!success || !writes) {
		return conclude(context, id, output, success ? "done" : "failed", success);
	}
	let cause = chat.stopCause ?? (stopped ? "the turn was stopped" : "the turn ended");
	let answer = answerOf(output);
	if (!cancelled(answer, stopped)) {
		// One refused on its own terms (a stale revision, say) applied nothing either way.
		let note = stopped && answer?.ok !== false ? `Applied before ${cause}.` : undefined;
		return conclude(context, id, output, "done", true, false, note);
	}
	let started = chat.timings.get(id);
	chat.timings.delete(id);
	publish(context, {
		id,
		name: activity.name,
		status: "failed",
		...(started ? { took: Date.now() - started } : {}),
		result: `Not applied: ${cause}.`,
	});
}

/** A tool's answer as the object it is, or as the JSON text of one. */
function answerOf(output: unknown): Record<string, unknown> | undefined {
	if (typeof output === "string") {
		try {
			output = JSON.parse(output);
		} catch {
			return undefined;
		}
	}
	return plain(output) ? output : undefined;
}

/**
 * Whether a tool's answer says a stop kept it from doing anything: refused as cancelled, which only
 * its turn's end does, or, once its turn was `stopped`, cancelled in every part (a question the stop
 * withdrew).
 */
function cancelled(answer: Record<string, unknown> | undefined, stopped: boolean): boolean {
	if (!answer) return false;
	if (answer.reason === "cancelled") return true;
	if (!stopped) return false;
	if (answer.status === "cancelled") return true;
	let outcomes = answer.outcomes;
	return Array.isArray(outcomes) && outcomes.length > 0
		&& outcomes.every(outcome => plain(outcome) && outcome.status === "cancelled");
}

/** A tool still running reported partial output; show it now. */
export function progressed(context: Room, id: string, output: unknown): void {
	if (tool(context.chat, id)?.status !== "running") return;
	conclude(context, id, output, "running", true);
}

function holder(chat: Chat, id: string): Wire.Entry | undefined {
	let entry = chat.entries.find(item => item.id === chat.toolEntries?.get(id));
	return entry?.tools?.some(activity => activity.id === id) ? entry : undefined;
}

function tool(chat: Chat, id: string): Wire.Activity | undefined {
	return holder(chat, id)?.tools?.find(item => item.id === id);
}

/** What a running tool call was called, from where it was filed. */
function named(chat: Chat, id: string): string {
	return tool(chat, id)?.name ?? "tool";
}

/**
 * File a tool call under the message that made it, and say which that was and the report to send:
 * the whole call as it now stands, with its place among the entry's calls, which never changes,
 * and the count of its reports.
 *
 * A tool call that arrives before the agent has said anything — which is most
 * of them, since reading precedes writing — has no message to attach to yet.
 * It gets an entry of its own so the work is visible while it happens rather
 * than appearing retrospectively once the agent finishes talking.
 */
function attach(
	context: Room,
	activity: Wire.Activity,
): { entry: string; report: Wire.Activity } {
	let { chat, room, server } = context;
	// Completion can arrive after idle; find its original activity by call id.
	let entry = holder(chat, activity.id)
		?? chat.entries.find(item => item.id === chat.tooling)
		?? chat.entries.find(item => item.id === chat.writing);
	if (entry && !entry.tools?.some(tool => tool.id === activity.id)) chat.tooling = entry.id;

	if (!entry) {
		let line = {
			id: ulid(),
			author: { kind: "agent" },
			text: "",
			ts: now(),
			tools: [],
			...answeringReaction(chat),
		} as Line;
		entry = line;
		chat.tooling = entry.id;
		say(chat, server, room, line);
	}

	entry.tools ??= [];
	let existing = entry.tools.findIndex(item => item.id === activity.id);
	let before = entry.tools[existing];
	let report: Wire.Activity = {
		...before,
		...activity,
		order: before ? before.order ?? existing : entry.tools.length,
		rev: (before?.rev ?? 0) + 1,
	};
	if (before) entry.tools[existing] = report;
	else entry.tools.push(report);
	(chat.toolEntries ??= new Map()).set(activity.id, entry.id);
	return { entry: entry.id, report: { ...report } };
}

/** Whoever the turn is for owns what it stores; a turn nobody asked for is the Planner owner's. */
async function imageOwner(
	context: Room,
	member = currentMemberRequest(context.chat)?.userId,
): Promise<string> {
	let uploadedBy = member;
	if (!uploadedBy) {
		let binding = await context.activeOwner?.();
		if (!binding) throw new Error("this Planner has no owner to store the image for");
		try {
			uploadedBy = (await context.auth.sessions.resolve(binding.ownerSessionId))?.user.id;
		} finally {
			binding.release();
		}
	}
	if (!uploadedBy) throw new Error("this Planner has no owner to store the image for");
	return uploadedBy;
}

function turnImages(chat: Chat): TurnImages {
	return chat.turnImages ??= { work: Promise.resolve(), calls: new Set() };
}

export async function endTurnImages(chat: Chat): Promise<void> {
	let images = chat.turnImages;
	if (!images) return;
	let work: Promise<void>;
	do {
		work = images.work;
		await work;
	} while (images.work !== work);
	if (chat.turnImages === images) chat.turnImages = undefined;
}

function later(images: TurnImages, work: () => void | Promise<void>): void {
	images.work = images.work.then(work).catch(err => {
		console.error("[chat] could not show an image in Chat:", err);
	});
}

function showImages(
	context: Room,
	turn: TurnImages,
	images: Wire.Image[],
	held?: string,
	refusals: Wire.ImageRefusal[] = [],
): void {
	let { chat, room, server } = context;
	if (chat.closed || !(images.length || refusals.length) || chat.turnImages !== turn) return;
	let entry = chat.entries.find(item => item.id === turn.entry)
		?? chat.entries.find(item => item.id === held)
		?? chat.entries.find(item => item.id === chat.tooling)
		?? chat.entries.find(item => item.id === chat.writing);
	if (!entry) {
		entry = { id: ulid(), author: { kind: "agent" }, text: "", ts: now() };
		appendEntries(chat, entry);
	}
	turn.entry = entry.id;
	let before = entry.images?.length ?? 0;
	if (images.length) entry.images = [...entry.images ?? [], ...images];
	if (refusals.length) {
		entry.refusedImages = [
			...entry.refusedImages ?? [],
			...refusals.map(refusal => ({ ...refusal, before: before + refusal.before })),
		];
	}
	announce(server, room, entry);
}

function stageImages(
	context: Room,
	images: ToolImage[],
	refusals: Wire.ImageRefusal[],
	call: string,
): void {
	let { auth, room } = context;
	let member = currentMemberRequest(context.chat)?.userId;
	let turn = turnImages(context.chat);
	let held = holder(context.chat, call)?.id;
	later(turn, async () => {
		let shown: Wire.Image[] = [];
		let notes: Wire.ImageRefusal[] = [];
		let waiting = [...refusals];
		let uploadedBy: string | undefined;
		for (let [index, original] of images.entries()) {
			while (waiting[0] && waiting[0].before <= index) {
				notes.push({ ...waiting.shift()!, before: shown.length });
			}
			let image = await fitImage(original, context.config.imageMaxBytes);
			if ("reason" in image) {
				notes.push({ before: shown.length, reason: image.reason });
				continue;
			}
			try {
				uploadedBy ??= await imageOwner(context, member);
				let sha256 = createHash("sha256").update(image.bytes).digest("hex");
				await auth.storage.images.put({
					channelId: room,
					sha256,
					mimeType: image.mimeType,
					bytes: image.bytes,
					uploadedBy,
					now: auth.clock(),
				});
				shown.push({
					src: imagePath(sha256, image.mimeType),
					...(image.alt === undefined ? {} : { alt: image.alt }),
					...(image.caption === undefined ? {} : { caption: image.caption }),
					width: image.width,
					height: image.height,
					generated: true,
				});
			} catch (err) {
				console.error("[chat] could not store an image to show in Chat:", err);
				notes.push({ before: shown.length, reason: STORE_REFUSAL });
			}
		}
		for (let refusal of waiting) notes.push({ ...refusal, before: shown.length });
		showImages(context, turn, shown, held, notes);
	});
}

export async function resetAgent(
	chat: Chat,
	sessionId?: string,
	revision?: number,
	reason?: ClassifiedReason,
): Promise<void> {
	let binding = chat.owner ?? chat.openingOwner;
	let matches = !!binding
		&& (!sessionId || binding.sessionId === sessionId)
		&& (revision === undefined || binding.revision === revision);
	let rebindable = revision !== undefined
		&& !chat.job
		&& !chat.reader
		&& (!!chat.agent?.rebind || (!chat.busy && !!chat.retained?.session.rebind));
	if (matches && !rebindable) {
		chat.lifecycle++;
		chat.activeRequest = undefined;
		chat.savedRequest = undefined;
		chat.focus = undefined;
		if (reason && chat.turnController) chat.interruption = reason;
		if (chat.job) {
			chat.job = undefined;
			chat.jobOutput = undefined;
		}
		chat.turnController?.abort();
		chat.referenceCache.clear();
		chat.bootstrapEntries = undefined;
		chat.openingOwner = undefined;
	}
	if (chat.childChats) {
		for (let child of chat.childChats.values()) {
			await resetAgent(child, sessionId, revision, reason);
		}
	}
}

/** Let go of the session. The conversation is resumable by id. */
export async function close(chat: Chat): Promise<void> {
	let childChats = chat.childChats ? [...chat.childChats.values()] : [];
	chat.childChats?.clear();
	await Promise.all(childChats.map(child => close(child)));
	// What was admitted before this finishes first: a message that was being saved is saved and
	// answered, not refused as closed. Whatever arrives once the Chat is closed is refused.
	for (let admitted: Promise<void> | undefined; admitted !== chat.sending;) {
		admitted = chat.sending;
		await admitted;
	}
	shut(chat);
	chat.initiative?.close();
	chat.reactions?.close();
	chat.typists?.close();
	composed(chat);
	chat.job = undefined;
	chat.jobOutput = undefined;
	chat.lifecycle++;
	chat.activeRequest = undefined;
	chat.savedRequest = undefined;
	chat.focus = undefined;
	for (let waiting of chat.waiting) {
		if (waiting.job) finishJob(waiting.job, { status: "failed", reason: DOCUMENT_CLOSED });
		// Whoever is waiting on a dropped turn, such as a child's comment, hears it will not run.
		else if (waiting.ended) void report(waiting, { status: "skipped" });
	}
	if (chat.handoffJob) {
		finishJob(chat.handoffJob, { status: "failed", reason: DOCUMENT_CLOSED });
		chat.handoffJob = undefined;
	}
	chat.waiting = [];
	// A turn held open for its client stays with its hold: the Chat that opens next holds it again.
	chat.adopting?.done.resolve();
	chat.turnController?.abort();
	chat.referenceCache.clear();
	chat.bootstrapEntries = undefined;
	chat.openingOwner = undefined;
	clearTimeout(chat.lingering);
	chat.lingering = undefined;
	releaseAll(chat);
	await Promise.all([chat.sending, chat.running]);
	// A message given to the turn that ended before it could be handed over goes into line, its row
	// saved, before the document's last save. One already handed to a machine that does not answer
	// is not waited for: it may have been read, so it is never put back in line.
	let waited: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		chat.giving,
		new Promise<void>(resolve => {
			waited = setTimeout(resolve, CLOSE_GIVING_MS);
		}),
	]);
	clearTimeout(waited);
	// One still being saved in line when the close stops waiting may yet be saved there, and read.
	for (let waiter of chat.deliveries ?? []) waiter.tell("unknown");
	await chat.retained?.release();
}
