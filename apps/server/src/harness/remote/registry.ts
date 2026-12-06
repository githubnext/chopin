import type { FullPlanner } from "../atomic/full";
import type { HumanInput, HumanInputStatus } from "../atomic/human-input";
import type { JsonValue, PlannerHeldTurn } from "../../storage/model";
import type { AgentLink, RebuiltDocument } from "./link";
import type { Payer } from "../../ai/payer";
import type { ConversationPlan } from "@chopin/protocol";

/** A worker session's job (`openWorkerSession`). */
export type WorkerKind =
	| "document-summary"
	| "research-brief"
	| "research-workspace"
	| "version-summary";

/**
 * What a remote Planner session is, for the log: the document's Chat, a thread of it, an answer to a
 * reader's reaction, a background job of Chat (`job:` its kind), a worker (`worker:` its job), or a
 * session a restart rebuilt, which no turn of this process opened.
 */
export type RemoteSessionKind =
	| "chat"
	| "thread"
	| "reaction"
	| "rebuilt"
	| `job:${ConversationPlan.JobKind}`
	| "worker"
	| `worker:${WorkerKind}`;

/** What Chopin keeps for one Planner session whose model runs in an attached client. */
export type RemotePlanner =
	& Pick<FullPlanner, "activeTools" | "toolReport">
	& {
		channelId: string;
		/** A background job's session: the client may offer only Chopin's tools and ask nothing. */
		isolated: boolean;
		/** What the session is, for the log (`RemoteSessionKind`). */
		kind?: RemoteSessionKind;
		/** Decisions for one client input request; absent for an isolated session. */
		humanInput?: (report: (status: HumanInputStatus) => void) => HumanInput;
		/**
		 * Keeps the session while a client request has no result at its client: call the returned
		 * function once the result has been sent, or can never be. A session let go before that
		 * would turn an answer into a cancellation.
		 */
		holdInput?: () => () => void;
		/**
		 * Decisions answered whose answer could not be delivered directly to the asking client
		 * (for example because the link detached or abandoned before acknowledgement).
		 */
		unsentDecisions?: (decisions: string[]) => void;
		/** Explicitly withdraws open questions held by this session (as when a person clicks Stop). */
		withdrawInputs?: () => void;
		/**
		 * The client's link dropped unexpectedly and the session waits for it to resume: nothing
		 * it holds has ended, but nothing can reach it either.
		 */
		suspended?: boolean;
		/** The server is going down: its links closing says nothing about the client. */
		stopping?: boolean;
		/**
		 * Stops the server's host tools for the next turn. That turn aborts it when it
		 * ends without its caller stopping it, so a host tool still running, such as an
		 * open Decision, ends with the turn instead of holding it open.
		 */
		hostTools?: AbortController;
		/** The Chat message the next turn answers, taken by that turn like `hostTools`. */
		turnMessage?: { id: string; retry?: true };
		/**
		 * Who the turn starting now was caused by, read as the session starts and as each of its turns
		 * starts: a session's AI launch is that person's, prepared again for each turn another person
		 * caused. None means nobody caused it, and on a link that hands out launches it runs no model.
		 */
		payer?: () => Payer | undefined;
		/**
		 * What the session opens on, as its first turn would run it: the document's chosen model and
		 * thinking level checked against the client's catalog, and the operator's `MODEL` where no
		 * model was chosen. A client that offered `session-choice` is told them in `start` or `fork`.
		 */
		choice?: { model?: string; thinkingLevel?: string };
		/** Parent session and turn to branch from when starting a thread session. */
		forkFrom?: { session: string; turn?: string };
		/** Set `true` when the client accepted `fork` over `session-forks`. */
		forkedNatively?: boolean;
		/** Reports `{ session, turn }` as each remote turn starts, so a thread can fork from it. */
		onRemoteTurn?: (point: { session: string; turn: string }) => void;
		/** Hears that the client has a turn, as it sends its first frame (`PlannerChannel.sent`). */
		sent?: () => void;
		/**
		 * A session a restart rebuilt, which no turn of this process opened: how what its client
		 * reports and asks reaches the document.
		 */
		rebuilt?: RebuiltDocument;
		/**
		 * Set by the session for a client that offered `turn-handover`: hands its running turn to the
		 * next process instead of ending it, calling `before` just before the turn ends here. Undefined
		 * when it could not, and the turn is then cut as before.
		 */
		handOver?: (withinMs: number, before: () => void) => Promise<PlannerHeldTurn | undefined>;
		/** Set by the session: what Chat needs to go on with the turn it handed over. */
		handedChat?: (chat: JsonValue) => void;
		/**
		 * Set by Chat for the turn it runs: what it needs to take the remote turn `turn` back from its
		 * first frame after this process is killed, read as the turn starts and as what it keeps
		 * changes. Undefined where the turn may not be handed on, which is then not armed
		 * (`turn-reattach`).
		 */
		armedChat?: (turn: string) => JsonValue | undefined;
		/**
		 * Set by the session: the turn it handed over cannot be kept for the next process, so its
		 * client is told to abort it.
		 */
		abandonHandOver?: () => void;
		/**
		 * Set by the session: Chat saved the end of the armed turn its client ended, so the hold row
		 * lets the turn go and its client may forget it (`turn-applied`).
		 */
		endSaved?: () => void;
	};

let planners = new Map<string, RemotePlanner>();
let links = new Map<string, AgentLink>();

export function registerRemotePlanner(sessionId: string, planner: RemotePlanner): () => void {
	if (planners.has(sessionId)) throw new Error("Remote Planner session is already registered");
	planners.set(sessionId, planner);
	return () => {
		if (planners.get(sessionId) === planner) planners.delete(sessionId);
	};
}

export function remotePlanner(sessionId: string): RemotePlanner | undefined {
	return planners.get(sessionId);
}

/** Records the link attached as a document's Planner; `PlannerAttachments` admits one per document. */
export function attachLink(channelId: string, link: AgentLink): () => void {
	links.set(channelId, link);
	return () => {
		if (links.get(channelId) === link) links.delete(channelId);
	};
}

export function attachedLink(channelId: string): AgentLink | undefined {
	return links.get(channelId);
}
