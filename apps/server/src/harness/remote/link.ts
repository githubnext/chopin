/**
 * The server end of one agent connection: a client attached to a document whose
 * model runs Planner turns. Each Planner session Chopin opens becomes a
 * `start`, each turn a `turn`; the client streams parts back and calls
 * Chopin's host tools, which still run here against the room.
 */

import { HarnessCapabilityUnsupportedError } from "@ai-sdk/harness";
import {
	AGENT_FEATURES,
	AGENT_VERSION,
	encodeMessage,
	LINK_CLOSE,
	parseClientMessage,
	usableCatalog,
} from "@chopin/agent-link";
import { AI_RENEW_BEFORE_MS, AiLaunchRefused, copilotUnanswered } from "../../ai/launches";
import {
	aiAccountUncheckedFor,
	launchStep,
	noAiAccountFor,
	NoPayerError,
	plannerOutdatedFor,
} from "../../ai/payer";
import { READ_TOOLS } from "../../agent/job-scope";
import { chopinWords } from "@chopin/protocol/agent-failure";
import { ChopinTurnError, SteerUnsent } from "../turn-errors";
import { EDIT_SETTLE_MS } from "../../agent/document-ops";

import type {
	HarnessV1PromptControl,
	HarnessV1PromptTurnOptions,
	HarnessV1ResumeSessionState,
	HarnessV1Session,
	HarnessV1StreamPart,
} from "@ai-sdk/harness";
import type {
	AiGrants,
	CapabilityCatalog,
	ClientMessage,
	ClientMessageOf,
	ProtocolErrorCode,
	RefusalCode,
	ServerMessage,
	ServerMessageOf,
	TurnAttachment,
} from "@chopin/agent-link";
import type {
	JsonValue,
	PlannerDecidedCall,
	PlannerHeldSession,
	PlannerHeldTurn,
	PlannerOwedRead,
} from "../../storage/model";
import { withdrawnValue } from "../atomic/human-input";
import { DETACH_WAITER } from "../../questions/service-ask";
import type { AskedInput, HumanInput, HumanInputStatus, InputMethod } from "../atomic/human-input";
import type { PlannerTurn } from "../turn-level";
import type { HandedOn, HandedTurn } from "./handed-turns";
import type { RemotePlanner } from "./registry";
import type { Payer } from "../../ai/payer";
import type { UnsavedThing } from "@chopin/protocol/reasons";
import type { ClassifiedReason } from "@chopin/protocol/agent-failure";

const OPERATION_TIMEOUT_MS = 10_000;
/** How soon a renewal of a session's AI launch that failed is tried again. */
const AI_RETRY_MS = 60_000;
/**
 * How long a session's launch stays live after a renewal replaced it: the client reads the new grants only once they
 * arrive, so a request it sent on the old launch meanwhile, or is still streaming, is not refused as ended.
 */
export const REPLACED_LAUNCH_GRACE_MS = 2 * 60_000;
const REVALIDATE_EVERY_MS = 5 * 60_000;
/**
 * How long a client keeps a turn armed as it started (`turn-reattach`) running after its link closes
 * with no hand-over, for the next process to take back: a process that is killed is replaced, and
 * the client reconnects to it, well inside this.
 */
export const TURN_REATTACH_MS = 120_000;
/** What a write a process that was killed began, and never recorded the end of, is answered as. */
const WRITE_UNKNOWN =
	"Chopin stopped while this call ran, so whether it applied isn't known, and it was not run again. "
	+ "Check before you make the change again.";
/** The frames that act for the caller, which a `gate` checks before they take effect. */
const GATED = new Set<ClientMessage["type"]>(["host-tool-call", "input-request", "ai-catalog"]);
/** The most frames, and bytes of them, that wait behind one such check before the link ends. */
const GATED_MAX_FRAMES = 256;
const GATED_MAX_BYTES = 8 * 1024 * 1024;
/** How long one such check may take before the link ends as unavailable. */
const GATE_TIMEOUT_MS = 10_000;
/**
 * How long frames may wait behind a takeover being decided, or a `resume` waiting on Chat, before
 * the link ends as unavailable; the client connects again.
 */
const PENDING_TIMEOUT_MS = 30_000;
const MAX_OPEN_INPUTS = 16;
/** How many settled `input-request` ids a link remembers to refuse their reuse. */
const REMEMBERED_INPUTS = 1_024;
/** What an answer that keeps no session waiting calls once it is sent. */
const NO_DELIVERY = () => {};

function once(work: () => void): () => void {
	let done = false;
	return () => {
		if (done) return;
		done = true;
		work();
	};
}

export type LinkSocket = {
	send(text: string): void;
	close(code: number, reason: string): void;
};

declare const plannerTurnBrand: unique symbol;
/**
 * The id of a turn of a document's Planner itself, never of a background job's: only such a turn
 * begins, and is said saved or not, as the Planner's (`plannerTurnOf`).
 */
export type PlannerTurnId = string & { readonly [plannerTurnBrand]: true };

/**
 * A turn about to start: one of the Planner's own, by its id, or a background job's, in its session;
 * with the person who caused it (`payer`), whose accounts it runs on, and the AI launch the session
 * holds for it (`launch`), where it names them. A job's says whether the client it is sent to, as
 * its link negotiated, says when the files a turn left are saved (`reportsSaved`, from
 * `portable-idle`): without it, nothing will ever say so of this turn.
 */
export type TurnStart =
	| { kind: "planner"; session: string; turn: PlannerTurnId; payer?: string; launch?: string }
	| {
		kind: "job";
		session: string;
		turn: string;
		payer?: string;
		launch?: string;
		reportsSaved: boolean;
	};

export type TurnReservation = {
	transmit: (send: (committed: () => void) => boolean) => Promise<boolean>;
	unsent: () => Promise<void>;
};

export type TurnAdmission = string | TurnReservation | undefined;

/**
 * What the server recorded of what a document's Planner ran where it runs now (its pool runner's):
 * the Planner turn begun last and whether its client said it is saved, and the background jobs
 * whose files aren't known saved, by session, each with its turn begun last.
 */
export type PlannerSaving = {
	snapshotChain?: string;
	lastTurn?: { turn: PlannerTurnId; flushed?: boolean };
	jobs?: Record<string, string>;
};

/** Turn `id` as the Planner's own, for a session that isn't a background job's; none for one that is. */
function plannerTurnOf(isolated: boolean | undefined, id: string): PlannerTurnId | undefined {
	return isolated ? undefined : id as PlannerTurnId;
}

export type AttachOutcome =
	| {
		ok: true;
		document: ServerMessageOf<"attached">["document"];
		/**
		 * Lets go of what attaching took, such as the document's Planner ownership. `suspended`
		 * says the link keeps its sessions for the account's next link to resume.
		 */
		detach?: (suspended?: boolean) => void;
		/** Takes the sessions an earlier link of this document's Planner kept, if any. */
		claim?: () => AgentLink | undefined;
		/**
		 * Told once the link has said what it takes back of what `claim` holds, and that is answered
		 * (`settling`): the document's Planner is ready from then.
		 */
		settled?: () => void;
		/** A suspended link has nothing left to keep: its ownership runs the ordinary grace period. */
		lapse?: () => void;
		/**
		 * Writes the document's hold row from what the link keeps now (its armed turns included), or
		 * removes the row when it keeps nothing: what a process that takes over after this one is
		 * killed rebuilds. Says whether the row is as the link keeps it now.
		 */
		keep?: () => Promise<boolean>;
		/**
		 * Present when an earlier link of the same account still counts as attached: this link is
		 * attached only once its first message, a `resume` naming a session that earlier link
		 * holds, shows that its client is returning to it and its connection is gone.
		 */
		takeover?: (names: ClientMessageOf<"resume">["sessions"] | undefined) => Promise<AttachOutcome>;
		/**
		 * What the server recorded of what the document's Planner ran where it runs now: this link
		 * takes it as what it ran, so what the client says of it here, after a restart or a
		 * reconnect, is heard.
		 */
		saving?: PlannerSaving;
	}
	| { ok: false; code: RefusalCode; message: string };

/**
 * The AI launches of a link's sessions, each for the person who caused the turn it runs, and the
 * link's catalog launch, for the person the link acts for. Given only to a link whose client offered
 * `ai-credentials`. Their grants name each provider's `account` only for a client that offered
 * `account-ids` too.
 */
export type LinkAi = {
	/**
	 * Prepares a launch of `userId`'s AI accounts for a session of the document, owned by the
	 * session: what the runner is handed, and the id that ends it. Throws `AiLaunchRefused` when it
	 * would be given nothing (no AI account Chopin can use, or the launch ended first), and another
	 * error when it could not be prepared now. A launch handed out with no provider (an earlier
	 * Chopin's) is never started on.
	 */
	launch(
		channelId: string,
		sessionId: string,
		userId: string,
	): Promise<{ launchId?: string; grants: AiGrants }>;
	/**
	 * Prepares the link's catalog launch (`ai-catalog`), owned by the link `linkId`: the proxy lets
	 * it list each provider's models and read the model catalog, and refuses it everything else.
	 * Throws as `launch` does.
	 */
	catalog?(channelId: string, linkId: string): Promise<{ launchId?: string; grants: AiGrants }>;
	end(launchId: string): void;
	/**
	 * Calls `changed` whenever the AI credentials of the person the link acts for change; returns how
	 * to stop.
	 */
	watch(changed: () => void): () => void;
	/** Calls `changed` whenever `userId`'s AI credentials change; returns how to stop. */
	watchFor(userId: string, changed: () => void): () => void;
	/**
	 * The opaque id `userId`'s grants name them by (`AiGrants.payer`): the same for them in every
	 * grant, and no credential.
	 */
	person?(userId: string): string;
	/**
	 * Calls `refused` with the id of a catalog launch of the person's each time a request on it is
	 * refused as `account-changed`: their accounts changed, heard of here or not. Returns how to stop.
	 */
	stale?(refused: (launchId: string) => void): () => void;
	/** Hears that a session holds a launch now, or no longer does (see `Port.aiHeld`). */
	held?(launchId: string, holding: boolean): void;
};

/**
 * A turn refused because its launch would be given no provider, or none that runs its model: the
 * person who caused it has no AI account Chopin can use, or none that offers the model. Its turn
 * says so in these words, with `code`.
 */
export class NoAiAccountError extends ChopinTurnError {
	override name = "NoAiAccountError";
	readonly code = "no-ai-account" as const;
}

/**
 * A turn refused because the machine's Planner client runs every session on the link's own
 * person's AI accounts, and someone else caused it (`#ownOnly`).
 */
export class PlannerOutdatedError extends ChopinTurnError {
	override name = "PlannerOutdatedError";
	readonly code = "planner-outdated" as const;
}

/** Why a launch for `payer` was refused, in the words its turn says; any other error as it is. */
function refusedFor(payer: Payer, error: unknown): unknown {
	if (error instanceof AiLaunchRefused && error.code === "no-ai-account") {
		return new NoAiAccountError(
			error.unchecked ? aiAccountUncheckedFor(payer.handle) : noAiAccountFor(payer.handle),
		);
	}
	return error;
}

export type LinkOptions = {
	/** How long to wait before starting again a session held on another machine; tests shorten it. */
	sessionHeldRetryMs?: number;
	/** How long a `portable-idle` client has to answer a start (`RESTORE_TIMEOUT_MS`); tests shorten it. */
	restoreTimeoutMs?: number;
	/**
	 * Lets a client that takes no AI launches serve every person's turns on its machine's own model
	 * setup, as it did before turns ran on each person's accounts: what a test of a server that hands
	 * out no launches asks for, and nothing else. Without it such a client serves only its own
	 * person's turns (`#ownSetup`), whether or not Chopin hands the link launches.
	 */
	sharedSetup?: true;
	/** Resolves the document the client asked for and takes its Planner, or refuses. */
	attach(message: ClientMessageOf<"attach">): Promise<AttachOutcome>;
	/** Rechecks the caller's access; false closes the link. */
	revalidate?(): Promise<boolean>;
	/**
	 * Rechecks, before a frame that acts for the caller takes effect (a host tool call, a request for
	 * a person's input, a catalog launch), that the caller may still act: for a link attached with a
	 * Chopin-issued token, the grant it rests on. False closes the link with `access-revoked`, and
	 * the frame takes no effect. Frames after it wait their turn, so the order the client sent them in
	 * is the order they take effect in.
	 */
	gate?(): Promise<boolean>;
	/** How long one `gate` check may take before the link ends as unavailable (`GATE_TIMEOUT_MS`). */
	gateTimeoutMs?: number;
	/** How long a takeover or a resume may keep frames waiting (`PENDING_TIMEOUT_MS`). */
	pendingTimeoutMs?: number;
	/**
	 * Why the document's Planner takes no new turn on this link now, though it stays attached (its
	 * pool runner closes); nothing when it may. Asked before every turn starts, with what it is: one of
	 * the Planner's own, with the id it will have, or a background job's; and answered once what it is
	 * decided from is known. Where it may, its runner counts it as running from then.
	 */
	turnHeld?(start: TurnStart): Promise<TurnAdmission>;
	/**
	 * Its client said whether the Planner turn `turn`, the one it ran last, is saved (`flushed`), and,
	 * where it isn't, what it named as not saved (`omitted`).
	 */
	flushed?(turn: PlannerTurnId, flushed: boolean, omitted?: UnsavedThing[]): void;
	/**
	 * Its client said whether the files a background job's turn `turn`, the one its session `session`
	 * ran last, left are saved (`flushed`).
	 */
	jobFlushed?(session: string, turn: string, flushed: boolean): void;
	snapshotFlushed?(report: ClientMessageOf<"flushed">, job: boolean, late?: true): Promise<boolean>;
	/** Records the attached link and returns how to forget it. */
	register?(channelId: string, link: AgentLink): () => void;
	timeoutMs?: number;
	/** How often an attached link's access is rechecked while it stays open. */
	revalidateEveryMs?: number;
	/** The features `attached` names; absent when the client asked for none. */
	features?: string[];
	/**
	 * The client reported what it offers, which may be nothing now, or what it reported stopped
	 * counting because the person's AI accounts changed; read it from `catalog`.
	 */
	catalogChanged?(): void;
	/** Launches the sessions' AI, once the client offered `ai-credentials`. */
	ai?: LinkAi;
	/**
	 * How soon the link's catalog launch is prepared again once it couldn't be, or while Copilot is
	 * withheld from it because Copilot couldn't be asked: `AI_RETRY_MS` unless a test says.
	 */
	aiRetryMs?: number;
	/**
	 * Who the link acts for: only that account's client, through the same machine, takes back a turn
	 * the process before handed over.
	 */
	identity?: { userId: string; machineId?: string };
};

const REFUSAL_CLOSE: Record<RefusalCode, number> = {
	"unsupported-version": LINK_CLOSE.unsupportedVersion,
	"repository-forbidden": LINK_CLOSE.forbidden,
	"access-revoked": LINK_CLOSE.forbidden,
	"document-unavailable": LINK_CLOSE.unavailable,
	"document-archived": LINK_CLOSE.unavailable,
	"planner-attached": LINK_CLOSE.attached,
	"sign-in-required": LINK_CLOSE.unauthorized,
	unavailable: LINK_CLOSE.failed,
};

export class ToolBoundaryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ToolBoundaryError";
	}
}

/**
 * An unplanned disconnect ended a running turn. Carrying this on the error itself
 * lets Chat classify the turn as dropped even when no question kept the session
 * suspended or the client already reconnected before the catch handler ran.
 */
export class PlannerDisconnectedError extends Error {
	readonly disconnected = true as const;
	constructor(message = "The machine disconnected during the turn.") {
		super(message);
		this.name = "PlannerDisconnectedError";
	}
}

/**
 * An armed turn (`turn-reattach`) stopped because the row that keeps it couldn't record one of its
 * writes in time. A write it was about to run never ran; one that ran, or that a process before it
 * began and never recorded the end of (`uncertain`), may have changed the document, which nobody
 * should retry without checking. Its words say which, and, for a reply a person's message asked for
 * (`reasonFor`), that its sender can retry it.
 */
export class ReplyUnsavedError extends ChopinTurnError {
	override name = "ReplyUnsavedError";
	constructor(readonly uncertain: boolean) {
		super(
			uncertain
				? "Chopin couldn't save how far this reply got, so it stopped the reply. A change it asked for may have been made."
				: "Chopin couldn't save how far this reply got, so it stopped the reply before its next change ran.",
		);
	}

	/** Its words for a reply a person's message asked for (`retry`), which its sender may retry. */
	reasonFor(retry: boolean): ClassifiedReason {
		let next = this.uncertain
			? retry
				? "Check the document, then whoever sent the message can retry it."
				: "Check the document."
			: retry
			? "Whoever sent the message can retry it."
			: "";
		return chopinWords(next ? `${this.message} ${next}` : this.message);
	}
}

/**
 * The link closed for good under a running turn, as when its machine's connector restarts, or
 * was gone as a turn would start there: its session isn't kept for the client, so what it had open
 * went with it. Chat ends the turn as
 * dropped, as for `PlannerDisconnectedError`, and its words stay Chopin's own, so a job it cut keeps
 * them as its reason.
 */
export class PlannerLinkClosedError extends ChopinTurnError {
	readonly disconnected = true as const;
	constructor(message = "The machine disconnected during the turn.") {
		super(message);
	}
}

export function isPlannerDisconnectedError(error: unknown): error is PlannerDisconnectedError {
	return error instanceof PlannerDisconnectedError
		|| (error instanceof Error && (error as { disconnected?: unknown }).disconnected === true);
}

function unsupported(capability: string): HarnessCapabilityUnsupportedError {
	return new HarnessCapabilityUnsupportedError({
		harnessId: "remote",
		message: `The remote Planner does not support ${capability}.`,
	});
}

/** The client did not answer in time, which does not say whether it heard. */
class Unanswered extends Error {}

/**
 * The client didn't start a session whose Atomic session is still open on another machine, as after
 * that machine stopped abruptly, rather than run it from memory: nothing is wrong with this one,
 * and the start is tried again once the other's open-session marker has had time to clear.
 */
class SessionHeldError extends Error {}

/** How long the server waits before starting a session the client said was still held elsewhere. */
export const SESSION_HELD_RETRY_MS = 30_000;

/**
 * How long a client that offers `portable-idle` has to answer `start` or `fork`: it restores the
 * Planner's saved files into its worktree first, which can take longer than any other answer.
 */
export const RESTORE_TIMEOUT_MS = 30_000;

/**
 * A `portable-idle` client didn't answer a start in time, restoring the Planner's saved files: no
 * fault of the machine's, and the next turn starts it again.
 */
export class PlannerRestoringError extends ChopinTurnError {
	override name = "PlannerRestoringError";
	readonly code = "planner-restoring" as const;
}

/** What a turn says when the machine couldn't restore the Planner's saved files in time. */
export const PLANNER_RESTORING =
	"The machine couldn't restore this Planner's saved files in time. Chopin tries again with the next message.";

/**
 * How many times a session held elsewhere is started again: 90 seconds in all, long enough for
 * Atomic's open-session marker, which lapses 60 seconds after its process stops, to clear.
 */
const SESSION_HELD_RETRIES = 3;

function within<T>(operation: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		operation,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Unanswered(message)), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

/** What `written` settles to, or false where it fails or takes longer than `ms`. */
function bounded(written: Promise<boolean>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		written.catch(() => false),
		new Promise<boolean>(resolve => {
			timer = setTimeout(() => resolve(false), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

/**
 * What a turn's prompt comes to for an attached client. With `attachments` its images and text
 * files go in the turn's own field, as bytes; without it a client is sent what it has always been
 * sent, the prompt as text: each text file written into it under its name, and an image, which the
 * client cannot be given, said in words so the model can tell the person it could not see it.
 */
export function promptParts(
	prompt: HarnessV1PromptTurnOptions["prompt"],
	takesAttachments: boolean,
): { prompt: string; attachments: TurnAttachment[] } {
	if (typeof prompt === "string") return { prompt, attachments: [] };
	if (typeof prompt.content === "string") return { prompt: prompt.content, attachments: [] };
	let texts: string[] = [];
	let attachments: TurnAttachment[] = [];
	for (let part of prompt.content) {
		if (part.type === "text") {
			texts.push(part.text);
			continue;
		}
		let image = part.type === "image";
		let data = part.type === "image" ? part.image : part.type === "file" ? part.data : undefined;
		if (!(data instanceof Uint8Array)) throw unsupported(`${part.type} prompt parts`);
		let name = part.type === "file"
			? part.filename ?? "file"
			: String((part.providerOptions?.chopin as { name?: unknown } | undefined)?.name ?? "image");
		if (takesAttachments) {
			attachments.push({
				id: crypto.randomUUID(),
				name,
				kind: image ? "image" : "file",
				mediaType: part.mediaType ?? "application/octet-stream",
				size: data.byteLength,
				data: Buffer.from(data).toString("base64"),
			});
		} else if (image) {
			texts.push(
				`(An image, ${name}, was sent with this message, but this client can't be given images.)`,
			);
		} else {
			texts.push(`<file name=${JSON.stringify(name)}>\n${new TextDecoder().decode(data)}\n</file>`);
		}
	}
	return { prompt: texts.join("\n\n"), attachments };
}

function hostError(message: string): { error: string } {
	return { error: message };
}

/**
 * The writes a turn began whose outcome isn't known, for the process it goes to next: those it was
 * given as such and has not been asked again, and those it began itself whose end isn't recorded.
 */
function unknownWrites(turn: Turn): { pending?: string[] } {
	let pending = new Set(turn.replay?.pending);
	if (turn.journal && !turn.journal.dropped) {
		for (let id of turn.journal.pending) pending.add(id);
	}
	return pending.size ? { pending: [...pending] } : {};
}

/**
 * What a turn handed over without `armed` keeps of the writes a process before made that its client
 * has not asked for again, for the process it goes to next to answer from `decided` once it does: of
 * a turn run again from its first frame, each its client has not sent again here; of any other, those
 * it was given as such and has not been asked for since. Each is among `hostIds` too, so a process of
 * an earlier release, which doesn't read `unasked`, refuses the call as one made already rather than
 * run it again.
 */
function unaskedWrites(turn: Turn): { hostIds: string[]; unasked?: string[] } {
	let replay = turn.replay;
	let unasked = !replay
		? []
		: replay.rebuild
		? [...replay.decided.keys()].filter(id => !turn.hostIds.has(id))
		: [...replay.unasked];
	return {
		hostIds: [...new Set([...turn.hostIds, ...unasked])],
		...(unasked.length ? { unasked } : {}),
	};
}

type LinkPart = ClientMessageOf<"part">["part"];
type LinkUsage = Extract<LinkPart, { type: "finish-step" }>["usage"];

function finishReason(reason: Extract<LinkPart, { type: "finish-step" }>["finishReason"]) {
	return { unified: reason.unified, raw: reason.raw };
}

function usage(value: LinkUsage) {
	let { inputTokens, outputTokens } = value;
	return {
		inputTokens: {
			total: inputTokens.total,
			noCache: inputTokens.noCache,
			cacheRead: inputTokens.cacheRead,
			cacheWrite: inputTokens.cacheWrite,
		},
		outputTokens: {
			total: outputTokens.total,
			text: outputTokens.text,
			reasoning: outputTokens.reasoning,
		},
	};
}

type Port = {
	send(message: ServerMessage): boolean;
	/** Gives the client's running `turn` a person's message; rejects when it could not take it. */
	steer(session: string, turn: string, prompt: string): Promise<void>;
	/** Withdraws the questions asked while `turn` ran. */
	withdraw(session: string, turn: string): void;
	/** Explicitly withdraws every open question belonging to `session` (as on user Stop). */
	withdrawSession(session: string): void;
	forget(session: string, withdraw?: boolean): void;
	/** Whether the client's work in `session` goes on past a restart: it is kept, not destroyed. */
	kept(session: string): boolean;
	/** Throws, closing the link, when the caller can no longer read the document. */
	revalidate(): Promise<void>;
	/** Why a turn doesn't start on the link now (`LinkOptions.turnHeld`); nothing when it may. */
	turnHeld(start: TurnStart): Promise<TurnAdmission>;
	timeoutMs: number;
	/** How long the client has to answer `start` or `fork`: longer for one that restores files. */
	startTimeoutMs: number;
	/** The features the client asked for that this server supports; absent when it asked for none. */
	features?: readonly string[];
	/** The sessions' AI launches, when the client offered `ai-credentials`. */
	ai?: LinkAi;
	/**
	 * Ends a session's AI launch: present wherever launches are handed out, whatever the client
	 * offers, so a launch a session kept across a restart ends with it.
	 */
	endAi?: (launchId: string) => void;
	/**
	 * Hears that a session holds an AI launch now (`holding`), or no longer does: what says a
	 * session's launch is still owned, so one no session holds is ended (see `AiCredentials.retire`).
	 */
	aiHeld?: (launchId: string, holding: boolean) => void;
	/** The model the client runs a turn on that names none: the default it last reported. */
	defaultModel?: () => string | undefined;
	/** The person the link acts for: on a client without `turn-launches`, the only one with turns. */
	account?: string;
	/** See `LinkOptions.sharedSetup`. */
	sharedSetup?: true;
	/**
	 * Writes the document's hold row from what the link keeps now, its armed turns included, or
	 * removes it when nothing is kept, while this process holds the writer lease. Says whether the
	 * row is as the link keeps it now. Absent where nothing is kept for the next process.
	 */
	keep?: () => Promise<boolean>;
};

type Turn = {
	id: string;
	/** Whether the client sent a frame of it: it has the turn, where the socket taking it said less. */
	acknowledged?: true;
	emit: (part: HarnessV1StreamPart) => void;
	hostNames: Set<string>;
	own: Set<string>;
	ownCalls: Set<string>;
	/** Every host call id the turn has used, refused ones too, so none runs twice. */
	hostIds: Set<string>;
	/** Host calls running, by the id the harness knows them by: their tool and the client's id. */
	hostCalls: Map<string, { name: string; id: string }>;
	/** Host tools whose input the client streamed and has not called yet: the input's id and tool. */
	inputs: Map<string, string>;
	stopped: boolean;
	withdrawn: boolean;
	ended: boolean;
	settle: PromiseWithResolvers<void>;
	/** Aborted when the turn ends, so the server's host tools still running for it stop too. */
	hostTools?: AbortController;
	grace?: ReturnType<typeof setTimeout>;
	listeners: (() => void)[];
	/** With `turn-handover`: the `seq` of the last frame applied. */
	cursor: number;
	/** How many frames have been applied, so a read can tell whether any came after its result. */
	applied: number;
	/**
	 * Being handed to the next process, or handed: its frames are neither applied nor answered, and
	 * nothing of it reaches its client from here, but for a refusal decided before. An armed turn's is
	 * told once its row holds it (`#refuseHostCall`), which can be after the hand-over began, and with
	 * the output `decided` carries to the next process: its client keeps the first answer it gets.
	 */
	suspended?: true;
	/** Its hand-over failed and it is being cut: its client's `turn-end` still ends it. */
	cutting?: true;
	/** Every write host call it made and what came of it, those an earlier process decided included. */
	decided: PlannerDecidedCall[];
	/** Its read host calls, by the id the harness knows them by, with how many frames came before each was answered. */
	reads: Map<string, PlannerOwedRead & { answered?: number }>;
	/** Taken back from the process before, until a turn of this process's harness takes it: what arrived meanwhile. */
	waiting?: TurnMessage[];
	/** Taken back from the process before: the reads to run again once the harness takes it. */
	rerun?: PlannerOwedRead[];
	/**
	 * Armed as it started (`turn-reattach`): kept in the link's hold row while it runs, so a process
	 * that takes over after this one is killed can take it back.
	 */
	journal?: Journal;
	/**
	 * Taken back from a process before: how a write call it made is answered when it comes again,
	 * never by running it again.
	 */
	replay?: Replay;
	/**
	 * Frames that arrived while a write's start was being kept, applied in order once it is: the write
	 * runs only once the row says it began.
	 */
	holding?: TurnMessage[];
};

/** What is kept of an armed turn while it runs, beside the writes it made (`Turn.decided`). */
type Journal = {
	/** Chat's part of the turn as it started (`chat/handover.ts`), which marks it for a rebuild. */
	chat: JsonValue;
	/** Writes begun whose outcome is not kept yet, by the client's id. */
	pending: Set<string>;
	/** Its row could not be written: it is no longer kept, and not taken back after a crash. */
	dropped?: true;
};

type Replay = {
	/**
	 * Taken back from a row kept as it ran (`PlannerHeldTurn.armed`): its client sends every frame
	 * again, and each write call it made comes again, answered from `decided`.
	 */
	rebuild: boolean;
	decided: Map<string, PlannerDecidedCall>;
	/** Writes begun whose outcome was not kept: each is answered as not known, never run again. */
	pending: Set<string>;
	/**
	 * Writes in `decided` whose calls its client has not sent again since a process before made them
	 * (`PlannerHeldTurn.unasked`): each is answered from `decided` as its call comes again, never run
	 * again, and not sent before.
	 */
	unasked: Set<string>;
	/** Chat's part of a turn run again from its first frame, which keeps it again (`#rearm`). */
	chat?: JsonValue;
};

type TurnMessage = ClientMessageOf<"tools" | "part" | "host-tool-call" | "turn-end">;

/** An answer the client has not acknowledged, and the claim that keeps its session until it has. */
type Owed = {
	result: ServerMessageOf<"input-result">;
	session: string;
	delivered: () => void;
	/** Runs once if the answer is dropped without its client ever being given it. */
	unsent?: () => void;
};

/** A request waiting on the document's members, and the decisions it asked once they exist. */
type OpenInput = {
	session: string;
	/** The turn that ran when it was asked: Chopin stopping that turn withdraws it. */
	turn?: string;
	controller: AbortController;
	method: InputMethod;
	decisions: string[];
	/** Kept across a restart: its decisions are asked again once the document's room is open. */
	restored?: true;
	/** The host this was last asked again through; a result of an earlier one is not sent. */
	joined?: RejoinHost;
	/**
	 * Set when the waiter was detached rather than explicitly withdrawn: `"silent"` skips
	 * sending an `input-result` (link closing or request omitted from `resume`), while
	 * `"notify"` settles the client's waiting ask on a still-attached link when a session ends.
	 */
	detached?: "silent" | "notify";
};

/**
 * What a rebuilt link needs from the document's room, once it is open, to wait again for the
 * answers to the questions its client left open.
 */
export type RejoinHost = {
	/** Waits for the decisions a request asked, and returns what its client is to be given. */
	join(
		asked: AskedInput,
		signal: AbortSignal,
	): Promise<{ status: HumanInputStatus; value: unknown; answeredDecisions?: string[] }>;
	/**
	 * Decisions answered whose answer its client can never be given: it did not come back for
	 * it. They are handed to the Planner as a turn, as a decision nobody waits on is.
	 */
	unsent(decisions: string[]): void;
	/** Whether the document this host asks in is still open; absent, it is. */
	live?(): boolean;
	/**
	 * Asks the document's members, as Decisions, a question a rebuilt session's client asks after
	 * the restart. No turn of this process opened that session, so nothing else can.
	 */
	humanInput?(report: (status: HumanInputStatus) => void): HumanInput;
};

/**
 * What a session a restart rebuilt needs to reach its document: the host of the document's room
 * while it is open, and a way to open it for as long as a question waits.
 */
export type RebuiltDocument = {
	host?: RejoinHost;
	/** Opens the document and keeps it open until the returned function is called. */
	open?: () => Promise<() => void>;
};

const METHODS = ["questionnaire", "confirm", "select", "input", "editor"] as const;

/**
 * Decisions for a session a restart rebuilt. Each question opens the document, or keeps the open
 * one, for as long as it waits, and is asked through the host of its room, so a question the
 * client asks after the restart becomes a Decision as one asked before it did.
 */
function rebuiltInput(
	document: RebuiltDocument,
	report: (status: HumanInputStatus) => void,
): HumanInput {
	let live = () => {
		let host = document.host;
		return host?.humanInput && host.live?.() !== false ? host : undefined;
	};
	let through = async (ask: (input: HumanInput) => Promise<unknown>): Promise<unknown> => {
		let release = document.open ? await document.open() : undefined;
		try {
			let host = live();
			if (!host) throw new Error("Decisions are not available to this session.");
			return await ask(host.humanInput!(report));
		} finally {
			release?.();
		}
	};
	return Object.fromEntries(
		METHODS.map(method => [
			method,
			(...args: unknown[]) =>
				through(input => (input[method] as (...args: unknown[]) => Promise<unknown>)(...args)),
		]),
	) as HumanInput;
}

/** One Planner session whose turns run in the attached client. */
class RemoteSession {
	readonly id: string;
	planner: RemotePlanner;
	#port: Port;
	#started = Promise.withResolvers<void>();
	/** Whether the client has acknowledged `start`: only a started session can be resumed. */
	#acknowledged = false;
	#current: Turn | undefined;
	/** A turn is starting: let by its check (`turnHeld`), and not yet sent nor failed. */
	#starting = false;
	/** The id of the turn starting, while one is. */
	#startingTurn: string | undefined;
	#closed = false;
	/** The session's AI launch: the one the client holds, ended when the session is. */
	#launchId: string | undefined;
	/**
	 * Whose AI accounts the session's launch is for: the person who caused the turn it last ran, or
	 * the one it was started for. A turn another person caused gets a launch of their own first.
	 */
	#person: string | undefined;
	/** When the AI launch is next prepared again, ahead of its deadline or after a failure. */
	#renewal: ReturnType<typeof setTimeout> | undefined;
	/** Stops hearing of `#watching`'s credential changes. */
	#unwatch: (() => void) | undefined;
	/** Whose credential changes prepare the session's launch again: `#person`, once it has one. */
	#watching: string | undefined;
	/** The renewal under way, so renewals run one at a time. */
	#renewing: Promise<void> = Promise.resolve();
	/**
	 * The person's AI accounts changed before the client acknowledged `start` or `fork`: the
	 * acknowledgement prepares the session's launch again, once, from what they have then.
	 */
	#aiDirty = false;
	/**
	 * A restart's hold named the session's launch: it changes no more here, and a launch prepared
	 * for it meanwhile is ended unsent, so the hold names the very launch its client holds.
	 */
	#aiFrozen = false;
	/** Launches a renewal replaced, still held until their grace ends, with the timer that ends them. */
	#replaced = new Map<string, ReturnType<typeof setTimeout>>();
	/**
	 * The turn this process handed to the next one, and what the next needs to take it back: its
	 * frames are dropped here unanswered, whatever arrives.
	 */
	#handedOver: { turn: Turn; held: PlannerHeldTurn } | undefined;
	/** A turn the process before handed over, rebuilt with the session, until it is taken back or ends. */
	#pending: HandedTurn | undefined;
	/** The armed turn kept in the link's hold row now: from just before it is sent until it ends. */
	#armed: Turn | undefined;
	/** The armed turn its client ended, kept in the row until Chat saved its end (`endSaved`). */
	#ending: Turn | undefined;

	constructor(id: string, planner: RemotePlanner, port: Port) {
		this.id = id;
		this.planner = planner;
		this.#port = port;
		this.#wire(planner);
		void this.#started.promise.catch(() => {});
	}

	#wire(planner: RemotePlanner): void {
		planner.withdrawInputs = () => this.#port.withdrawSession(this.id);
		planner.handOver = (withinMs, before) => this.handOver(withinMs, before);
		planner.handedChat = chat => {
			if (this.#handedOver) this.#handedOver.held.chat = chat;
		};
		planner.abandonHandOver = () => this.#abandonHandOver();
		planner.endSaved = () => this.#endSaved();
	}

	/** Whether a turn is under way: the Planner is replying. */
	get replying(): boolean {
		return this.#current !== undefined;
	}

	/** Whether a turn is starting: asked whether it may (`turnHeld`), and not yet sent nor failed. */
	get starting(): boolean {
		return this.#starting;
	}

	/** The id of the turn starting, while one is (`starting`). */
	get startingTurn(): string | undefined {
		return this.#starting ? this.#startingTurn : undefined;
	}

	/** The AI launch the session holds now: none a renewal replaced. */
	get launchId(): string | undefined {
		return this.#launchId;
	}

	/** The id of the turn under way, if one is. */
	get turn(): string | undefined {
		let turn = this.#current;
		return turn && !turn.ended ? turn.id : undefined;
	}

	get withdrawing(): boolean {
		let turn = this.#current;
		return turn !== undefined && turn.withdrawn && !turn.ended;
	}

	async start(): Promise<HarnessV1Session> {
		let mode = this.planner.isolated ? "isolated" as const : "planner" as const;
		let forkFrom = this.#port.features?.includes(AGENT_FEATURES.sessionForks)
			? this.planner.forkFrom
			: undefined;
		let choice = this.#port.features?.includes(AGENT_FEATURES.sessionChoice)
				&& this.#port.features.includes(AGENT_FEATURES.capabilityCatalog)
			? this.planner.choice
			: undefined;
		let ai = await this.#launch();
		let chosen = {
			...(choice?.model ? { model: choice.model } : {}),
			...(choice?.thinkingLevel ? { thinkingLevel: choice.thinkingLevel } : {}),
			...(ai ? { ai } : {}),
		};
		let message = forkFrom
			? { type: "fork" as const, session: this.id, mode, from: forkFrom, ...chosen }
			: { type: "start" as const, session: this.id, mode, ...chosen };
		if (!this.#port.send(message)) {
			this.#releaseAi();
			throw new PlannerLinkClosedError("The agent connection is closed.");
		}
		try {
			await within(
				this.#started.promise,
				this.#port.startTimeoutMs,
				"The machine did not start the session.",
			);
		} catch (error) {
			// One that restores the Planner's saved files first says so, in Chopin's words.
			if (
				error instanceof Unanswered
				&& this.#port.features?.includes(AGENT_FEATURES.portableIdle)
			) throw new PlannerRestoringError(PLANNER_RESTORING);
			throw error;
		}
		if (forkFrom) this.planner.forkedNatively = true;
		return this.#session();
	}

	acknowledge(message: ClientMessageOf<"started" | "start-failed">): void {
		if (message.type === "started") {
			this.#acknowledged = true;
			this.#started.resolve();
			// What changed while the session was starting reaches it now, once, as it is now.
			if (this.#aiDirty) {
				this.#aiDirty = false;
				this.renewAi();
			}
		} else {
			// Held elsewhere is a word only a `portable-idle` client says.
			let held = message.code === "session-held"
				&& !!this.#port.features?.includes(AGENT_FEATURES.portableIdle);
			this.#started.reject(
				held
					? new SessionHeldError(message.message)
					: new Error(`The machine refused the session: ${message.message}`),
			);
		}
	}

	/** Whether the client could take the session back: it started, and is not an isolated job. */
	get resumable(): boolean {
		return this.#acknowledged && !this.#closed && !this.planner.isolated;
	}

	/**
	 * The turn the next process is to take back: one this process handed over, or one the process
	 * before handed over that nobody has taken back or ended yet. Its hold keeps it.
	 */
	get heldTurn(): PlannerHeldTurn | undefined {
		let armed = this.#armed ?? this.#ending;
		return this.handedTurn ?? (armed ? this.#record(armed) : undefined);
	}

	/**
	 * The turn handed over by a hand-over: one this process handed over, or one the process before
	 * handed over that nobody has taken back or ended yet. Its client's link keeps it across a drop.
	 */
	get handedTurn(): PlannerHeldTurn | undefined {
		if (this.#handedOver) return this.#handedOver.held;
		return this.#pending?.state === "waiting" ? this.#pending.held : undefined;
	}

	/**
	 * What the hold row keeps of an armed turn while it runs: everything the process that takes over
	 * after a crash needs to take it back from its first frame. None once it is no longer kept.
	 */
	#record(turn: Turn): PlannerHeldTurn | undefined {
		let journal = turn.journal;
		if (!journal || journal.dropped || (turn.ended && this.#ending !== turn)) return undefined;
		return {
			id: turn.id,
			after: 0,
			withinMs: TURN_REATTACH_MS,
			decided: [...turn.decided],
			rerun: [],
			hostIds: [],
			own: [],
			ownCalls: [],
			chat: this.planner.armedChat?.(turn.id) ?? journal.chat,
			armed: true,
			...(journal.pending.size ? { pending: [...journal.pending] } : {}),
		};
	}

	/** The armed turn's journal while it is kept, so what it writes is kept first. */
	#journal(turn: Turn): Journal | undefined {
		let journal = turn.journal;
		return journal && !journal.dropped && this.#armed === turn && !turn.suspended
			? journal
			: undefined;
	}

	/**
	 * Writes the hold row as the armed turn stands now, and says whether it was written in time. One
	 * that wasn't leaves the row as it was, which says no more than happened: a write it records as
	 * begun is answered as not known after a crash, and one it doesn't record never ran.
	 */
	async #keep(): Promise<boolean> {
		let keep = this.#port.keep;
		return keep ? await bounded(keep(), this.#port.timeoutMs) : false;
	}

	/**
	 * The turn is armed (`turn-reattach`) where its client offered the feature, its session is no
	 * background job's, Chat may hand it on (`armedChat`), and the link's hold row holds it before
	 * it is sent: the client keeps an armed turn only for a process that can take it back.
	 */
	async #arm(turn: Turn): Promise<boolean> {
		// The session's next turn starts only once Chat is done with the last one.
		this.#ending = undefined;
		let features = this.#port.features;
		if (
			this.planner.isolated || !this.#port.keep
			|| !features?.includes(AGENT_FEATURES.turnHandover)
			|| !features.includes(AGENT_FEATURES.turnReattach)
		) return false;
		let chat = this.planner.armedChat?.(turn.id);
		if (chat === undefined) return false;
		turn.journal = { chat, pending: new Set() };
		this.#armed = turn;
		if (this.#port.kept(this.id) && await this.#keep()) return true;
		// Sent unarmed, so its client won't keep it for a process that could take it back.
		this.#disarm(turn);
		return false;
	}

	/**
	 * Chat saved the end of the armed turn its client ended: the row is rewritten without it, and
	 * once it is, no process takes the turn back, so its client is told it may let the turn go.
	 */
	#endSaved(): void {
		let turn = this.#ending;
		this.#ending = undefined;
		if (!turn || this.#handedOver || this.planner.stopping) return;
		void this.#keep().then(kept => {
			if (!kept) return;
			this.#port.send({
				type: "turn-applied",
				session: this.id,
				turn: turn.id,
				after: turn.cursor,
			});
		});
	}

	/** The turn is kept no more: its row is rewritten without it. */
	#disarm(turn: Turn): void {
		if (this.#armed !== turn) return;
		this.#armed = undefined;
		if (turn.journal && !turn.journal.dropped) {
			turn.journal.dropped = true;
			void this.#port.keep?.().catch(() => false);
		}
	}

	/**
	 * A turn taken back from a row kept as it ran is kept again as it goes on here, on a link whose
	 * client still keeps it armed, so a process that takes over after this one is killed can take it
	 * back too. Its writes run only once the row holds them, as they do on any armed turn.
	 */
	#rearm(turn: Turn): void {
		let replay = turn.replay;
		let features = this.#port.features;
		if (
			!replay?.rebuild || replay.chat === undefined || this.planner.isolated || !this.#port.keep
			|| !features?.includes(AGENT_FEATURES.turnHandover)
			|| !features.includes(AGENT_FEATURES.turnReattach)
		) return;
		turn.journal = { chat: replay.chat, pending: new Set(replay.pending) };
		this.#armed = turn;
		void this.#keep();
	}

	/** The turn the process before handed over with the session, while it waits to be taken back. */
	get pendingTurn(): HandedTurn | undefined {
		return this.#pending?.state === "waiting" ? this.#pending : undefined;
	}

	/** A turn the process before handed over came back with the session, to be taken back or ended. */
	await(turn: HandedTurn): void {
		this.#pending = turn;
	}

	/**
	 * The process is restarting: hands the running turn to the next process instead of ending it
	 * (`turn-handover`). From here its frames are neither applied nor answered. Nothing of what its host
	 * tools are doing is stopped, because a write stopped half way can report an outcome that is not
	 * what it did: the hand-over waits, a bound at most, for every call that may write to finish, and
	 * its real outcome goes with the turn; a read's result reaches nobody from here, so the process that
	 * takes the turn back runs it again. Then its client is told to keep the turn running, `before`
	 * runs, and the turn ends here without an abort. Undefined, with the turn left to be cut, when it
	 * cannot be handed over: its client did not offer the feature, it is no person's own turn, a write
	 * did not finish in time, or the link closed.
	 */
	async handOver(withinMs: number, before: () => void): Promise<PlannerHeldTurn | undefined> {
		let turn = this.#current;
		if (
			!turn || turn.ended || turn.stopped || turn.suspended || turn.waiting || this.planner.isolated
			|| !this.#port.features?.includes(AGENT_FEATURES.turnHandover)
		) return undefined;
		turn.suspended = true;
		let deciding = () => [...turn.hostCalls.values()].some(call => !READ_TOOLS.has(call.name));
		let until = Date.now() + EDIT_SETTLE_MS + 1_000;
		while (!turn.ended && deciding() && Date.now() < until) {
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		if (
			turn.ended || deciding()
			|| !this.#port.send({
				type: "turn-handover",
				session: this.id,
				turn: turn.id,
				after: turn.cursor,
				withinMs,
			})
		) {
			turn.cutting = true;
			return undefined;
		}
		// A read is run again unless a frame came after its result: one sent with nothing after it may
		// not have reached the client, and one cut short was never sent.
		let rerun = [...turn.reads.values()]
			.filter(read => read.answered === undefined || read.answered === turn.applied)
			.map(({ answered: _, ...read }) => read);
		let held: PlannerHeldTurn = {
			id: turn.id,
			after: turn.cursor,
			withinMs,
			decided: [...turn.decided],
			rerun,
			own: [...turn.own],
			ownCalls: [...turn.ownCalls],
			...(turn.inputs.size ? { inputs: [...turn.inputs] } : {}),
			...unknownWrites(turn),
			...unaskedWrites(turn),
		};
		this.#handedOver = { turn, held };
		before();
		this.#finish(turn);
		return held;
	}

	/**
	 * The turn handed over cannot be kept for the next process (its hold could not be written): its
	 * client is told to abort it on the link that is still open, and nothing of it is kept.
	 */
	#abandonHandOver(): void {
		let handed = this.#handedOver;
		if (!handed) return;
		this.#handedOver = undefined;
		this.#port.send({ type: "abort", session: this.id, turn: handed.turn.id });
	}

	/**
	 * The process is restarting before its harness took the turn the client took back (`adopt`): it
	 * goes to the next process as it came to this one, from the same cursor, with the writes it
	 * carried, the reads it still owes, and `chat`, Chat's part of it. Nothing its client sent since was
	 * applied, so the client sends it again to the process that takes the turn back. Undefined when the
	 * harness took it meanwhile, or it ended.
	 */
	handOnAdopted(withinMs: number, chat: JsonValue): HandedOn | undefined {
		let turn = this.#current;
		if (!turn?.waiting || turn.ended || turn.suspended) return undefined;
		if (
			!this.#port.send({
				type: "turn-handover",
				session: this.id,
				turn: turn.id,
				after: turn.cursor,
				withinMs,
			})
		) return undefined;
		turn.suspended = true;
		turn.waiting = undefined;
		let held: PlannerHeldTurn = {
			id: turn.id,
			after: turn.cursor,
			withinMs,
			decided: [...turn.decided],
			rerun: [...turn.rerun ?? []],
			own: [...turn.own],
			ownCalls: [...turn.ownCalls],
			...(turn.inputs.size ? { inputs: [...turn.inputs] } : {}),
			chat,
			...unknownWrites(turn),
			// Taken back to be run again from its first frame, it goes on so, answering each write from
			// `decided` as its call comes again, as an earlier release does too.
			...(turn.replay?.rebuild
				? { armed: true as const, hostIds: [...turn.hostIds] }
				: unaskedWrites(turn)),
		};
		this.#handedOver = { turn, held };
		this.#finish(turn);
		return { held, abandon: () => this.#abandonHandOver() };
	}

	/**
	 * The client resumed naming the turn the process before handed over: it is this session's turn
	 * again, from the cursor that process left it at. What arrives for it waits for this process's
	 * harness to take it (`#take`), which runs its owed reads again.
	 */
	adopt(handed: HandedTurn): void {
		let { held } = handed;
		this.#pending = undefined;
		let turn: Turn = {
			id: held.id,
			emit: () => {},
			hostNames: new Set(),
			own: new Set(held.own),
			ownCalls: new Set(held.ownCalls),
			hostIds: new Set(held.hostIds),
			hostCalls: new Map(),
			inputs: new Map(held.inputs ?? []),
			stopped: false,
			withdrawn: false,
			ended: false,
			settle: Promise.withResolvers<void>(),
			listeners: [],
			cursor: held.after,
			applied: 0,
			decided: [...held.decided],
			reads: new Map(),
			waiting: [],
			rerun: [...held.rerun],
			...(held.armed || held.pending?.length || held.unasked?.length
				? {
					replay: {
						rebuild: held.armed === true,
						decided: new Map(held.decided.map(call => [call.toolCallId, call])),
						pending: new Set(held.pending),
						unasked: new Set(held.unasked),
						...(held.armed && held.chat !== undefined ? { chat: held.chat } : {}),
					},
				}
				: {}),
		};
		void turn.settle.promise.catch(() => {});
		this.#current = turn;
	}

	/**
	 * Chat could not go on with the turn the client resumed (its run failed before this process's
	 * harness took it): the client is told to abort it, and it ends here, so nothing it sends waits
	 * for a harness that will not come, and the session's next turn is a turn of its own.
	 */
	abandonAdopted(): void {
		let turn = this.#current;
		if (!turn?.waiting || turn.ended) return;
		turn.waiting = undefined;
		this.#fail(turn, new Error("Chopin could not go on with the turn it took back."));
	}

	/** What the writes of the turn it took back came to, sent again after `resumed`. */
	resendDecided(): void {
		let turn = this.#current;
		// One run again from its first frame is answered each write as its call comes again, as is a
		// write its client hasn't asked for again since a process before made it.
		if (!turn || turn.replay?.rebuild) return;
		for (let call of turn.decided) {
			if (turn.replay?.unasked.has(call.toolCallId)) continue;
			this.#port.send({
				type: "host-tool-result",
				session: this.id,
				turn: turn.id,
				toolCallId: call.toolCallId,
				output: call.output as never,
				...(call.isError ? { isError: true } : {}),
			});
		}
	}

	/** Whether a harness turn of this process may take the session's turn from the process before. */
	get adopting(): boolean {
		return this.#current?.waiting !== undefined;
	}

	/**
	 * A Planner of this process takes the session back for the turn it adopted: its own tools and
	 * hooks replace those of the session the restart rebuilt.
	 */
	rebindPlanner(planner: RemotePlanner): HarnessV1Session {
		let previous = this.planner;
		this.planner = planner;
		planner.suspended = previous.suspended;
		this.#wire(planner);
		return this.#session();
	}

	/**
	 * The link dropped unexpectedly and the session waits for its client to come back. The turn
	 * under way fails, as it always did, and its host tools stop; the session and its open
	 * questions are left exactly as they were.
	 */
	suspend(): void {
		// A server going down is not the client dropping: the session is not suspended.
		if (!this.planner.stopping) this.planner.suspended = true;
		let turn = this.#current;
		if (turn) {
			this.#finish(
				turn,
				turn.stopped ? undefined : new PlannerDisconnectedError(),
			);
		}
	}

	/** The server is going down: nothing is reported about this session from here on. */
	shutdown(): void {
		this.planner.stopping = true;
	}

	/**
	 * Prepares the session's AI launch for `start` or `fork`, for the person who caused the turn that
	 * opens it, and keeps it current: prepared again before its deadline and whenever that person's
	 * credentials change, a change while it starts included. Undefined when the client did not offer
	 * `ai-credentials`. A session nobody caused starts nothing (`NoPayerError`), and neither does one
	 * whose launch would be given no provider: the start is refused, as a message from someone with no
	 * AI account is (`NoAiAccountError`), and no `start` or `fork` is sent.
	 */
	async #launch(): Promise<AiGrants | undefined> {
		let ai = this.#port.ai;
		if (!ai) {
			this.#ownSetup(this.planner.payer?.());
			return undefined;
		}
		let payer = this.planner.payer?.();
		if (!payer) throw new NoPayerError();
		this.#ownOnly(payer);
		this.#watch(ai, payer.userId);
		let launched: { launchId?: string; grants: AiGrants };
		try {
			launched = await ai.launch(this.planner.channelId, this.id, payer.userId);
		} catch (error) {
			this.#releaseAi();
			throw refusedFor(payer, error);
		}
		if (this.#closed) {
			if (launched.launchId) ai.end(launched.launchId);
			throw new Error("The agent connection is closed.");
		}
		if (!launched.grants.providers.length) {
			if (launched.launchId) ai.end(launched.launchId);
			this.#releaseAi();
			throw new NoAiAccountError(noAiAccountFor(payer.handle));
		}
		this.#person = payer.userId;
		this.#adopt(ai, launched);
		this.#told(payer);
		return this.#naming(payer.userId, launched.grants);
	}

	/**
	 * `grants` as the client is handed them for `person`: naming them (`AiGrants.payer`) where the
	 * client tells one person's grants from another's (`turn-launches`), so work an earlier person's
	 * turn began sends nothing more once the session is another's.
	 */
	#naming(person: string, grants: AiGrants): AiGrants {
		let ai = this.#port.ai;
		if (!ai?.person || !this.#port.features?.includes(AGENT_FEATURES.turnLaunches)) return grants;
		return { ...grants, payer: ai.person(person) };
	}

	/**
	 * Makes the session's launch the one of `payer`, who caused the turn about to start, before the
	 * turn is sent (see `launchStep`): the launch it holds where it is already theirs; otherwise one
	 * prepared for them now, handed to the client in `ai`, with every launch the session held before,
	 * another person's, ended at once rather than after a renewal's grace. A turn nobody caused runs no
	 * model (`NoPayerError`); a payer with no AI account Chopin can use is refused in their name
	 * (`NoAiAccountError`), and the session then holds no launch. It runs in line with renewals.
	 * `turn` is the turn's id, named in the log.
	 */
	async #payFor(payer: Payer | undefined, turn: string): Promise<void> {
		let ai = this.#port.ai;
		if (!ai) {
			this.#ownSetup(payer);
			return;
		}
		let work = this.#renewing.then(async () => {
			let step = launchStep(
				{ person: this.#person, launch: this.#launchId, replaced: [...this.#replaced.keys()] },
				payer?.userId,
			);
			if (step.kind === "refuse") throw new NoPayerError();
			if (step.kind === "keep") return;
			let person = payer!;
			if (this.#closed) throw new Error("The remote Planner session is closed.");
			this.#ownOnly(person);
			// Until the payer's launch is the session's, the session goes on hearing of the person
			// whose launch it holds: a launch that fails to come changes nothing it keeps.
			let launched: { launchId?: string; grants: AiGrants };
			try {
				launched = await ai.launch(this.planner.channelId, this.id, person.userId);
			} catch (error) {
				if (error instanceof AiLaunchRefused) this.#letGo(ai, step.end, error.withheld);
				throw refusedFor(person, error);
			}
			if (!launched.grants.providers.length) {
				if (launched.launchId) ai.end(launched.launchId);
				this.#letGo(ai, step.end, launched.grants.withheld);
				throw new NoAiAccountError(noAiAccountFor(person.handle));
			}
			if (
				this.#closed || this.#aiFrozen
				|| !this.#port.send({
					type: "ai",
					session: this.id,
					ai: this.#naming(person.userId, launched.grants),
				})
			) {
				if (launched.launchId) ai.end(launched.launchId);
				throw new Error("The agent connection could not carry this turn's AI grants.");
			}
			this.#person = person.userId;
			this.#adopt(ai, launched, step.end);
			this.#told(person, turn);
		});
		this.#renewing = work.catch(() => {});
		await work;
	}

	/**
	 * Refuses `payer`'s turn on a client that runs every session on the link's own person's launch
	 * (no `turn-launches`): it switches one account's AI accounts in place of another's, so a turn of
	 * anyone else's would run on the link's person's, or leave their accounts on the machine.
	 */
	#ownOnly(payer: Payer): void {
		if (this.#port.ai && this.#port.features?.includes(AGENT_FEATURES.turnLaunches)) return;
		if (payer.userId === this.#port.account) return;
		throw new PlannerOutdatedError(plannerOutdatedFor(payer.handle));
	}

	/**
	 * A client that takes no AI launches (no `ai-credentials`) runs every turn on its machine's own
	 * model setup, its person's keys or sign-in, which is its person's alone: a turn anyone else
	 * caused is refused in their name (`#ownOnly`), and one nobody caused runs no model. Only a link
	 * built to share its setup (`LinkOptions.sharedSetup`, a test's) serves every turn on it.
	 */
	#ownSetup(payer: Payer | undefined): void {
		if (this.#port.sharedSetup) return;
		if (!payer) throw new NoPayerError();
		this.#ownOnly(payer);
	}

	/**
	 * The session's launch is nobody's now: every launch in `end` ends at once, and the client hears
	 * it has no grant, so nothing it holds reaches anyone's account until a turn's payer gets one.
	 */
	#letGo(ai: LinkAi, end: readonly string[], withheld: AiGrants["withheld"]): void {
		this.#unwatch?.();
		this.#unwatch = undefined;
		this.#watching = undefined;
		this.#person = undefined;
		if (!this.#launchId && !end.length) return;
		this.#port.send({ type: "ai", session: this.id, ai: { providers: [], withheld } });
		this.#adopt(ai, { grants: { providers: [], withheld } }, end);
	}

	/**
	 * Says in the log whose AI accounts the session's models run on now, what the session is, and the
	 * turn about to run on them (none as the session starts); never a credential or what it says.
	 */
	#told(payer: Payer, turn?: string): void {
		console.info(
			`[agent] Planner session ${this.id} of document ${this.planner.channelId} runs its models `
				+ `on the AI accounts of @${payer.handle} (${payer.userId}), launch ${this.#launchId} `
				+ `kind=${this.planner.kind ?? "unknown"} turn=${turn ?? "none"}`,
		);
	}

	/** Hears `person`'s credential changes, and no one else's, from now on. */
	#watch(ai: LinkAi, person: string): void {
		if (this.#watching === person && this.#unwatch) return;
		this.#unwatch?.();
		this.#watching = person;
		this.#unwatch = ai.watchFor(person, () => this.renewAi());
	}

	/**
	 * The session holds `launched` now. The launch it replaces stays live for a renewal's grace, as a
	 * renewal for the same person does; `end` names those of another person, which end at once.
	 */
	#adopt(
		ai: LinkAi,
		launched: { launchId?: string; grants: AiGrants },
		end?: readonly string[],
	): void {
		let previous = this.#launchId;
		if (previous && previous !== launched.launchId && !end) this.#retireLater(ai, previous);
		this.#holding(launched.launchId);
		for (let id of end ?? []) {
			if (id === launched.launchId) continue;
			if (this.#replaced.has(id)) this.#retire(id, ai.end.bind(ai));
			else ai.end(id);
		}
		if (this.#person !== undefined) this.#watch(ai, this.#person);
		let { expiresAt } = launched.grants;
		if (expiresAt !== undefined) this.#renewAt(expiresAt - AI_RENEW_BEFORE_MS - Date.now());
		else clearTimeout(this.#renewal);
	}

	/** The session holds `launchId` now, in place of any it held, as `aiHeld` hears. */
	#holding(launchId: string | undefined): void {
		let previous = this.#launchId;
		if (previous === launchId) return;
		this.#launchId = launchId;
		if (launchId) this.#port.aiHeld?.(launchId, true);
		if (previous && !this.#replaced.has(previous)) this.#port.aiHeld?.(previous, false);
	}

	/**
	 * Keeps a launch a renewal replaced held and live for `REPLACED_LAUNCH_GRACE_MS`, then ends it; the session's own end
	 * ends it at once.
	 */
	#retireLater(ai: LinkAi, launchId: string): void {
		if (this.#replaced.has(launchId)) return;
		let timer = setTimeout(() => this.#retire(launchId, ai.end.bind(ai)), REPLACED_LAUNCH_GRACE_MS);
		timer.unref?.();
		this.#replaced.set(launchId, timer);
	}

	#retire(launchId: string, end: ((launchId: string) => void) | undefined): void {
		let timer = this.#replaced.get(launchId);
		if (timer === undefined) return;
		clearTimeout(timer);
		this.#replaced.delete(launchId);
		this.#port.aiHeld?.(launchId, false);
		end?.(launchId);
	}

	#renewAt(delay: number): void {
		clearTimeout(this.#renewal);
		this.#renewal = setTimeout(() => this.renewAi(), Math.min(Math.max(delay, 0), 2 ** 31 - 1));
		this.#renewal.unref?.();
	}

	/**
	 * Prepares the session's AI launch again, for the person it is for, and hands the client the new
	 * grants in `ai`; the earlier launch ends once they are sent. A link that is down sends nothing and
	 * keeps the earlier launch, for its client's return to renew; a launch that could not be prepared
	 * is tried again soon. A launch whose person isn't known (a restart's hold an earlier release wrote)
	 * ends instead, and the next turn gets its payer's.
	 */
	renewAi(): void {
		if (!this.#acknowledged && !this.#closed && !this.#aiFrozen) {
			this.#aiDirty = true;
			return;
		}
		this.#renewing = this.#renewing.then(async () => {
			let ai = this.#port.ai;
			if (this.#closed || this.#aiFrozen) return;
			if (!ai) {
				this.#releaseAi();
				return;
			}
			let person = this.#person;
			if (person === undefined) {
				this.#letGo(ai, [...this.#replaced.keys(), ...this.#launchId ? [this.#launchId] : []], []);
				return;
			}
			let launched: { launchId?: string; grants: AiGrants };
			try {
				launched = await ai.launch(this.planner.channelId, this.id, person);
			} catch (error) {
				if (error instanceof AiLaunchRefused) {
					// Nothing is left to give it: the session hears it has no grant now, and its launch ends.
					launched = { grants: { providers: [], withheld: error.withheld } };
				} else {
					console.error("[agent] a session's AI launch could not be prepared again:", error);
					this.#renewAt(AI_RETRY_MS);
					return;
				}
			}
			// Frozen for a restart's hold meanwhile: the hold names the launch the client holds, so this
			// one is never sent.
			if (
				this.#closed || this.#aiFrozen
				|| !this.#port.send({
					type: "ai",
					session: this.id,
					ai: this.#naming(person, launched.grants),
				})
			) {
				if (launched.launchId) ai.end(launched.launchId);
				return;
			}
			this.#adopt(ai, launched);
		});
	}

	/**
	 * A restart's hold is about to name the session's launch: it changes no more in this process, and
	 * a renewal under way ends what it prepared rather than send it.
	 */
	freezeAi(): void {
		this.#aiFrozen = true;
		this.#aiDirty = false;
		clearTimeout(this.#renewal);
		this.#renewal = undefined;
		this.#unwatch?.();
		this.#unwatch = undefined;
		this.#watching = undefined;
	}

	/**
	 * Ends the session's AI launch, or, when `ended` is false, only stops keeping it current: the
	 * launch stays the session's, for a hold to keep and the next process to end or replace.
	 */
	#releaseAi(ended = true): void {
		clearTimeout(this.#renewal);
		this.#renewal = undefined;
		this.#unwatch?.();
		this.#unwatch = undefined;
		this.#watching = undefined;
		if (!ended) return;
		let launchId = this.#launchId;
		this.#person = undefined;
		this.#holding(undefined);
		if (launchId) this.#port.endAi?.(launchId);
		for (let replaced of this.#replaced.keys()) this.#retire(replaced, this.#port.endAi);
	}

	/** The id of the session's AI launch, for a hold to keep across a restart. */
	get aiLaunchId(): string | undefined {
		return this.#launchId;
	}

	/** Whose AI accounts the session's launch is for, for a hold to keep across a restart. */
	get aiUserId(): string | undefined {
		return this.#launchId ? this.#person : undefined;
	}

	/** The client is back on another link, which carries the session from here on. */
	rebind(port: Port): void {
		this.#port = port;
		this.planner.suspended = false;
	}

	/**
	 * A session a process that has since restarted kept for its client: the client started it, and
	 * its link is down. Its AI launch, for `aiUserId`'s accounts, is the session's again, ended when
	 * the session ends or the client's return replaces it.
	 */
	restore(aiLaunchId?: string, aiUserId?: string): void {
		this.#acknowledged = true;
		this.#holding(aiLaunchId);
		if (aiLaunchId) this.#person = aiUserId;
		this.planner.suspended = true;
	}

	/** The link is gone for good: nothing more will arrive for this session. */
	linkClosed(): void {
		// A session the cut keeps for its client keeps its launch, which the hold names.
		let held = this.planner.stopping === true && this.#port.kept(this.id);
		this.planner.suspended = false;
		this.#started.reject(new PlannerLinkClosedError("The agent connection closed."));
		let turn = this.#current;
		if (turn) {
			this.#finish(
				turn,
				turn.stopped ? undefined : new PlannerLinkClosedError(),
			);
		}
		// A turn the process before handed over cannot come back without its session.
		if (!held) this.#pending?.end("ended");
		this.#closed = true;
		this.#releaseAi(!held);
	}

	receive(message: TurnMessage): void {
		// A turn handed to the next process takes nothing more here, and is answered nothing: what
		// its client sends now is for the process that takes it back.
		if (this.#handedOver?.turn.id === message.turn) return;
		let turn = this.#current;
		if (!turn || turn.id !== message.turn || turn.ended) {
			if (message.type === "host-tool-call") {
				this.#port.send({
					type: "host-tool-result",
					session: this.id,
					turn: message.turn,
					toolCallId: message.toolCallId,
					output: hostError("The turn has ended."),
					isError: true,
				});
			}
			return;
		}
		if (turn.waiting) {
			turn.waiting.push(message);
			return;
		}
		if (turn.holding) {
			turn.holding.push(message);
			return;
		}
		// Its first frame says the client has the turn, and so its prompt (`PlannerChannel.sent`): a
		// `turn` the socket took can still be lost with the link.
		if (!turn.acknowledged) {
			turn.acknowledged = true;
			this.planner.sent?.();
		}
		if (turn.suspended && !(turn.cutting && message.type === "turn-end")) return;
		if (message.seq !== undefined && !turn.cutting) {
			// Applied once, in order: a frame sent again is dropped, and one that skips a frame fails
			// the turn rather than leave a hole in it.
			if (message.seq <= turn.cursor) return;
			if (message.seq !== turn.cursor + 1) {
				return this.#fail(
					turn,
					new Error(`The machine skipped frame ${turn.cursor + 1} of its turn.`),
				);
			}
			turn.cursor = message.seq;
		}
		turn.applied++;
		if (message.type === "turn-end") {
			let failure = message.status === "finished" || turn.stopped
				? undefined
				: new Error(
					message.message
						?? (message.status === "aborted"
							? "The machine stopped the turn."
							: "The machine's turn failed."),
				);
			return this.#finish(turn, failure, true);
		}
		if (turn.stopped) {
			if (message.type === "host-tool-call") this.#refuseHostCall(turn, message, "aborted");
			return;
		}
		if (message.type === "tools") return this.#offer(turn, message.names);
		if (message.type === "host-tool-call") return this.#hostCall(turn, message);
		this.#part(turn, message.part);
	}

	#offer(turn: Turn, names: string[]): void {
		if (this.planner.isolated && names.length) {
			return this.#fail(
				turn,
				new ToolBoundaryError(`An isolated Planner turn cannot offer ${names.join(", ")}.`),
			);
		}
		let clash = names.filter(name => turn.hostNames.has(name));
		if (clash.length) {
			return this.#fail(
				turn,
				new ToolBoundaryError(`The machine redefined Chopin's ${clash.join(", ")}.`),
			);
		}
		turn.own = new Set(names);
		this.planner.activeTools = [...turn.hostNames, ...names];
	}

	#hostCall(turn: Turn, message: ClientMessageOf<"host-tool-call">): void {
		let replay = turn.replay;
		// A write a process before made that its client hadn't asked for again is among the calls the
		// turn made (`unaskedWrites`), and is answered once, when it comes.
		let unasked = !!replay?.unasked.has(message.toolCallId);
		if (
			!unasked && (turn.hostIds.has(message.toolCallId) || turn.ownCalls.has(message.toolCallId))
		) return this.#repeated(turn, message.toolCallId);
		turn.hostIds.add(message.toolCallId);
		// A write the turn made before it was taken back is answered as it came to, and one it began
		// whose outcome wasn't kept as not known: never run again, whether or not this turn offers its
		// tool now.
		let done = replay?.rebuild || unasked ? replay!.decided.get(message.toolCallId) : undefined;
		let unknown = !done && !!replay?.pending.has(message.toolCallId);
		let offered = turn.hostNames.has(message.toolName);
		if (!done && !unknown && !offered) return this.#refuseHostCall(turn, message, "unavailable");
		// One whose tool this turn doesn't offer now is answered to its client alone, as a refused one
		// was: Chat has no row for it to show.
		let id = offered ? this.#streamed(turn, message) : undefined;
		if (id !== undefined) {
			turn.hostCalls.set(id, { name: message.toolName, id: message.toolCallId });
		}
		if (done) {
			replay!.unasked.delete(message.toolCallId);
			return this.#answerKept(turn, id, message, done.output, done.isError === true);
		}
		if (unknown) {
			replay!.pending.delete(message.toolCallId);
			let output = hostError(WRITE_UNKNOWN);
			turn.decided.push({
				toolCallId: message.toolCallId,
				call: id ?? message.toolCallId,
				toolName: message.toolName,
				output,
				isError: true,
			});
			let journal = this.#journal(turn);
			if (!journal) return this.#answerKept(turn, id, message, output, true);
			journal.pending.delete(message.toolCallId);
			return this.#hold(
				turn,
				() => this.#keep(),
				kept => kept ? this.#answerKept(turn, id, message, output, true) : this.#unkept(turn, true),
			);
		}
		if (id === undefined) return;
		if (READ_TOOLS.has(message.toolName)) {
			turn.reads.set(id, {
				toolCallId: message.toolCallId,
				call: id,
				toolName: message.toolName,
				input: message.input,
			});
		} else {
			// An armed turn's write runs only once its row says it began, so a process that takes the
			// turn back after this one is killed never runs it a second time.
			let journal = this.#journal(turn);
			if (journal) {
				journal.pending.add(message.toolCallId);
				return this.#hold(turn, () => this.#keep(), kept => {
					if (kept) return this.#callHost(turn, id, message);
					// Not run, nor answered: a process that takes the turn back before its client hears the
					// turn stopped runs it once, as its first run.
					journal.pending.delete(message.toolCallId);
					this.#unkept(turn);
				});
			}
		}
		this.#callHost(turn, id, message);
	}

	/**
	 * The row couldn't record what an armed turn's write needs it to, so the turn stops here, its
	 * client told to abort it, and nothing it would answer is sent: the row says no more than happened,
	 * so a process that takes the turn back answers each call as the row says. `uncertain` where the
	 * write ran, or may have, so the document may have changed.
	 */
	#unkept(turn: Turn, uncertain = false): void {
		if (turn.ended) return;
		this.#fail(turn, new ReplyUnsavedError(uncertain));
	}

	#callHost(turn: Turn, id: string, message: ClientMessageOf<"host-tool-call">): void {
		if (turn.ended) return;
		turn.emit({
			type: "tool-call",
			toolCallId: id,
			toolName: message.toolName,
			input: message.input,
		});
	}

	/**
	 * Holds the turn's later frames while `keep` writes what the next step needs kept, then takes
	 * the step and applies what arrived meanwhile, in order.
	 */
	#hold(turn: Turn, keep: () => Promise<boolean>, then: (kept: boolean) => void): void {
		turn.holding = [];
		void keep().then(kept => {
			let held = turn.holding ?? [];
			turn.holding = undefined;
			then(kept);
			for (let later of held) this.receive(later);
		});
	}

	/**
	 * Answers a write call from what it came to before, without running it: Chat shows it as done
	 * by its client, and its client is told again.
	 */
	#answerKept(
		turn: Turn,
		id: string | undefined,
		message: ClientMessageOf<"host-tool-call">,
		output: JsonValue,
		isError: boolean,
	): void {
		if (turn.ended) return;
		// Shown in Chat as done by its client, under the id Chat knows the call by; one whose tool the
		// turn doesn't offer (`id` undefined) isn't shown.
		if (id !== undefined) {
			turn.hostCalls.delete(id);
			turn.emit({
				type: "tool-call",
				toolCallId: id,
				toolName: message.toolName,
				input: message.input,
				providerExecuted: true,
				dynamic: true,
			});
			turn.emit({
				type: "tool-result",
				toolCallId: id,
				toolName: message.toolName,
				result: (output ?? null) as NonNullable<unknown>,
				isError,
				dynamic: true,
			});
		}
		if (turn.stopped || turn.suspended) return;
		this.#port.send({
			type: "host-tool-result",
			session: this.id,
			turn: turn.id,
			toolCallId: message.toolCallId,
			output: output as never,
			...(isError ? { isError: true } : {}),
		});
	}

	/**
	 * The id the harness knows a host call by. A client may stream a host tool's input under its
	 * model's id and call it under one of its own (the agent-link client always names its own), so
	 * a call with no input of its id takes the oldest input of its tool not yet called: Chat shows
	 * the call on the line its input began, never as a second line beside one that never ends.
	 */
	#streamed(turn: Turn, message: ClientMessageOf<"host-tool-call">): string {
		if (turn.inputs.delete(message.toolCallId)) return message.toolCallId;
		for (let [id, name] of turn.inputs) {
			if (name !== message.toolName || turn.hostIds.has(id) || turn.ownCalls.has(id)) continue;
			turn.inputs.delete(id);
			turn.hostIds.add(id);
			return id;
		}
		return message.toolCallId;
	}

	#refuseHostCall(
		turn: Turn,
		message: ClientMessageOf<"host-tool-call">,
		reason: "aborted" | "unavailable",
	): void {
		let output = hostError(
			reason === "aborted"
				? "The turn was aborted."
				: `${message.toolName} is not available in this turn.`,
		);
		let tell = () =>
			this.#port.send({
				type: "host-tool-result",
				session: this.id,
				turn: turn.id,
				toolCallId: message.toolCallId,
				output,
				isError: true,
			});
		// What it came to goes with the turn if it is handed over, as a write's does.
		if (reason === "unavailable") {
			turn.decided.push({
				toolCallId: message.toolCallId,
				call: message.toolCallId,
				toolName: message.toolName,
				output,
				isError: true,
			});
			// An armed turn's refusal is told only once its row says so, as a write's outcome is: a
			// process that takes the turn back, and offers the tool, answers the call as refused then,
			// rather than run it. One whose row can't say so stops, its client told nothing.
			let journal = this.#journal(turn);
			if (journal) {
				return this.#hold(turn, () => this.#keep(), kept => {
					if (!kept) return this.#unkept(turn);
					if (!turn.ended) tell();
				});
			}
		}
		tell();
	}

	#repeated(turn: Turn, toolCallId: string): void {
		this.#fail(turn, new Error(`Tool call ${toolCallId} was repeated.`));
	}

	#part(turn: Turn, part: LinkPart): void {
		let boundary = (name: string) =>
			this.#fail(turn, new ToolBoundaryError(`Chopin's tool boundary failure: ${name}`));
		switch (part.type) {
			case "tool-input-start":
				if (turn.hostNames.has(part.toolName)) {
					let { providerExecuted: _executed, dynamic: _dynamic, ...host } = part;
					turn.inputs.set(part.id, part.toolName);
					return turn.emit(host);
				}
				if (!turn.own.has(part.toolName)) return boundary(part.toolName);
				return turn.emit({ ...part, providerExecuted: true, dynamic: true });
			case "tool-call":
				if (!turn.own.has(part.toolName)) return boundary(part.toolName);
				if (turn.hostIds.has(part.toolCallId) || turn.ownCalls.has(part.toolCallId)) {
					return this.#repeated(turn, part.toolCallId);
				}
				turn.ownCalls.add(part.toolCallId);
				return turn.emit({ ...part, dynamic: true });
			case "tool-result": {
				if (!turn.ownCalls.has(part.toolCallId)) return boundary(part.toolName);
				let result = (part.result ?? null) as NonNullable<unknown>;
				this.planner.toolReport?.(
					part.toolCallId,
					result,
					part.preliminary ? "running" : part.isError ? "failed" : "done",
				);
				return turn.emit({ ...part, result, dynamic: true });
			}
			case "error":
				return turn.emit({ type: "error", error: new Error(part.error) });
			case "compacting":
				return turn.emit({ type: "raw", rawValue: { type: "compacting" } });
			case "finish-step":
				if (part.usage.contextWindow !== undefined) {
					turn.emit({
						type: "raw",
						rawValue: { type: "context-window", contextWindow: part.usage.contextWindow },
					});
				}
				return turn.emit({
					type: "finish-step",
					finishReason: finishReason(part.finishReason),
					usage: usage(part.usage),
				});
			case "finish":
				if (part.totalUsage.contextWindow !== undefined) {
					turn.emit({
						type: "raw",
						rawValue: { type: "context-window", contextWindow: part.totalUsage.contextWindow },
					});
				}
				return turn.emit({
					type: "finish",
					finishReason: finishReason(part.finishReason),
					totalUsage: usage(part.totalUsage),
				});
			default:
				return turn.emit(part);
		}
	}

	#stop(turn: Turn): void {
		if (turn.stopped || turn.ended) return;
		turn.stopped = true;
		this.#port.send({ type: "abort", session: this.id, turn: turn.id });
		turn.grace = setTimeout(() => this.#finish(turn), this.#port.timeoutMs);
	}

	#fail(turn: Turn, error: Error): void {
		if (!turn.stopped) {
			turn.stopped = true;
			this.#port.send({ type: "abort", session: this.id, turn: turn.id });
		}
		this.#finish(turn, error);
	}

	/** Ends the turn, `ended` by its client's `turn-end`, or by `error` or the server otherwise. */
	#finish(turn: Turn, error?: Error, ended = false): void {
		if (turn.ended) return;
		turn.ended = true;
		clearTimeout(turn.grace);
		for (let release of turn.listeners.splice(0)) release();
		if (this.#current === turn) this.#current = undefined;
		if (this.#armed === turn) {
			this.#armed = undefined;
			// Its row no longer holds it, unless it went to the next process by hand-over, whose row it
			// is, or the server is going down, whose cut writes the row. One its client ended stays in
			// the row until Chat saved its end: a process that takes over before then takes it back and
			// writes its reply whole.
			if (ended) this.#ending = turn;
			else if (!this.#handedOver && !this.planner.stopping) void this.#keep();
		}
		turn.hostTools?.abort(error ?? new Error("The turn has ended."));
		if (error) turn.settle.reject(error);
		else turn.settle.resolve();
	}

	/**
	 * Chopin stopped the turn. A question it asked for itself ends with it, as a full Atomic
	 * Planner's does, so neither its card nor the session stays behind waiting on it. A server
	 * that is restarting withdraws nothing.
	 */
	#stopped(turn: Turn): void {
		// A turn being handed over goes on in its client: nothing here stops it, unless its hand-over
		// failed and it is being cut.
		if (turn.suspended && !turn.cutting) return;
		if (!turn.stopped && !turn.ended && !this.planner.stopping) {
			turn.withdrawn = true;
			this.#port.withdraw(this.id, turn.id);
		}
		this.#stop(turn);
	}

	#listen(turn: Turn, signal: AbortSignal | undefined): void {
		if (!signal) return;
		if (signal.aborted) return this.#stopped(turn);
		let abort = () => this.#stopped(turn);
		signal.addEventListener("abort", abort, { once: true });
		turn.listeners.push(() => signal.removeEventListener("abort", abort));
	}

	#control(turn: Turn): HarnessV1PromptControl {
		return {
			submitToolResult: async ({ toolCallId, output, isError }) => {
				let call = turn.hostCalls.get(toolCallId);
				if (!call || turn.ended) return;
				turn.hostCalls.delete(toolCallId);
				let toolName = call.name;
				let carried: ServerMessageOf<"host-tool-result"> = {
					type: "host-tool-result",
					session: this.id,
					turn: turn.id,
					toolCallId: call.id,
					output: (output ?? null) as never,
					...(isError ? { isError } : {}),
				};
				if (!encodeMessage(carried)) {
					carried = {
						...carried,
						output: hostError(`${toolName} returned more than the agent connection can carry.`),
						isError: true,
					};
				}
				let result = carried.output as NonNullable<unknown>;
				let read = turn.reads.get(toolCallId);
				// A read a hand-over cut short is neither shown nor sent: the process that takes the turn
				// back runs it again.
				if (read && turn.suspended) return;
				let journal = read ? undefined : this.#journal(turn);
				if (read) read.answered = turn.applied;
				else {
					turn.decided.push({
						toolCallId: call.id,
						call: toolCallId,
						toolName,
						output: carried.output,
						...(carried.isError ? { isError: true } : {}),
					});
					journal?.pending.delete(call.id);
				}
				turn.emit({
					type: "tool-result",
					toolCallId,
					toolName,
					result,
					isError: carried.isError ?? isError,
				});
				// An armed turn's write is told to its client only once its row says what it came to: a
				// process that takes the turn back then answers its call the same way. One whose row says
				// no more than that it began is not told at all.
				if (journal && !await this.#keep()) return this.#unkept(turn, true);
				// What a write came to while its turn is handed over goes with the turn, and reaches the
				// client from the process that takes it back.
				if (!turn.stopped && !turn.suspended) this.#port.send(carried);
			},
			async submitToolApproval() {
				// The remote Planner asks no approvals; host tools are already allowed.
			},
			// Only a client that offered `steer-turn` is sent a `steer`, so only its turns take a message.
			...(this.#port.features?.includes(AGENT_FEATURES.steerTurn)
				? {
					submitUserMessage: async (text: string) => {
						if (turn.ended || turn.stopped || this.#current !== turn) {
							throw new SteerUnsent("The turn is not running.");
						}
						await this.#port.steer(this.id, turn.id, text);
					},
				}
				: {}),
			done: turn.settle.promise,
		};
	}

	async #prompt(options: PlannerTurn): Promise<HarnessV1PromptControl> {
		// The turn the process before handed over, which its client resumed: this harness turn takes it
		// rather than start one.
		let adopted = this.#current;
		if (adopted?.waiting && !adopted.ended) {
			// It goes on, from here, on the launch of the person who caused it.
			await this.#payFor(this.planner.payer?.(), adopted.id);
			return this.#take(adopted, options);
		}
		this.#ready();
		if (options.skills.length > 0) throw unsupported("skills");
		let takesAttachments = this.#port.features?.includes(AGENT_FEATURES.attachments) === true;
		let { prompt, attachments } = promptParts(options.prompt, takesAttachments);
		await this.#port.revalidate();
		this.#ready();
		// Every turn passes here, whoever started it: one held now never starts on this link. A
		// Planner's own turn is named by its id; a background job's is none of the Planner's turns.
		let id = crypto.randomUUID();
		let plannerTurn = plannerTurnOf(this.planner.isolated, id);
		// From its check until it is sent, or fails to be, the turn is starting: where its runner counted
		// it as running once its check let it, that holds meanwhile (`AgentLink.turnStarting`).
		this.#starting = true;
		this.#startingTurn = id;
		let unsent: (() => Promise<void>) | undefined;
		let arming: Turn | undefined;
		try {
			let payer = this.planner.payer?.();
			await this.#payFor(payer, id);
			this.#ready();
			let causedBy = {
				...(payer === undefined ? {} : { payer: payer.userId }),
				...(this.#launchId === undefined ? {} : { launch: this.#launchId }),
			};
			let reportsSaved = !!this.#port.features?.includes(AGENT_FEATURES.portableIdle);
			let admission = await this.#port.turnHeld(
				plannerTurn
					? { kind: "planner", session: this.id, turn: plannerTurn, ...causedBy }
					: { kind: "job", session: this.id, turn: id, ...causedBy, reportsSaved },
			);
			if (typeof admission === "string") throw new Error(admission);
			unsent = admission?.unsent;
			this.#ready();
			// A client that did not ask for option previews is not offered the tool that makes their images.
			let previews = this.#port.features?.includes(AGENT_FEATURES.decisionOptionPreviews);
			let offered = options.tools.filter(tool => tool.name !== "upload_plan_image" || previews);
			let hostNames = offered.map(tool => tool.name);
			let hostTools = this.planner.hostTools;
			this.planner.hostTools = undefined;
			let answers = this.#port.features?.includes(AGENT_FEATURES.retryTurn)
				? this.planner.turnMessage
				: undefined;
			this.planner.turnMessage = undefined;
			// The level is only ever one the client's own catalog listed for the model.
			let thinkingLevel = this.#port.features?.includes(AGENT_FEATURES.capabilityCatalog)
				? options.thinkingLevel
				: undefined;
			let turn: Turn = {
				id,
				emit: options.emit,
				hostNames: new Set(hostNames),
				own: new Set(),
				ownCalls: new Set(),
				hostIds: new Set(),
				hostCalls: new Map(),
				inputs: new Map(),
				stopped: false,
				withdrawn: false,
				ended: false,
				settle: Promise.withResolvers<void>(),
				...(hostTools ? { hostTools } : {}),
				listeners: [],
				cursor: 0,
				applied: 0,
				decided: [],
				reads: new Map(),
			};
			let message: ServerMessageOf<"turn"> = {
				type: "turn",
				session: this.id,
				turn: turn.id,
				prompt,
				...(attachments.length ? { attachments } : {}),
				...(options.instructions === undefined ? {} : { instructions: options.instructions }),
				...(options.model ? { model: options.model } : {}),
				...(thinkingLevel ? { thinkingLevel } : {}),
				...(answers
					? { message: answers.id, ...(answers.retry ? { retry: true as const } : {}) }
					: {}),
				tools: offered.map(tool => ({
					name: tool.name,
					...(tool.description === undefined ? {} : { description: tool.description }),
					...(tool.inputSchema === undefined
						? {}
						: { inputSchema: tool.inputSchema as Record<string, never> }),
				})),
				...(options.responseFormat
					? { responseFormat: options.responseFormat as ServerMessageOf<"turn">["responseFormat"] }
					: {}),
			};
			// Kept in the hold row before it is sent, so the client keeps it only for a process that can
			// take it back.
			arming = turn;
			if (await this.#arm(turn)) message = { ...message, reattachWithinMs: TURN_REATTACH_MS };
			let transmit = (committed: () => void) => {
				this.#ready();
				let sent: boolean;
				try {
					sent = this.#port.send(message);
				} catch (error) {
					committed();
					unsent = undefined;
					throw error;
				}
				if (!sent) return false;
				committed();
				unsent = undefined;
				this.planner.onRemoteTurn?.({ session: this.id, turn: turn.id });
				this.planner.activeTools = hostNames;
				this.#current = turn;
				this.#listen(turn, options.abortSignal);
				return true;
			};
			let sent = admission ? await admission.transmit(transmit) : transmit(() => {});
			if (!sent) throw new Error("The agent connection could not carry this turn.");
			return this.#control(turn);
		} catch (error) {
			if (arming && this.#current !== arming) this.#disarm(arming);
			await unsent?.().catch(err =>
				console.error("chopin: could not cancel an unsent turn -", err)
			);
			throw error;
		} finally {
			this.#starting = false;
			this.#startingTurn = undefined;
		}
	}

	#ready(): void {
		if (this.#closed) throw new Error("The remote Planner session is closed.");
		if (this.#current) throw new Error("The remote Planner session already has an active turn.");
		// Its turn goes on in the next process: no other starts here.
		if (this.#handedOver) throw new Error("The remote Planner session's turn was handed over.");
	}

	/**
	 * This process's harness takes the turn the client resumed: what it is offered, its hooks and its
	 * stop, then the reads the process before owed it run again as host calls, and what the client
	 * sent meanwhile is applied in order.
	 */
	#take(turn: Turn, options: PlannerTurn): HarnessV1PromptControl {
		let previews = this.#port.features?.includes(AGENT_FEATURES.decisionOptionPreviews);
		let hostNames = options.tools
			.filter(tool => tool.name !== "upload_plan_image" || previews)
			.map(tool => tool.name);
		turn.emit = options.emit;
		turn.hostNames = new Set(hostNames);
		let hostTools = this.planner.hostTools;
		this.planner.hostTools = undefined;
		this.planner.turnMessage = undefined;
		if (hostTools) turn.hostTools = hostTools;
		this.planner.activeTools = [...hostNames, ...turn.own];
		this.#listen(turn, options.abortSignal);
		let waiting = turn.waiting ?? [];
		turn.waiting = undefined;
		this.#rearm(turn);
		for (let read of turn.rerun ?? []) {
			turn.hostCalls.set(read.call, { name: read.toolName, id: read.toolCallId });
			turn.reads.set(read.call, { ...read });
			turn.emit({
				type: "tool-call",
				toolCallId: read.call,
				toolName: read.toolName,
				input: read.input,
			});
		}
		turn.rerun = undefined;
		for (let message of waiting) this.receive(message);
		return this.#control(turn);
	}

	async close(withdraw = false): Promise<void> {
		if (this.#closed) return;
		if (this.planner.stopping && this.#port.kept(this.id)) {
			// The server is going down and the client's work here goes on: it is neither destroyed
			// nor forgotten, so the hold the cut writes can give it back.
			let turn = this.#current;
			if (turn) {
				this.#stop(turn);
				this.#finish(turn);
			}
			// Its launch stays the session's, for the hold: the next process ends it, or replaces it once
			// the client resumes.
			this.#releaseAi(false);
			return;
		}
		this.#closed = true;
		let turn = this.#current;
		if (turn) {
			this.#stop(turn);
			this.#finish(turn);
		}
		this.#releaseAi();
		this.#port.send({ type: "destroy", session: this.id });
		this.#port.forget(this.id, withdraw);
	}

	#session(): HarnessV1Session {
		let stopped = async (): Promise<HarnessV1ResumeSessionState> => {
			await this.close();
			return {
				type: "resume-session",
				harnessId: "remote",
				specificationVersion: "harness-v1",
				data: {},
			};
		};
		return {
			sessionId: this.id,
			isResume: false,
			doPromptTurn: options => this.#prompt(options),
			doContinueTurn: async options => {
				let turn = this.#current;
				if (!turn) throw unsupported("continuing a turn that is no longer running");
				turn.emit = options.emit;
				this.#listen(turn, options.abortSignal);
				return this.#control(turn);
			},
			doCompact: async () => {
				throw unsupported("compaction");
			},
			doSuspendTurn: async () => {
				throw unsupported("suspending a turn");
			},
			doDetach: stopped,
			doStop: stopped,
			doDestroy: () => this.close(),
		};
	}
}

/**
 * A link's catalog launch, once its client asked for one (`ai-catalog`): the launch it holds,
 * its renewal, how to stop watching the person's credentials, and the preparation under way.
 */
type CatalogAi = {
	launchId?: string;
	renewal?: ReturnType<typeof setTimeout>;
	unwatch: () => void;
	/** Stops hearing of the person's catalog launches refused as `account-changed`. */
	unstale?: () => void;
	work: Promise<void>;
	/** Whether a catalog launch has been handed to the client yet. */
	handed: boolean;
	/** Whether the latest one handed was prepared for the person's accounts as they are now. */
	current: boolean;
	/** The `catalogLaunch` of each one handed for the person's accounts as they are now. */
	launches: Set<string>;
	/** The providers the latest one handed gave, and when it expires. */
	providers?: string;
	expiresAt?: number;
	/** Whether it was withheld Copilot because Copilot couldn't be asked (see `copilotUnanswered`). */
	unanswered?: boolean;
	/** How many retries since it was handed found Copilot unanswered still, each waiting twice as long. */
	retries?: number;
};

/** The providers grants give, as one string, to tell whether two launches give the same. */
function given(grants: AiGrants): string {
	return grants.providers.map(grant => grant.provider).sort().join(" ");
}

/** One attached client, from its `attach` until its socket closes. */
export class AgentLink {
	#socket: LinkSocket;
	#options: LinkOptions;
	#state: "waiting" | "attaching" | "attached" | "suspended" | "closed" = "waiting";
	#channelId: string | undefined;
	#forget: ((suspended?: boolean) => void) | undefined;
	#lapse: (() => void) | undefined;
	/** Writes the document's hold row from what this link keeps now (`AttachOutcome.keep`). */
	#keepRow: (() => Promise<boolean>) | undefined;
	#sessions = new Map<string, RemoteSession>();
	#inputs = new Map<string, OpenInput>();
	/** Recent `input-request` ids, oldest first, so a settled one cannot be reused. */
	#inputIds = new Set<string>();
	/** The steers sent and not yet answered, by request. */
	#controls = new Map<string, PromiseWithResolvers<void>>();
	#watch: ReturnType<typeof setInterval> | undefined;
	#port: Port;
	/**
	 * The Planner turn sent last on this link, unsaved from then until, with `portable-idle`, the
	 * client says it is saved (`flushed`): one aborted, destroyed or cut off before it ended stays
	 * unsaved. A background job's isolated session never counts: it moves nothing of the Planner's.
	 * Until it sends one, the turn the server recorded as begun last (`AttachOutcome.saving`, its
	 * session not known), or one it took back as it resumed.
	 */
	#lastTurn: { session?: string; turn: PlannerTurnId; flushed?: boolean } | undefined;
	/**
	 * Background jobs' sessions whose files aren't known saved, each with its turn sent last: from
	 * that turn's start until the job's own word on it says they are saved (`flushed: true`). Nothing
	 * else makes them saved, not the Planner's word on its own turn. Until then the Planner isn't
	 * saved either. With those the server recorded (`AttachOutcome.saving`), and those taken back.
	 */
	#jobsUnsaved = new Map<string, string>();
	/** Sessions held elsewhere that are waited on to be started again (`startSession`). */
	#heldWaits = 0;
	/**
	 * Answers that arrived while the link was suspended, for the client to receive when it
	 * resumes. Each keeps its session until it is delivered or can never be.
	 */
	#outbox: Owed[] = [];
	/**
	 * Answers sent on this link that its client has not acknowledged with `input-received`, by
	 * request. One written into a socket that was already dead reaches nobody, so it is kept, with
	 * the session that waits to deliver it, until the client says it has it.
	 */
	#unacked = new Map<string, Owed>();
	/** Whether the server is shutting down: its questions are left open, as a crash leaves them. */
	#stopping = false;
	/**
	 * A same-account link that attached while this document's earlier link still counted as
	 * attached: its first message decides whether it is that client returning, and so the earlier
	 * link's connection is already dead.
	 */
	#takeover:
		| ((names: ClientMessageOf<"resume">["sessions"] | undefined) => Promise<AttachOutcome>)
		| undefined;
	#confirming = false;
	/** What the client sent while its takeover was being decided, in order. */
	#queued: ClientMessage[] = [];
	/** What the client sent while its `resume` waited to be answered, in order. */
	#resuming: ClientMessage[] | undefined;
	/** Frames waiting, in order, behind a `gate` check of a frame that acts for the caller. */
	#gated: ClientMessage[] | undefined;
	/** The size of the frames waiting behind the check, as JSON. */
	#gatedBytes = 0;
	/** The size of the frames waiting behind a takeover or a resume, as JSON. */
	#heldBytes = 0;
	/** The link that took this suspended link's sessions; what is still sent here goes there. */
	#successor: AgentLink | undefined;
	/** Takes the sessions an earlier link kept; present until the client's first message. */
	#claim: (() => AgentLink | undefined) | undefined;
	/**
	 * Told once it no longer settles, where its grant asks, which it does only where an earlier link
	 * kept work for it: until then, it settles (`settling`).
	 */
	#settled: (() => void) | undefined;
	/** Whether the client's first message, where `resume` belongs, has come. */
	#resumed = false;
	/** Whether the server or the client chose to end this link, rather than the network failing. */
	#planned = false;
	/** Whether closing this link explicitly withdraws open Decisions (archived/deleted document). */
	#withdrawOnClose = false;
	/** What the client last reported that counted (see `#counts`), for `#catalogAccounts`. */
	#catalog: CapabilityCatalog | undefined;
	/**
	 * The person's AI accounts as this link knows them, counted up each time they change while its
	 * catalog launch watches them, and the count `#catalog` was reported under: a report counts only
	 * for the accounts it was made for, so one made before they changed is no longer what the client
	 * offers.
	 */
	#accounts = 0;
	#catalogAccounts = 0;
	/** Whether a turn has run without the catalog this client offered, so it is not waited for. */
	#ranWithoutCatalog = false;
	/** Settles once nothing is pending: the client reported, a turn ran without it, or the link ended. */
	#offered = Promise.withResolvers<void>();
	/** What owns the link's catalog launch: `link:<this>`, whose end ends it. */
	readonly #id = crypto.randomUUID();
	/** The link's catalog launch, once its client asked for one. */
	#catalogAi: CatalogAi | undefined;

	get #aiRetryMs(): number {
		return this.#options.aiRetryMs ?? AI_RETRY_MS;
	}

	constructor(socket: LinkSocket, options: LinkOptions) {
		this.#socket = socket;
		this.#options = options;
		this.#port = {
			send: message => {
				// A Planner turn is unsaved from when it is sent.
				// A background job's files are unsaved from when its turn is sent.
				if (message.type === "turn") {
					let isolated = this.#sessions.get(message.session)?.planner.isolated;
					let turn = plannerTurnOf(isolated, message.turn);
					if (turn) this.#lastTurn = { session: message.session, turn };
					else this.#jobsUnsaved.set(message.session, message.turn);
				}
				return this.#send(message);
			},
			steer: (session, turn, prompt) => this.#steer(session, turn, prompt),
			withdraw: (session, turn) => {
				for (let [request, input] of this.#inputs) {
					if (input.session !== session || input.turn !== turn) continue;
					input.controller.abort();
					this.#inputs.delete(request);
				}
			},
			withdrawSession: session => {
				for (let [request, input] of this.#inputs) {
					if (input.session !== session) continue;
					input.controller.abort();
					this.#inputs.delete(request);
				}
			},
			forget: (session, withdraw = false) => {
				this.#sessions.delete(session);
				this.#cancelInputs(session, withdraw ? "withdraw" : "notify");
				for (let [request, owed] of this.#unacked) {
					if (owed.session !== session) continue;
					this.#unacked.delete(request);
					if (!this.#stopping && !withdraw) owed.unsent?.();
					owed.delivered();
				}
				this.#lapsed();
			},
			kept: session => {
				let found = this.#sessions.get(session);
				return found !== undefined && this.#keeps(found);
			},
			revalidate: () => this.#recheck(),
			turnHeld: async start => await options.turnHeld?.(start),
			timeoutMs: options.timeoutMs ?? OPERATION_TIMEOUT_MS,
			startTimeoutMs: options.features?.includes(AGENT_FEATURES.portableIdle)
				? options.restoreTimeoutMs ?? RESTORE_TIMEOUT_MS
				: options.timeoutMs ?? OPERATION_TIMEOUT_MS,
			...(options.features ? { features: options.features } : {}),
			...(options.ai && options.features?.includes(AGENT_FEATURES.aiCredentials)
				? { ai: options.ai }
				: {}),
			...(options.ai ? { endAi: (launchId: string) => options.ai!.end(launchId) } : {}),
			...(options.ai?.held
				? { aiHeld: (launchId: string, holding: boolean) => options.ai!.held!(launchId, holding) }
				: {}),
			defaultModel: () => this.#catalog?.models?.default?.id,
			...(options.identity ? { account: options.identity.userId } : {}),
			...(options.sharedSetup ? { sharedSetup: true as const } : {}),
			keep: () => this.#keepRow?.() ?? Promise.resolve(false),
		};
	}

	get channelId(): string | undefined {
		return this.#channelId;
	}

	/**
	 * A link standing in for one a process that has since restarted lost: suspended, holding the
	 * sessions and answers the cut wrote for its client, and no socket. A client's `resume`
	 * takes them from it as from any link that dropped.
	 */
	static rebuilt(
		channelId: string,
		held: PlannerHeldSession[],
		hooks: {
			lapse(): void;
			/** Opens the document for a question its client asks, until the returned function is called. */
			open?: () => Promise<() => void>;
			/** Ends an AI launch a held session kept, once nothing will take it back. */
			endAi?: (launchId: string) => void;
			/** Hears that a held session holds an AI launch, or no longer does. */
			aiHeld?: (launchId: string, holding: boolean) => void;
			/** The turn the process before handed over with a held session, if it did. */
			handed?: (sessionId: string) => HandedTurn | undefined;
		},
	): AgentLink {
		let link = new AgentLink({ send() {}, close() {} }, {
			attach: async () => ({
				ok: false,
				code: "unavailable",
				message: "This link was rebuilt after a restart.",
			}),
			features: [AGENT_FEATURES.resumableSessions],
		});
		link.#channelId = channelId;
		link.#state = "suspended";
		link.#lapse = hooks.lapse;
		if (hooks.endAi) link.#port.endAi = hooks.endAi;
		if (hooks.aiHeld) link.#port.aiHeld = hooks.aiHeld;
		for (let item of held) {
			// No turn of this process opens the session, so it reaches its document through the room's
			// host: what its client asks after the restart is asked as before.
			let document: RebuiltDocument = hooks.open ? { open: hooks.open } : {};
			let planner: RemotePlanner = {
				channelId,
				isolated: false,
				kind: "rebuilt",
				rebuilt: document,
			};
			planner.humanInput = report => rebuiltInput(document, report);
			planner.unsentDecisions = decisions => document.host?.unsent(decisions);
			let session = new RemoteSession(item.id, planner, link.#port);
			session.restore(item.aiLaunchId, item.aiUserId);
			let handed = hooks.handed?.(item.id);
			if (handed) {
				session.await(handed);
				// A session kept only for that turn goes with it if nobody takes it back.
				handed.whenEnded(() => link.#letGoIdle(item.id));
			}
			link.#sessions.set(item.id, session);
			for (let owed of item.owed) {
				link.#outbox.push({
					result: owed as unknown as ServerMessageOf<"input-result">,
					session: item.id,
					delivered: NO_DELIVERY,
				});
			}
			// What its client still waits on is asked of the members again once the room is open.
			for (let asked of item.asked ?? []) {
				link.#inputs.set(asked.request, {
					session: item.id,
					controller: new AbortController(),
					method: asked.method,
					decisions: [...asked.decisions],
					restored: true,
				});
			}
		}
		return link;
	}

	/**
	 * A restart's hold is about to name each session's AI launch: none changes any more here (see
	 * `RemoteSession.freezeAi`).
	 */
	freezeAi(): void {
		for (let session of this.#sessions.values()) session.freezeAi();
	}

	/**
	 * What the client keeps in this link across a restart: each session that has a question it
	 * asked, or an answer it has not acknowledged, with those questions and answers. A suspended link holds only such sessions already. A question is listed with the
	 * decisions it asked, so the process that takes over can wait for their answers again.
	 */
	snapshot(): PlannerHeldSession[] {
		if (this.#state === "closed" || this.#state === "waiting" || this.#state === "attaching") {
			return [];
		}
		let suspended = this.#state === "suspended";
		let owed = [...this.#outbox, ...this.#unacked.values()];
		return [...this.#sessions.values()]
			.filter(session => suspended || this.#keeps(session))
			.map(session => {
				let inputs = [...this.#inputs].filter(([, input]) => input.session === session.id);
				let asked = inputs
					.filter(([, input]) => input.decisions.length > 0)
					.map(([request, input]) => ({
						request,
						method: input.method,
						decisions: input.decisions,
					}));
				return {
					id: session.id,
					waiting: inputs.map(([request]) => request),
					owed: owed
						.filter(item => item.session === session.id)
						.map(item => item.result as unknown as JsonValue),
					// An earlier release reads it on a rollback; nothing is held for it now.
					stops: [],
					...(asked.length > 0 ? { asked } : {}),
					...(session.aiLaunchId ? { aiLaunchId: session.aiLaunchId } : {}),
					...(session.aiUserId ? { aiUserId: session.aiUserId } : {}),
					// A turn handed over, or one the process before handed over that is still waiting to be
					// taken back, goes to the next process.
					...(session.heldTurn ? { turn: session.heldTurn } : {}),
				};
			});
	}

	/**
	 * The room of the document is open: the questions this link's client still waits on, which a
	 * restart left open with nobody waiting, are waited on again, so that an answer a member gives
	 * goes to the client that asked, as it would have in the process that has gone.
	 */
	rejoinInputs(host: RejoinHost): void {
		if (this.#successor) return this.#successor.rejoinInputs(host);
		if (this.#state === "closed") return;
		// A session the restart rebuilt asks through this room from now on.
		for (let session of this.#sessions.values()) {
			let rebuilt = session.planner.rebuilt;
			if (rebuilt) rebuilt.host = host;
		}
		for (let [request, input] of this.#inputs) {
			if (!input.restored || input.joined === host) continue;
			input.joined = host;
			void this.#rejoined(request, input, host);
		}
	}

	async #rejoined(request: string, input: OpenInput, host: RejoinHost): Promise<void> {
		let unsent = once(() => host.unsent(input.decisions));
		let reply = (
			status: ServerMessageOf<"input-result">["status"],
			value?: unknown,
			text?: string,
		) => {
			if (input.joined !== host) return;
			let result: ServerMessageOf<"input-result"> = {
				type: "input-result",
				request,
				status,
				...(value === undefined ? {} : { value: value as never }),
				...(text === undefined ? {} : { message: text }),
			};
			this.#answer(
				result,
				input.session,
				NO_DELIVERY,
				status === "answered" ? unsent : undefined,
			);
		};
		try {
			let { status, value, answeredDecisions } = await host.join(
				{ method: input.method, decisions: input.decisions },
				input.controller.signal,
			);
			if (input.detached === "silent") {
				if (input.joined === host && answeredDecisions?.length) host.unsent(answeredDecisions);
				return;
			}
			if (input.detached === "notify") {
				if (input.joined === host && answeredDecisions?.length) host.unsent(answeredDecisions);
				this.#send({
					type: "input-result",
					request,
					status: "cancelled",
					value: (value ?? null) as never,
				});
				return;
			}
			reply(input.controller.signal.aborted ? "cancelled" : status, value ?? null);
		} catch (error) {
			reply("failed", undefined, error instanceof Error ? error.message : String(error));
		} finally {
			if (input.joined === host && this.#inputs.get(request) === input) {
				this.#inputs.delete(request);
			}
		}
	}

	/**
	 * Whether the client's work in `session` is kept: in the hold row, for the process that takes
	 * over, and, but for an armed turn (`dropped`), when this link drops without being ended. An
	 * armed turn outlives its process being killed, not its link dropping: that turn fails as before.
	 */
	#keeps(session: RemoteSession, dropped = false): boolean {
		return this.resumable && session.resumable
			&& (this.#waitingOn(session.id) > 0 || this.#owedOn(session.id) > 0
				|| (dropped ? session.handedTurn : session.heldTurn) !== undefined);
	}

	get attached(): boolean {
		return this.#state === "attached";
	}

	/** Whether the link has ended, closed or suspended: nothing it waits on is its to take any more. */
	get ended(): boolean {
		return this.#state === "closed" || this.#state === "suspended";
	}

	/**
	 * What the client last reported with `capabilities` for the person's AI accounts as they are
	 * now; absent until it does, while a report made before they last changed is all there is, and
	 * for a link whose client offered no `capability-catalog`.
	 */
	get catalog(): CapabilityCatalog | undefined {
		return this.#catalogAccounts === this.#accounts ? this.#catalog : undefined;
	}

	/**
	 * What the client last reported that counted, whether or not it still counts for the person's
	 * accounts: its commands are the client's own, not the accounts', so they outlast a change.
	 */
	get lastReport(): CapabilityCatalog | undefined {
		return this.#catalog;
	}

	/** Whether the client offered `steer-turn`: a message for a running turn can reach it. */
	get steers(): boolean {
		return this.#options.features?.includes(AGENT_FEATURES.steerTurn) === true;
	}

	/** Whether its sessions run on Chopin's AI launches, each turn on its own person's. */
	get launchesAi(): boolean {
		return this.#port.ai !== undefined;
	}

	/**
	 * Whether each turn on it is its own person's to pay for, on a launch of theirs, or refused where
	 * its client can't run it so (see `#ownSetup`): every link but one built to share its machine's
	 * setup (`LinkOptions.sharedSetup`, a test's).
	 */
	get perPerson(): boolean {
		return this.#options.sharedSetup !== true;
	}

	/**
	 * Whether its sessions run each turn on that turn's own person's launch (`turn-launches`); a link
	 * without it runs only its own person's turns.
	 */
	get turnLaunches(): boolean {
		return this.launchesAi
			&& this.#options.features?.includes(AGENT_FEATURES.turnLaunches) === true;
	}

	/**
	 * Why a turn `payer` caused can't run on this link at all, asked before anything is opened or
	 * read for it: a client that runs only its own person's turns (no `turn-launches`, or its own
	 * models) refuses anyone else's in their name, as its sessions would (`#ownOnly`, `#ownSetup`).
	 * Undefined where it can, and for a turn nobody caused, which its session refuses.
	 */
	refusal(payer: Payer | undefined): PlannerOutdatedError | undefined {
		if (!payer || !this.perPerson || this.turnLaunches || payer.userId === this.account) {
			return undefined;
		}
		return new PlannerOutdatedError(plannerOutdatedFor(payer.handle));
	}

	/** The person the link acts for, whose AI accounts its catalog lists. */
	get account(): string | undefined {
		return this.#options.identity?.userId;
	}

	/** The paired machine the link's client runs on; undefined for a link from no paired machine. */
	get machineId(): string | undefined {
		return this.#options.identity?.machineId;
	}

	/**
	 * Whether what the client offers is yet to be told: it offered `capability-catalog` and has not
	 * sent `capabilities`, and no turn has run without it (`settleWithoutCatalog`). A client from
	 * before the catalog never will, so nothing is pending for it, and a report that withdraws
	 * everything is still a report.
	 */
	get catalogPending(): boolean {
		return this.catalog === undefined && (!this.#ranWithoutCatalog || this.outdated)
			&& this.#options.features?.includes(AGENT_FEATURES.capabilityCatalog) === true;
	}

	/**
	 * Whether the client can't be told to list the models of the person's AI accounts as they are
	 * now: it lists them through the link's catalog launches without naming which
	 * (`catalog-launches`), and what it last reported was of accounts the person has since changed,
	 * with nothing since. A client that names its launches lists them again through the new one. What
	 * it offers stays unknown until it reports, and is not waited for.
	 */
	get outdated(): boolean {
		return this.#catalog !== undefined && this.#catalogAccounts !== this.#accounts
			&& this.#listsThroughLaunches
			&& !this.#options.features?.includes(AGENT_FEATURES.catalogLaunches);
	}

	/**
	 * A turn has run, and fallen back on a saved choice, for want of the catalog this client offered
	 * and has not reported: what it offers is no longer waited for but taken as nothing, so that
	 * what the turn did can be told to the room. A report that comes later replaces it as ever.
	 */
	settleWithoutCatalog(): void {
		this.#ranWithoutCatalog = true;
		this.#offered.resolve();
	}

	/**
	 * Settles when what the client offers is no longer pending (`catalogPending`): it reported, a
	 * turn ran without it, or the link ended. Already settled for a client that offered no catalog.
	 */
	get offered(): Promise<void> {
		if (!this.catalogPending) return Promise.resolve();
		return this.#offered.promise;
	}

	/** Whether this link offered `resumable-sessions`. */
	get resumable(): boolean {
		return this.#options.features?.includes(AGENT_FEATURES.resumableSessions) === true;
	}

	/**
	 * Whether what an earlier link of its account kept may still come to it: from attaching until its
	 * client's first message says what it takes back, and while that `resume` is answered. A turn
	 * started meanwhile would run on a session about to move to it or end. A link nothing was kept
	 * for never settles, its first `resume`, an empty one, included.
	 */
	get settling(): boolean {
		return this.#settled !== undefined;
	}

	/** Whether this link offered `turn-handover`: its turns' frames are numbered. */
	get #numbered(): boolean {
		return this.#options.features?.includes(AGENT_FEATURES.turnHandover) === true;
	}

	/** Whether this link holds a session a `resume` names: its client is returning to it. */
	holds(sessions: ClientMessageOf<"resume">["sessions"]): boolean {
		return sessions.some(item => this.#sessions.has(item.session));
	}

	/**
	 * The server is going down. Whatever the link holds is left as a crash would leave it: no
	 * question it asked is withdrawn on the way out, so its Decisions stay open. Its access is not
	 * checked again here: the cut takes its hold for the next process, which checks it when the
	 * client resumes.
	 */
	shutdown(): void {
		this.#stopping = true;
		clearInterval(this.#watch);
		this.#watch = undefined;
		for (let session of this.#sessions.values()) session.shutdown();
	}

	/** Whether the client offers `portable-idle`: it says whether each turn's files are saved. */
	get offersPortable(): boolean {
		return !!this.#options.features?.includes(AGENT_FEATURES.portableIdle);
	}

	/**
	 * Whether the document's Planner may move to another machine and lose nothing: its client offers
	 * `portable-idle`, it is idle (no turn running, no question open), the Planner turn it ran last
	 * was saved (`flushed: true`), and no background job's files are unsaved. A link that has run no
	 * turn yet says no: what an earlier link of the client ran is unknown.
	 */
	get portable(): boolean {
		if (!this.offersPortable || this.busy) return false;
		return this.#lastTurn?.flushed === true && this.#jobsUnsaved.size === 0;
	}

	/**
	 * Whether the client will say whether the Planner turn it ran last is saved, and hasn't yet: it
	 * offers `portable-idle`, it is idle, and that turn has no word yet, or only a report that it is
	 * saved still being checked.
	 */
	get saveWordAwaited(): boolean {
		if (!this.offersPortable || this.busy) return false;
		return !!this.#lastTurn && this.#lastTurn.flushed === undefined;
	}

	/**
	 * Whether a Planner turn, or a background job's, has run on this link: one that has run none has
	 * nothing to save.
	 */
	get ranTurn(): boolean {
		return this.#lastTurn !== undefined || this.#jobsUnsaved.size > 0;
	}

	/**
	 * Whether the client said, or would have, that file changes are only on its machine: it offers
	 * `portable-idle`, and the Planner turn it ran last wasn't `flushed: true`, or a background job's
	 * files aren't known saved. Unknown, and so false, for a client without the feature or a link that
	 * ran no turn.
	 */
	get unsaved(): boolean {
		if (!this.#options.features?.includes(AGENT_FEATURES.portableIdle)) return false;
		let last = this.#lastTurn;
		return !!last && last.flushed !== true || this.#jobsUnsaved.size > 0;
	}

	/** Whether the client waits on the document's members: a question it asked is still open. */
	get waiting(): boolean {
		if (this.#state === "closed" || this.#state === "suspended") return false;
		return this.#inputs.size > 0;
	}

	/**
	 * Whether the client is in the middle of work for the document's members: a reply under way, or
	 * a question still open.
	 */
	get busy(): boolean {
		if (this.#state === "closed" || this.#state === "suspended") return false;
		if (this.#inputs.size > 0 || this.#heldWaits > 0) return true;
		for (let session of this.#sessions.values()) if (session.replying) return true;
		return false;
	}

	/** The AI launch agent session `sessionId` holds now on this link, none a renewal replaced. */
	sessionLaunch(sessionId: string): string | undefined {
		return this.#sessions.get(sessionId)?.launchId;
	}

	/**
	 * Whether `turn` of an agent session on this link still runs, or its files aren't known saved: it
	 * is starting or under way, a question it asked is open, or the client hasn't said its files are
	 * saved (`unsaved`). Any other turn of the session, an earlier or a later one, isn't it.
	 */
	runs(turn: { session: string; turn: string }): boolean {
		if (this.#state !== "closed" && this.#state !== "suspended") {
			let session = this.#sessions.get(turn.session);
			if (session?.turn === turn.turn || session?.startingTurn === turn.turn) return true;
			for (let input of this.#inputs.values()) {
				if (input.session === turn.session && input.turn === turn.turn) return true;
			}
		}
		if (!this.#options.features?.includes(AGENT_FEATURES.portableIdle)) return false;
		let last = this.#lastTurn;
		return last?.turn === turn.turn && last.flushed !== true
			|| this.#jobsUnsaved.get(turn.session) === turn.turn;
	}

	/** Whether a turn is starting on the link: let by its check, and not yet sent nor failed. */
	get turnStarting(): boolean {
		if (this.#state === "closed" || this.#state === "suspended") return false;
		for (let session of this.#sessions.values()) if (session.starting) return true;
		return false;
	}

	/** Opens a Planner session on the client; throws when it cannot. */
	async startSession(sessionId: string, planner: RemotePlanner): Promise<HarnessV1Session> {
		// Its machine went, or isn't back yet: as when no link is attached at all (`attachedTarget`).
		if (this.#state !== "attached") {
			throw new PlannerLinkClosedError("No machine is connected to this document.");
		}
		let taken = this.#sessions.get(sessionId);
		// The session whose turn the client resumed from a hand-over: Chat's Planner takes it as it is,
		// without starting it again.
		if (taken?.adopting) return taken.rebindPlanner(planner);
		if (taken) {
			throw new Error("The remote Planner session is already open.");
		}
		await this.#recheck();
		let attempt = async () => {
			let session = new RemoteSession(sessionId, planner, this.#port);
			this.#sessions.set(sessionId, session);
			try {
				return { session: await session.start() };
			} catch (error) {
				await session.close(true);
				return { error };
			}
		};
		let tried = await attempt();
		// Held on another machine still: again after each wait, until its marker would have cleared.
		// The Planner counts as busy meanwhile, so nothing takes its machine's room for an idle one.
		if (tried.error instanceof SessionHeldError) {
			this.#heldWaits++;
			try {
				for (
					let tries = 0;
					tried.error instanceof SessionHeldError && tries < SESSION_HELD_RETRIES;
					tries++
				) {
					await this.#pause(this.#options.sessionHeldRetryMs ?? SESSION_HELD_RETRY_MS);
					if (this.#stopping) throw new Error("Chopin is restarting.");
					if (this.#state !== "attached") {
						throw new PlannerLinkClosedError("The agent connection is closed.");
					}
					await this.#recheck();
					tried = await attempt();
				}
			} finally {
				this.#heldWaits--;
			}
			if (tried.error instanceof SessionHeldError) {
				throw new Error(`The machine refused the session: ${tried.error.message}`);
			}
		}
		if (tried.session) return tried.session;
		let error = tried.error;
		// When a client refuses `fork` (e.g. parent session evicted), fall back to `start`.
		if (
			planner.forkFrom
			&& this.#state === "attached"
			&& error instanceof Error
			&& error.message.startsWith("The machine refused the session:")
		) {
			planner.forkFrom = undefined;
			planner.forkedNatively = false;
			let fallback = await attempt();
			if (fallback.session) return fallback.session;
			throw fallback.error;
		}
		throw error;
	}

	/** Waits `ms`, or less once the link is no longer attached or the server is going down. */
	async #pause(ms: number): Promise<void> {
		for (
			let until = Date.now() + ms;
			Date.now() < until && this.#state === "attached" && !this.#stopping;
		) {
			await Bun.sleep(Math.min(250, until - Date.now()));
		}
	}

	/**
	 * Closes the link with `access-revoked` and throws when the caller may no longer be the Planner.
	 * A server going down only throws: the cut has taken its holds for the next process, so what it
	 * reads of them says nothing about the caller, and only the next process may refuse it.
	 */
	async #recheck(): Promise<void> {
		if (this.#options.revalidate && !await this.#options.revalidate()) {
			if (this.#stopping) throw new Error("Chopin is restarting.");
			this.#refuse(
				"access-revoked",
				"The connected account can no longer act for this document.",
			);
			throw new Error("The machine can no longer act for this document.");
		}
		if (this.#state !== "attached") {
			throw new PlannerLinkClosedError("The agent connection closed.");
		}
	}

	/**
	 * Checks now, as the five-minute check does, that the caller may still be the Planner, and closes
	 * the link when not: for a login that ended here, rather than at the next check.
	 */
	recheck(): Promise<void> {
		return this.#recheckAttached();
	}

	async #recheckAttached(): Promise<void> {
		try {
			await this.#recheck();
		} catch (error) {
			if (this.#state === "attached" && !this.#stopping) {
				console.error("[agent] access recheck failed:", error);
			}
		}
	}

	receive(raw: unknown): void {
		if (this.#state === "closed" || this.#state === "suspended") return;
		let parsed = parseClientMessage(raw);
		if (!parsed.ok) return this.#violate(parsed.code, parsed.message);
		let message = parsed.message;
		if (this.#state !== "attached") {
			if (this.#state === "waiting" && message.type === "attach") {
				void this.#attach(message);
				return;
			}
			return this.#violate("protocol", "Send attach first, and nothing else until it is answered.");
		}
		if (this.#takeover) return this.#confirm(message);
		this.#accept(message);
	}

	/** Takes `message` as it comes, after the link attached: behind a `resume` under way, if one is. */
	#accept(message: ClientMessage): void {
		if (this.#resuming) return this.#hold(this.#resuming, message);
		this.#admit(message);
	}

	/**
	 * Keeps `message` in `waiting` until what it waits on is decided, within the bounds a `gate` check's
	 * frames keep: past them, the link ends and lets none of them through.
	 */
	#hold(waiting: ClientMessage[], message: ClientMessage): void {
		let bytes = JSON.stringify(message).length;
		if (waiting.length >= GATED_MAX_FRAMES || this.#heldBytes + bytes > GATED_MAX_BYTES) {
			this.#refuse("unavailable", "Too many frames waited while this connection was resumed.");
			return;
		}
		this.#heldBytes += bytes;
		waiting.push(message);
	}

	/**
	 * Whether `gate` lets the caller act now: `"unchecked"` when it couldn't say in time. A link with no
	 * `gate` always may.
	 */
	async #gateAnswer(): Promise<boolean | "unchecked"> {
		if (!this.#options.gate) return true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			// A check storage doesn't answer in time lets nothing through either.
			let late = new Promise<"unchecked">(resolve => {
				timer = setTimeout(
					() => resolve("unchecked"),
					this.#options.gateTimeoutMs ?? GATE_TIMEOUT_MS,
				);
			});
			return await Promise.race([this.#options.gate(), late]);
		} catch (error) {
			console.error("[agent] checking a caller's grant failed:", error);
			return "unchecked";
		} finally {
			clearTimeout(timer);
		}
	}

	/** Ends the link for what `#gateAnswer` said other than yes. */
	#refuseUngated(allowed: false | "unchecked"): void {
		// Nothing acts for a caller whose grant can't be read now: the client connects again.
		if (allowed === "unchecked") {
			this.#refuse("unavailable", "Chopin couldn't check this connection's sign-in.");
		} else {
			this.#refuse("access-revoked", "The connected account can no longer act for this document.");
		}
	}

	/** When a takeover or a resume starting now has kept frames waiting as long as it may. */
	#pendingDeadline(): number {
		return Date.now() + (this.#options.pendingTimeoutMs ?? PENDING_TIMEOUT_MS);
	}

	/** `work`, or `"late"` at `deadline`, when a takeover or resume has kept frames waiting as long as it may. */
	async #within<T>(work: Promise<T>, deadline: number): Promise<T | "late"> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let late = new Promise<"late">(resolve => {
			timer = setTimeout(() => resolve("late"), Math.max(0, deadline - Date.now()));
		});
		try {
			return await Promise.race([work, late]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Dispatches `message`, after a `gate` check when it acts for the caller, and in the order received. */
	#admit(message: ClientMessage): void {
		if (this.#gated) {
			// What waits behind a slow check stays bounded: past it, the link ends and lets nothing through.
			this.#gatedBytes += JSON.stringify(message).length;
			if (this.#gated.length >= GATED_MAX_FRAMES || this.#gatedBytes > GATED_MAX_BYTES) {
				this.#gated = undefined;
				this.#refuse(
					"unavailable",
					"Too many frames waited on a check of this connection's sign-in.",
				);
				return;
			}
			this.#gated.push(message);
			return;
		}
		if (!this.#options.gate || !GATED.has(message.type)) return this.#dispatch(message);
		this.#gated = [message];
		this.#gatedBytes = 0;
		void this.#drainGated();
	}

	async #drainGated(): Promise<void> {
		while (this.#gated?.length) {
			// A link that closed meanwhile, a `detach` among the frames included, takes none of the rest.
			if (this.#state !== "attached") {
				this.#gated = undefined;
				return;
			}
			let next = this.#gated[0]!;
			if (GATED.has(next.type)) {
				let allowed = await this.#gateAnswer();
				if (this.#state !== "attached") {
					this.#gated = undefined;
					return;
				}
				if (allowed !== true) {
					this.#gated = undefined;
					this.#refuseUngated(allowed);
					return;
				}
			}
			this.#gated.shift();
			this.#dispatch(next);
		}
		this.#gated = undefined;
	}

	/**
	 * The first message of a link that attached beside an earlier link of its account still
	 * counting as attached. Only a `resume` naming a session that earlier link holds shows the
	 * client is the one returning, so that link's connection is gone; anything else is a second
	 * client, refused as such.
	 */
	#confirm(message: ClientMessage): void {
		if (this.#queued.length > 0 || this.#confirming) return this.#hold(this.#queued, message);
		this.#confirming = true;
		let takeover = this.#takeover!;
		let names = message.type === "resume" ? message.sessions : undefined;
		let deciding = takeover(names);
		// A takeover decided after the link ended, or after its deadline, takes nothing: what it
		// attached lets go at once.
		void deciding.then(outcome => {
			if (this.#state !== "attached" && outcome.ok) outcome.detach?.();
		}, () => {});
		void this.#within(deciding, this.#pendingDeadline()).then(outcome => {
			this.#confirming = false;
			this.#takeover = undefined;
			if (this.#state !== "attached") return;
			if (outcome === "late") {
				return this.#refuse("unavailable", "Taking back the earlier connection took too long.");
			}
			if (!outcome.ok) return this.#refuse(outcome.code, outcome.message);
			this.#bind(outcome);
			this.#heldBytes = 0;
			this.#admit(message);
			// What came after the first message waits behind its `resume`, as anything sent now would.
			for (let later of this.#queued.splice(0)) this.#accept(later);
		}, error => {
			console.error("[agent] taking over an attachment failed:", error);
			this.#confirming = false;
			this.#takeover = undefined;
			this.#refuse("unavailable", "The document could not be checked.");
		});
	}

	/** Tells the client why it is no longer the Planner, then closes the link. */
	revoke(code: RefusalCode, message: string, withdraw = false): void {
		if (this.#state === "closed" || this.#state === "suspended") return;
		this.#withdrawOnClose = withdraw;
		this.#refuse(code, message);
	}

	/**
	 * Ends the link because the server is restarting. A client that offered `restart-notice` is
	 * told when to expect the new process first. The close is unplanned as far as the client's
	 * work is concerned, so a resumable link keeps its sessions for the client to resume.
	 */
	restart(reconnectWithinMs: number): void {
		if (this.#options.features?.includes(AGENT_FEATURES.restartNotice)) {
			this.#send({ type: "restarting", reconnectWithinMs });
		}
		this.close(LINK_CLOSE.restarting, "server restarting");
	}

	/** Ends the link from the server side. */
	close(code: number, reason: string): void {
		if (this.#state === "closed" || this.#state === "suspended") return;
		// A client the server stopped hearing from has most likely lost its network, and may
		// return; any other reason is the server's or the client's own decision to end. Decided
		// before the socket closes, as its close event may report back at once.
		this.#planned = code !== LINK_CLOSE.unresponsive && code !== LINK_CLOSE.restarting;
		try {
			this.#socket.close(code, reason);
		} finally {
			this.disconnected();
		}
	}

	/**
	 * The socket closed. Normally every open turn ends and nothing waits on this client again. A
	 * link that offered `resumable-sessions` and dropped unexpectedly instead keeps each session
	 * that has a live or paused run or an open question, for its account to resume whenever it
	 * returns, unless the server or the client ended the link itself.
	 */
	disconnected(): void {
		if (this.#state === "closed" || this.#state === "suspended") return;
		// The catalog launch is the link's: it ends with the link, whatever its sessions keep.
		this.#endCatalog();
		let kept = !this.#planned && this.#state === "attached"
				&& this.#options.features?.includes(AGENT_FEATURES.resumableSessions)
			? [...this.#sessions.values()].filter(session => this.#keeps(session, true))
			: [];
		if (kept.length) return this.#suspend(kept);
		let withdraw = this.#withdrawOnClose;
		this.#state = "closed";
		clearInterval(this.#watch);
		this.#forget?.();
		this.#forget = undefined;
		this.#teardown({ withdraw });
	}

	/**
	 * Every session a suspended link kept has been let go, as Stop does one that only waits on a
	 * question: nothing is left for the client to resume, so the link ends and its account holds
	 * the document only as long as any detached account does.
	 */
	#lapsed(): void {
		if (this.#state !== "suspended" || this.#sessions.size > 0) return;
		this.#state = "closed";
		this.#teardown();
		this.#lapse?.();
	}

	/** Ends a suspended link for good: nothing will take back what it kept. */
	terminate(withdraw = false): void {
		if (this.#state !== "suspended") return;
		this.#state = "closed";
		this.#teardown({ withdraw });
	}

	/**
	 * Lets a session this suspended link keeps go once it keeps nothing: no question, no answer owed
	 * and no turn to take back. A link that has ended its suspension leaves the session to whoever
	 * took it.
	 */
	#letGoIdle(id: string): void {
		if (this.#state !== "suspended") return;
		let session = this.#sessions.get(id);
		if (!session || session.heldTurn || this.#waitingOn(id) > 0) return;
		if (this.#outbox.some(owed => owed.session === id)) return;
		session.linkClosed();
		this.#sessions.delete(id);
		this.#lapsed();
	}

	#waitingOn(session: string): number {
		let count = 0;
		for (let input of this.#inputs.values()) if (input.session === session) count++;
		return count;
	}

	/** How many answers of `session` its client has not acknowledged. */
	#owedOn(session: string): number {
		let count = 0;
		for (let owed of this.#unacked.values()) if (owed.session === session) count++;
		return count;
	}

	#suspend(kept: RemoteSession[]): void {
		this.#state = "suspended";
		clearInterval(this.#watch);
		for (let [id, session] of this.#sessions) {
			if (kept.includes(session)) {
				session.suspend();
				continue;
			}
			session.linkClosed();
			this.#sessions.delete(id);
			this.#cancelInputs(id, "silent");
		}
		for (let control of this.#controls.values()) {
			control.reject(new Error("The agent connection closed."));
		}
		this.#controls.clear();
		// An answer written to a link that dropped may never have arrived: it is sent again to the
		// client that returns and still waits on it.
		for (let owed of this.#unacked.values()) {
			if (this.#sessions.has(owed.session)) this.#outbox.push(owed);
			else {
				if (!this.#stopping) owed.unsent?.();
				owed.delivered();
			}
		}
		this.#unacked.clear();
		this.#forget?.(true);
		this.#forget = undefined;
	}

	/**
	 * Ends every session this link still holds and detaches (or, when explicitly withdrawing
	 * for an archived/deleted document, withdraws) its open questions.
	 */
	#teardown({ withdraw = false }: {
		withdraw?: boolean;
	} = {}): void {
		this.#offered.resolve();
		this.#gated = undefined;
		// Nothing waiting behind a takeover or a resume is let through once the link ends.
		this.#queued = [];
		this.#resuming = undefined;
		this.#heldBytes = 0;
		for (let session of this.#sessions.values()) session.linkClosed();
		this.#sessions.clear();
		if (!this.#stopping) {
			for (let input of this.#inputs.values()) {
				if (withdraw) input.controller.abort();
				else {
					input.detached = "silent";
					input.controller.abort(DETACH_WAITER);
				}
			}
		}
		this.#inputs.clear();
		for (let owed of this.#unacked.values()) {
			if (!this.#stopping && !withdraw) owed.unsent?.();
			owed.delivered();
		}
		this.#unacked.clear();
		for (let control of this.#controls.values()) {
			control.reject(new Error("The agent connection closed."));
		}
		this.#controls.clear();
		// The answers waiting for a client that is not coming back can never be delivered.
		for (let { delivered, unsent } of this.#outbox.splice(0)) {
			if (!this.#stopping && !withdraw) unsent?.();
			delivered();
		}
	}

	/** The client is not taking back what an earlier link kept: it ends. */
	#abandon(): void {
		let earlier = this.#claim?.();
		this.#claim = undefined;
		earlier?.terminate();
		if (!this.#resuming) this.#settle();
	}

	/** It no longer settles: its grant hears so, once. */
	#settle(): void {
		let settled = this.#settled;
		this.#settled = undefined;
		settled?.();
	}

	/**
	 * The client resumes: it names the sessions it still holds and the questions each still waits
	 * on. Those sessions, with the questions that are still open or were answered meanwhile, move
	 * to this link; whatever it does not name ends. With `turn-handover` it names the turns it still
	 * runs from a `turn-handover`: each that the process before handed over in a session it resumes,
	 * for this account and machine, is taken back once the document's Chat holds it open, and listed
	 * with the cursor it was left at. A handed-over turn it does not name ends here. Until the answer
	 * is sent, what else the client sends waits; a process that is stopping sends none, so a turn is
	 * never answered as not taken back by a process that could not have taken it.
	 */
	async #resume(message: ClientMessageOf<"resume">): Promise<void> {
		// Nothing is taken back for a caller who may no longer act: what the earlier link kept, and
		// the launches its sessions renew, are the caller's to take only while its grant stands.
		// One deadline for all of it: the checks of the grant and the wait for Chat.
		let deadline = this.#pendingDeadline();
		if (this.#options.gate) {
			let allowed = await this.#within(this.#gateAnswer(), deadline);
			if (this.#stopping || this.#state !== "attached") {
				this.#resuming = undefined;
				return;
			}
			if (allowed === "late") {
				return this.#refuse("unavailable", "The connection couldn't be resumed in time.");
			}
			if (allowed !== true) return this.#refuseUngated(allowed);
		}
		let earlier = this.#claim?.();
		this.#claim = undefined;
		let held = new Map(message.sessions.map(item => [item.session, new Set(item.requests)]));
		let resumed: ServerMessageOf<"resumed">["sessions"] = [];
		let results: Owed[] = [];
		if (earlier) results = earlier.#hand(this, held, resumed);
		let named = new Set((message.turns ?? []).map(item => `${item.session}/${item.turn}`));
		let handed: { session: RemoteSession; turn: HandedTurn }[] = [];
		for (let { session: id } of resumed) {
			let session = this.#sessions.get(id);
			let turn = session?.pendingTurn;
			if (!session || !turn) continue;
			if (this.#numbered && named.has(`${id}/${turn.held.id}`) && this.#identifies(turn)) {
				handed.push({ session, turn });
			} else turn.end("unnamed");
		}
		let turns: NonNullable<ServerMessageOf<"resumed">["turns"]> = [];
		if (handed.length > 0) {
			// Chat holds the turn open before it is taken back, so nothing that waits in its line starts
			// beside it; a turn Chat ended, or that ended meanwhile, is not taken back.
			let opened = await this.#within(
				Promise.all(handed.map(({ turn }) => turn.opened.promise)),
				deadline,
			);
			if (this.#stopping || this.#state !== "attached") {
				this.#resuming = undefined;
				return;
			}
			if (opened === "late") {
				return this.#refuse(
					"unavailable",
					"The connection's turns weren't ready to take back in time.",
				);
			}
			// The grant again, after that wait: the last check before anything is taken back.
			if (this.#options.gate) {
				let still = await this.#within(this.#gateAnswer(), deadline);
				if (this.#stopping || this.#state !== "attached") {
					this.#resuming = undefined;
					return;
				}
				if (still === "late") {
					return this.#refuse("unavailable", "The connection couldn't be resumed in time.");
				}
				if (still !== true) return this.#refuseUngated(still);
			}
			handed.forEach(({ session, turn }, at) => {
				if (!opened[at] || !this.#sessions.has(session.id) || turn.state !== "waiting") return;
				session.adopt(turn);
				turns.push({ session: session.id, turn: turn.held.id, after: turn.held.after });
				// The Planner turn it takes back is the one it ran last, unsaved until its client says; a
				// job's leaves its files unsaved until the job says.
				let taken = plannerTurnOf(session.planner.isolated, turn.held.id);
				if (taken) this.#lastTurn = { session: session.id, turn: taken };
				else this.#jobsUnsaved.set(session.id, turn.held.id);
			});
		}
		this.#send({
			type: "resumed",
			sessions: resumed,
			...(this.#numbered ? { turns } : {}),
		});
		for (let { session, turn } of handed) {
			if (!turns.some(item => item.session === session.id)) continue;
			turn.whenAbandoned(() => session.abandonAdopted());
			turn.whenHandedOn((withinMs, chat) => session.handOnAdopted(withinMs, chat));
			session.resendDecided();
			// Chat goes on with the turn now: it opens this process's harness turn, which takes it.
			turn.adopt();
		}
		// The launch a resumed session held may have ended with its link, or with the process.
		for (let { session } of resumed) this.#sessions.get(session)?.renewAi();
		for (let { result, session, delivered, unsent } of results) {
			this.#answer(result, session, delivered, unsent);
		}
		let waiting = this.#resuming;
		this.#resuming = undefined;
		this.#heldBytes = 0;
		// Ready now: what waited for the document's Planner may go, before the client's next frames.
		this.#settle();
		for (let later of waiting ?? []) this.#admit(later);
	}

	/** Whether a turn the process before handed over is this link's to take back: same account and machine. */
	#identifies(turn: HandedTurn): boolean {
		let identity = this.#options.identity;
		return identity !== undefined && turn.channelId === this.#channelId
			&& identity.userId === turn.userId && identity.machineId === turn.machineId;
	}

	/**
	 * The client asked for the link's catalog grants: they are handed out now and again whenever
	 * the person's credentials change or the launch nears its deadline, until the link ends. A link
	 * whose client did not offer `ai-credentials`, or a server that hands out no launches, is sent
	 * none; asking again changes nothing.
	 */
	#askCatalog(): void {
		let ai = this.#port.ai;
		if (!ai?.catalog || this.#catalogAi || this.#state !== "attached") return;
		this.#catalogAi = {
			unwatch: ai.watch(() => this.#accountsChanged()),
			unstale: ai.stale?.(launchId => this.#catalogRefused(launchId)),
			work: Promise.resolve(),
			handed: false,
			current: false,
			launches: new Set(),
		};
		this.#renewCatalog();
	}

	/**
	 * The person's AI accounts changed: what the client reported was listed through a catalog
	 * launch of the accounts they had, so it no longer counts (`catalog`), and what it offers is
	 * waited for again, until it reports through a launch of the accounts they have now, which is
	 * prepared at once. Whoever shows the catalog is told.
	 */
	#accountsChanged(): void {
		let held = this.#catalogAi;
		if (!held) return;
		let pending = this.catalogPending;
		let counted = this.catalog !== undefined;
		this.#accounts++;
		held.current = false;
		held.launches.clear();
		this.#ranWithoutCatalog = false;
		// A client that lists through launches without naming them may never report again: nothing
		// waits for it.
		if (!pending && this.catalogPending && this.#state === "attached" && !this.outdated) {
			this.#offered = Promise.withResolvers<void>();
		}
		if (counted) this.#options.catalogChanged?.();
		this.#renewCatalog();
	}

	/**
	 * Chopin refused a request on the catalog launch `launchId` as `account-changed`: the person's
	 * connection of one of its providers is no longer the one its grant named, a change this link may
	 * not have heard of (a launch stored before grants named their accounts is never refused so). Taken
	 * as that change, once for the launch the link holds while it is for the accounts as they were
	 * last heard: the launch prepared for them is handed at once, and refusals of a launch the link no
	 * longer holds, or holds while one for a change is prepared, prepare nothing.
	 */
	#catalogRefused(launchId: string): void {
		let held = this.#catalogAi;
		if (!held || held.launchId !== launchId || !held.current) return;
		this.#accountsChanged();
	}

	/** Whether the client lists its models through the catalog launches this link hands it. */
	get #listsThroughLaunches(): boolean {
		return this.#port.ai?.catalog !== undefined
			&& this.#options.features?.includes(AGENT_FEATURES.aiCatalog) === true;
	}

	/**
	 * Whether a report counts for the person's AI accounts as they are now. From a client that lists
	 * its models through the link's catalog launches, only one made through a launch handed for them:
	 * one naming such a launch, where it names them (`catalog-launches`), and otherwise one that
	 * arrives while the latest launch handed is for them, never one before any was handed, which can
	 * only be a list it kept from accounts nobody can name. From any other client, every report.
	 */
	#counts(catalogLaunch: string | undefined): boolean {
		if (!this.#listsThroughLaunches) return true;
		let held = this.#catalogAi;
		if (this.#options.features?.includes(AGENT_FEATURES.catalogLaunches)) {
			return catalogLaunch !== undefined && held?.launches.has(catalogLaunch) === true;
		}
		return held?.handed === true && held.current;
	}

	/**
	 * Prepares the link's catalog launch, and in the same step as it is sent, once the link is
	 * still attached, holds it and ends the one it replaces; a launch the link can no longer take is
	 * ended unsent. Nothing left to give hands the client an empty `providers`. One at a time. One
	 * withheld Copilot because Copilot couldn't be asked is prepared again (`retrying`, see
	 * `#nextCatalog`) until Copilot is given or refused: a retry that gives the same providers, Copilot
	 * still unanswered, ends its launch unsent, and the client keeps the one it holds.
	 */
	#renewCatalog(retrying = false): void {
		let held = this.#catalogAi;
		let ai = this.#port.ai;
		if (!held || !ai?.catalog) return;
		let catalog = ai.catalog.bind(ai);
		held.work = held.work.then(async () => {
			if (this.#catalogAi !== held || this.#state !== "attached") return;
			// The accounts it is prepared for: a change while it is prepared makes another.
			let accounts = this.#accounts;
			let launched: { launchId?: string; grants: AiGrants };
			try {
				launched = await catalog(this.#channelId!, this.#id);
			} catch (error) {
				if (!(error instanceof AiLaunchRefused)) {
					console.error("[agent] a link's catalog launch could not be prepared:", error);
					this.#renewCatalogAt(this.#aiRetryMs);
					return;
				}
				launched = { grants: { providers: [], withheld: error.withheld } };
			}
			if (launched.launchId && !launched.grants.providers.length) {
				ai.end(launched.launchId);
				launched = { grants: { providers: [], withheld: launched.grants.withheld } };
			}
			if (this.#catalogAi !== held || this.#state !== "attached") {
				if (launched.launchId) ai.end(launched.launchId);
				return;
			}
			let providers = given(launched.grants);
			let unanswered = copilotUnanswered(launched.grants.withheld);
			if (
				retrying && unanswered && held.handed && held.current && accounts === this.#accounts
				&& held.providers === providers
			) {
				if (launched.launchId) ai.end(launched.launchId);
				held.retries = (held.retries ?? 0) + 1;
				this.#nextCatalog(held);
				return;
			}
			// Held before it is sent, so the client's first request finds its owner live.
			if (launched.launchId) ai.held?.(launched.launchId, true);
			let catalogLaunch = this.#options.features?.includes(AGENT_FEATURES.catalogLaunches)
				? crypto.randomUUID()
				: undefined;
			if (
				!this.#send({
					type: "ai-catalog",
					ai: launched.grants,
					...(catalogLaunch ? { catalogLaunch } : {}),
				})
			) {
				if (launched.launchId) {
					ai.held?.(launched.launchId, false);
					ai.end(launched.launchId);
				}
				return;
			}
			// A report counts for these accounts only through a launch prepared for them.
			held.handed = true;
			held.current = accounts === this.#accounts;
			if (catalogLaunch && held.current) held.launches.add(catalogLaunch);
			let previous = held.launchId;
			held.launchId = launched.launchId;
			if (previous && previous !== launched.launchId) {
				ai.held?.(previous, false);
				ai.end(previous);
			}
			held.providers = providers;
			held.expiresAt = launched.grants.expiresAt;
			held.unanswered = unanswered;
			held.retries = 0;
			this.#nextCatalog(held);
		}).catch(error =>
			console.error("[agent] a link's catalog launch could not be handed out:", error)
		);
	}

	/**
	 * When the link's catalog launch is prepared next: before the one it holds expires, and sooner,
	 * as a retry, while Copilot is withheld from it because Copilot couldn't be asked, after
	 * `aiRetryMs`, doubling with each retry that found it so, to sixteen times that.
	 */
	#nextCatalog(held: CatalogAi): void {
		let renewal = held.expiresAt === undefined
			? undefined
			: held.expiresAt - AI_RENEW_BEFORE_MS - Date.now();
		let retry = this.#aiRetryMs * 2 ** Math.min(held.retries ?? 0, 4);
		if (held.unanswered && (renewal === undefined || renewal > retry)) {
			this.#renewCatalogAt(retry, true);
		} else if (renewal !== undefined) this.#renewCatalogAt(renewal);
		else clearTimeout(held.renewal);
	}

	#renewCatalogAt(delay: number, retrying = false): void {
		let held = this.#catalogAi;
		if (!held) return;
		clearTimeout(held.renewal);
		held.renewal = setTimeout(
			() => this.#renewCatalog(retrying),
			Math.min(Math.max(delay, 0), 2 ** 31 - 1),
		);
		held.renewal.unref?.();
	}

	/** Ends the link's catalog launch, in force the moment it is asked, and stops renewing it. */
	#endCatalog(): void {
		let held = this.#catalogAi;
		if (!held) return;
		this.#catalogAi = undefined;
		clearTimeout(held.renewal);
		held.unwatch();
		held.unstale?.();
		let ai = this.#port.ai;
		if (held.launchId) {
			ai?.held?.(held.launchId, false);
			ai?.end(held.launchId);
		}
	}

	/** Gives `next` the sessions the client still holds; returns the answers it is still owed. */
	#hand(
		next: AgentLink,
		held: Map<string, Set<string>>,
		resumed: ServerMessageOf<"resumed">["sessions"],
	): Owed[] {
		let owed = this.#outbox;
		this.#outbox = [];
		this.#state = "closed";
		this.#offered.resolve();
		this.#successor = next;
		next.#inputs = this.#inputs;
		next.#inputIds = this.#inputIds;
		let delivered: Owed[] = [];
		for (let [id, session] of this.#sessions) {
			let waiting = held.get(id);
			if (!waiting) {
				session.linkClosed();
				this.#cancelInputs(id, "silent");
				continue;
			}
			let requests: string[] = [];
			for (let [request, input] of this.#inputs) {
				if (input.session !== id) continue;
				if (waiting.has(request)) requests.push(request);
				else {
					input.detached = "silent";
					input.controller.abort(DETACH_WAITER);
					this.#inputs.delete(request);
				}
			}
			for (let answer of owed) {
				if (!waiting.has(answer.result.request)) continue;
				requests.push(answer.result.request);
				delivered.push(answer);
			}
			next.#sessions.set(id, session);
			session.rebind(next.#port);
			resumed.push({ session: id, requests });
		}
		this.#sessions.clear();
		// An answer the client does not wait for, or whose session it no longer holds, is not owed.
		for (let answer of owed) {
			if (delivered.includes(answer)) continue;
			answer.unsent?.();
			answer.delivered();
		}
		return delivered;
	}

	#send(message: ServerMessage): boolean {
		if (this.#successor) return this.#successor.#send(message);
		if (this.#state === "suspended" || this.#state === "closed") return false;
		let encoded = encodeMessage(message);
		if (!encoded) return false;
		this.#socket.send(encoded);
		return true;
	}

	/**
	 * Gives the client an answer, or keeps it for the link that takes this one's sessions. Either
	 * way, `delivered` runs once the client has acknowledged it, or can never, and only then may
	 * its session be let go. A client that did not offer `resumable-sessions` cannot acknowledge,
	 * so for it the answer is delivered once it is sent.
	 */
	#answer(
		result: ServerMessageOf<"input-result">,
		session: string,
		delivered: () => void,
		unsent?: () => void,
	): void {
		if (this.#successor) return this.#successor.#answer(result, session, delivered, unsent);
		if (this.#state === "suspended") {
			this.#outbox.push({ result, session, delivered, ...(unsent ? { unsent } : {}) });
			return;
		}
		let sent = false;
		try {
			sent = this.#send(result);
		} finally {
			if (!sent) unsent?.();
			if (!sent || !this.resumable) delivered();
			else this.#awaitAck({ result, session, delivered, ...(unsent ? { unsent } : {}) });
		}
	}

	#awaitAck(owed: Owed): void {
		this.#unacked.set(owed.result.request, owed);
	}

	#violate(code: ProtocolErrorCode, message: string): void {
		this.#send({ type: "error", code, message });
		this.close(code === "message-too-large" ? LINK_CLOSE.tooLarge : LINK_CLOSE.malformed, code);
	}

	#refuse(code: RefusalCode, message: string): void {
		this.#send({
			type: "refused",
			code,
			message,
			...(code === "unavailable" ? { retry: true } : {}),
		});
		this.close(REFUSAL_CLOSE[code], code);
	}

	async #attach(message: ClientMessageOf<"attach">): Promise<void> {
		this.#state = "attaching";
		if (message.version !== AGENT_VERSION) {
			return this.#refuse(
				"unsupported-version",
				`This Chopin speaks agent connection version ${AGENT_VERSION}, not ${message.version}.`,
			);
		}
		let outcome: AttachOutcome;
		try {
			outcome = await this.#options.attach(message);
		} catch (error) {
			console.error("[agent] attach failed:", error);
			outcome = { ok: false, code: "unavailable", message: "The document could not be checked." };
		}
		if (this.#state !== "attaching") {
			if (outcome.ok) outcome.detach?.();
			return;
		}
		if (!outcome.ok) return this.#refuse(outcome.code, outcome.message);
		this.#channelId = outcome.document.id;
		this.#state = "attached";
		if (outcome.saving?.lastTurn) this.#lastTurn = { ...outcome.saving.lastTurn };
		for (let [session, turn] of Object.entries(outcome.saving?.jobs ?? {})) {
			this.#jobsUnsaved.set(session, turn);
		}
		let features = this.#options.features;
		// A client that runs each turn on its own person's launch is told which person is its own.
		let ai = this.#options.ai;
		let person = this.#options.identity?.userId;
		let payer = this.turnLaunches && ai?.person && person ? ai.person(person) : undefined;
		this.#send({
			type: "attached",
			version: AGENT_VERSION,
			document: outcome.document,
			...(features ? { features } : {}),
			...(payer ? { payer } : {}),
		});
		if (outcome.takeover) {
			this.#takeover = outcome.takeover;
			return;
		}
		this.#bind(outcome);
	}

	/** Makes this link the document's Planner: registered, rechecked, and able to resume. */
	#bind(outcome: Extract<AttachOutcome, { ok: true }>): void {
		let unregister = this.#options.register?.(outcome.document.id, this);
		let detach = outcome.detach;
		this.#lapse = outcome.lapse;
		this.#keepRow = outcome.keep;
		this.#forget = suspended => {
			unregister?.();
			detach?.(suspended);
		};
		// Only a client that offered the feature can take back what an earlier link kept.
		if (outcome.claim && this.#options.features?.includes(AGENT_FEATURES.resumableSessions)) {
			this.#claim = outcome.claim;
			this.#settled = outcome.settled;
		} else {
			outcome.claim?.()?.terminate();
			outcome.settled?.();
		}
		if (this.#stopping) return;
		this.#watch = setInterval(
			() => void this.#recheckAttached(),
			this.#options.revalidateEveryMs ?? REVALIDATE_EVERY_MS,
		);
	}

	#dispatch(message: ClientMessage): void {
		// Resuming is the first thing a client does; anything else means it holds nothing to resume.
		if (message.type !== "resume") {
			this.#resumed = true;
			this.#abandon();
		}
		switch (message.type) {
			case "resume":
				if (!this.#options.features?.includes(AGENT_FEATURES.resumableSessions)) {
					return this.#violate("protocol", "resume needs the resumable-sessions feature.");
				}
				if (this.#resumed) return this.#violate("protocol", "resume must come first, once.");
				if (message.turns !== undefined && !this.#numbered) {
					return this.#violate(
						"protocol",
						"resume names turns only with the turn-handover feature.",
					);
				}
				this.#resumed = true;
				// What the client sends next waits until the resume is answered.
				this.#resuming ??= [];
				return void this.#resume(message).catch(error => {
					console.error("[agent] resuming a link failed:", error);
					this.#resuming = undefined;
					this.#refuse("unavailable", "The connection could not be resumed.");
				});
			case "capabilities": {
				if (!this.#options.features?.includes(AGENT_FEATURES.capabilityCatalog)) {
					return this.#violate("protocol", "capabilities needs the capability-catalog feature.");
				}
				if (
					message.catalogLaunch !== undefined
					&& !this.#options.features.includes(AGENT_FEATURES.catalogLaunches)
				) {
					return this.#violate("protocol", "catalogLaunch needs the catalog-launches feature.");
				}
				// A report of other accounts than the person's now, or one that names no launch from a
				// client that names them, is not what the client offers them: it changes nothing.
				if (!this.#counts(message.catalogLaunch)) return;
				// What nobody can ask for (a model with no id, an empty level) is left out here, once,
				// so every reader of the catalog sees only what can be chosen; the rest and the link stay.
				let { catalog, skipped } = usableCatalog(message.catalog);
				if (skipped.length > 0) {
					console.warn(
						`[agent] ${this.#channelId} reported catalog entries Chopin cannot offer; skipped:`,
						skipped.join("; "),
					);
				}
				this.#catalog = catalog;
				this.#catalogAccounts = this.#accounts;
				this.#offered.resolve();
				this.#options.catalogChanged?.();
				return;
			}
			case "ai-catalog":
				if (!this.#options.features?.includes(AGENT_FEATURES.aiCatalog)) {
					return this.#violate("protocol", "ai-catalog needs the ai-catalog feature.");
				}
				return this.#askCatalog();
			case "attach":
				return this.#violate("protocol", "This link is already attached.");
			case "detach":
				return this.close(LINK_CLOSE.detached, "detached");
			case "started":
			case "start-failed":
				return this.#sessions.get(message.session)?.acknowledge(message);
			case "tools":
			case "part":
			case "host-tool-call":
			case "turn-end": {
				// With `turn-handover` every frame of a turn is numbered, and without it none is.
				if (this.#numbered !== (message.seq !== undefined)) {
					return this.#violate(
						"protocol",
						this.#numbered
							? `${message.type} needs seq with the turn-handover feature.`
							: "seq needs the turn-handover feature.",
					);
				}
				let session = this.#sessions.get(message.session);
				if (session) return session.receive(message);
				if (message.type !== "host-tool-call") return;
				this.#send({
					type: "host-tool-result",
					session: message.session,
					turn: message.turn,
					toolCallId: message.toolCallId,
					output: hostError("The session has ended."),
					isError: true,
				});
				return;
			}
			case "control-result": {
				let control = this.#controls.get(message.request);
				this.#controls.delete(message.request);
				if (message.ok) control?.resolve();
				else control?.reject(steerRefusal(message, this.#options.features));
				return;
			}
			case "input-request":
				return void this.#input(message);
			case "input-cancel":
				return this.#inputs.get(message.request)?.controller.abort();
			case "flushed": {
				// From a client that didn't offer the feature it says nothing, and the link goes on.
				if (!this.#options.features?.includes(AGENT_FEATURES.portableIdle)) return;
				// Only of the Planner turn it ran last (sent, taken back, or recorded so where it runs), or
				// of the turn a background job's session ran last, the later word replacing the earlier;
				// one of an older turn says nothing of it.
				let last = this.#lastTurn;
				if (
					last?.turn === message.turn
					&& (last.session === undefined || last.session === message.session)
				) {
					if (this.#options.snapshotFlushed) {
						// Until its check settles, a report that the turn is saved is no word yet (`saveWordAwaited`):
						// what waits for it goes on waiting, and the turn isn't known saved (`portable`).
						let pending: { session?: string; turn: PlannerTurnId; flushed?: boolean } = {
							session: message.session,
							turn: last.turn,
							...(message.flushed ? {} : { flushed: false }),
						};
						this.#lastTurn = pending;
						void this.#options.snapshotFlushed(message, false).then(saved => {
							if (this.#lastTurn === pending) pending.flushed = saved;
						}).catch(error => {
							if (this.#lastTurn === pending) pending.flushed = false;
							console.error("[agent] checkpoint could not be recorded", error);
						});
					} else {
						this.#lastTurn = { ...last, session: message.session, flushed: message.flushed };
						this.#options.flushed?.(last.turn, message.flushed, message.omitted);
					}
				} else if (this.#jobsUnsaved.get(message.session) === message.turn) {
					if (this.#options.snapshotFlushed) {
						void this.#options.snapshotFlushed(message, true).then(saved => {
							if (saved && this.#jobsUnsaved.get(message.session) === message.turn) {
								this.#jobsUnsaved.delete(message.session);
							}
						}).catch(error => console.error("[agent] job checkpoint could not be recorded", error));
					} else {
						if (message.flushed) this.#jobsUnsaved.delete(message.session);
						this.#options.jobFlushed?.(message.session, message.turn, message.flushed);
					}
				} else if (
					this.#options.snapshotFlushed && message.flushed && message.generation !== undefined
				) {
					void this.#options.snapshotFlushed(message, false, true)
						.catch(error => console.error("[agent] late checkpoint could not be recorded", error));
				} else return;
				if (!message.flushed) {
					console.info(
						`[agent] ${this.#channelId} kept ${message.omitted?.length ?? 0} things of its last `
							+ "turn on its machine only, so its Planner stays there",
					);
				}
				return;
			}
			case "input-received": {
				if (!this.resumable) {
					return this.#violate("protocol", "input-received needs the resumable-sessions feature.");
				}
				let owed = this.#unacked.get(message.request);
				if (!owed) return;
				this.#unacked.delete(message.request);
				owed.delivered();
				return;
			}
		}
	}

	/** A person's message for a running turn, answered by the client's `control-result`. */
	async #steer(session: string, turn: string, prompt: string): Promise<void> {
		let request = crypto.randomUUID();
		let pending = Promise.withResolvers<void>();
		this.#controls.set(request, pending);
		if (!this.#send({ type: "steer", request, session, turn, prompt })) {
			this.#controls.delete(request);
			throw new Error("The agent connection is closed.");
		}
		try {
			await within(
				pending.promise,
				this.#port.timeoutMs,
				"The machine did not answer a message sent to its turn.",
			);
		} finally {
			this.#controls.delete(request);
		}
	}

	async #input(message: ClientMessageOf<"input-request">): Promise<void> {
		let delivered: () => void = NO_DELIVERY;
		let unsent: (() => void) | undefined;
		let reply = (
			status: ServerMessageOf<"input-result">["status"],
			value?: unknown,
			text?: string,
		) =>
			this.#answer(
				{
					type: "input-result",
					request: message.request,
					status,
					...(value === undefined ? {} : { value: value as never }),
					...(text === undefined ? {} : { message: text }),
				},
				message.session,
				delivered,
				status === "answered" ? unsent : undefined,
			);
		if (this.#inputs.has(message.request) || this.#inputIds.has(message.request)) {
			return this.#violate("protocol", `Input request ${message.request} was repeated.`);
		}
		this.#inputIds.add(message.request);
		if (this.#inputIds.size > REMEMBERED_INPUTS) {
			this.#inputIds.delete(this.#inputIds.values().next().value!);
		}
		let session = this.#sessions.get(message.session);
		let humanInput = session?.planner.humanInput;
		if (!session || !humanInput) {
			return void reply("failed", undefined, "Decisions are not available to this session.");
		}
		if (session.withdrawing) {
			return void reply("cancelled", withdrawnValue(message.input.method));
		}
		if (this.#inputs.size >= MAX_OPEN_INPUTS) {
			return void reply("failed", undefined, "Too many questions are already open.");
		}
		let controller = new AbortController();
		// The session outlives the question until its answer reaches the client: an answer given
		// to a session with nothing else to keep it would otherwise find it already let go.
		delivered = session.planner.holdInput?.() ?? delivered;
		let asking = session.turn;
		let open: OpenInput = {
			session: message.session,
			...(asking ? { turn: asking } : {}),
			controller,
			method: message.input.method,
			decisions: [],
		};
		unsent = once(() => {
			if (open.decisions.length > 0) session.planner.unsentDecisions?.(open.decisions);
		});
		this.#inputs.set(message.request, open);
		let status: HumanInputStatus = "cancelled";
		let host = humanInput(outcome => {
			status = outcome;
		});
		let answeredOnDetach: string[] = [];
		let options = {
			signal: controller.signal,
			requestId: message.request,
			sessionId: message.session,
			asked: (decisions: string[]) => {
				open.decisions = decisions;
			},
			answered: (decisions: string[]) => {
				answeredOnDetach = decisions;
			},
			...(message.block ? { block: message.block } : {}),
		};
		let input = message.input;
		try {
			let value = input.method === "questionnaire"
				? await host.questionnaire(input.params, options)
				: input.method === "confirm"
				? await host.confirm(input.title, input.message, options)
				: input.method === "select"
				? await host.select(input.title, input.choices, options)
				: input.method === "input"
				? await host.input(input.title, input.placeholder, options)
				: await host.editor(input.title, input.initial, options);
			if (open.detached === "silent") {
				if (answeredOnDetach.length > 0) session.planner.unsentDecisions?.(answeredOnDetach);
				delivered();
				return;
			}
			if (open.detached === "notify") {
				if (answeredOnDetach.length > 0) session.planner.unsentDecisions?.(answeredOnDetach);
				this.#send({
					type: "input-result",
					request: message.request,
					status: "cancelled",
					value: (value ?? null) as never,
				});
				delivered();
				return;
			}
			reply(controller.signal.aborted ? "cancelled" : status, value ?? null);
		} catch (error) {
			reply("failed", undefined, error instanceof Error ? error.message : String(error));
		} finally {
			this.#inputs.delete(message.request);
		}
	}

	#cancelInputs(session: string, mode: "withdraw" | "silent" | "notify" = "silent"): void {
		for (let [request, input] of this.#inputs) {
			if (input.session !== session) continue;
			if (!this.#stopping) {
				if (mode === "withdraw") input.controller.abort();
				else {
					input.detached = mode;
					input.controller.abort(DETACH_WAITER);
				}
			}
			this.#inputs.delete(request);
		}
	}
}

/**
 * What a refused `steer` fails with: `SteerUnsent`, that nothing of it reached the turn, only from a
 * link that took `steer-unsent`. Any other link may have given it to the turn, whatever it says.
 */
export function steerRefusal(
	message: { message?: string; unsent?: true },
	features: readonly string[] | undefined,
): Error {
	return message.unsent && features?.includes(AGENT_FEATURES.steerUnsent)
		? new SteerUnsent(message.message)
		: new Error(message.message ?? "The machine refused.");
}
