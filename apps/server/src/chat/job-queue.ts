import { ulid } from "@chopin/dialect";
import { chopinWords } from "@chopin/protocol/agent-failure";
import type { ClassifiedReason } from "@chopin/protocol/agent-failure";
import type { Chat as Wire, ConversationPlan } from "@chopin/protocol";
import type { Server } from "bun";
import type { SocketData } from "../wire";
import type { JobOutcome } from "../conversation-plan/jobs";
import type { Announcer } from "./notices";
import type { Payer } from "../ai/payer";
import type { Chat, Room, Waiting } from "./service";

/** Why a job that was waiting or running ends when its document closes. */
export const DOCUMENT_CLOSED = chopinWords("The document closed.");

/** Why a job ends when its turn could not be saved. */
export const SAVE_FAILED = chopinWords("The Planner turn could not be saved.");

export type JobTurn = {
	job: ConversationPlan.Job;
	prompt: string;
	done: (outcome: JobOutcome) => void;
	settled?: boolean;
	/** A person's message cut its turn short; it runs again unless its own tool already wrote. */
	preempted?: true;
	/** What its own tool recorded before its turn was cut short. */
	output?: string;
	/**
	 * Whose action set the job off (whose message, Save or Retry), whose AI accounts its turn runs on.
	 * A follow-up job's is the person who answered its decision, found as its turn starts.
	 */
	payer?: Payer;
};

export function finishJob(turn: JobTurn, outcome: JobOutcome): void {
	if (turn.settled) return;
	turn.settled = true;
	turn.done(outcome);
}

export function safeProjection<Args extends unknown[]>(project: (...args: Args) => void) {
	return (...args: Args): void => {
		try {
			project(...args);
		} catch (error) {
			console.error("[chat] could not broadcast background job state:", error);
		}
	};
}

export function createJobQueue({ state, announce, startRun, shut, lineAhead, MAX_QUEUE }: {
	MAX_QUEUE: number;
	/** Whether a message waits in line that may start now: a job waits behind it. */
	lineAhead: (chat: Chat) => boolean;
	/**
	 * Closes the Chat, telling whoever waits on a turn it would have started that it will not, and
	 * returns the transcript's notes of instructions it let go of unread.
	 */
	shut: (chat: Chat) => Wire.Entry[];
	state: (chat: Chat, server: Server<SocketData>, room: string) => void;
	announce: (server: Server<SocketData>, room: string, entry: Wire.Entry) => void;
	startRun: (
		context: Room,
		handle: string,
		text: string,
		about: undefined,
		claimantSessionId: string | undefined,
		reserved?: boolean,
		member?: never,
		references?: [],
		jobTurn?: JobTurn,
	) => void;
}) {
	function cancelQueuedJobs(context: Announcer, reason: ClassifiedReason): number {
		let { chat } = context;
		let retained: Waiting[] = [];
		let cancelled = 0;
		for (let waiting of chat.waiting) {
			if (!waiting.job) {
				retained.push(waiting);
				continue;
			}
			cancelled++;
			finishJob(waiting.job, { status: "failed", reason });
		}
		if (chat.handoffJob && !chat.handoffJob.settled) {
			cancelled++;
			finishJob(chat.handoffJob, { status: "failed", reason });
		}
		if (cancelled > 0) chat.waiting = retained;
		return cancelled;
	}

	function stopAfterPersistenceFailure(chat: Chat, server: Server<SocketData>, room: string): void {
		for (let note of shut(chat)) announce(server, room, note);
		chat.busy = false;
		chat.turn = undefined;
		chat.acting = undefined;
		chat.actingChannel = undefined;
		let waiting = chat.waiting;
		chat.waiting = [];
		for (let item of waiting) {
			// A queued comment turn will never run; its thread must stop showing work.
			if (item.ended) {
				void Promise.resolve()
					.then(() => item.ended?.({ status: "failed" }))
					.catch(err => console.error("[chat] a dropped turn's end could not be recorded:", err));
			}
			if (item.job) {
				finishJob(item.job, {
					status: "failed",
					reason: SAVE_FAILED,
				});
			}
		}
		state(chat, server, room);
	}

	function job(
		context: Room,
		value: ConversationPlan.Job,
		prompt: string,
		claimantSessionId: string | undefined,
		signal?: AbortSignal,
		payer?: Payer,
	): Promise<JobOutcome> {
		let { chat, config } = context;
		if (!config.agent) {
			return Promise.resolve({
				status: "skipped",
				reason: chopinWords("The Planner is off (AGENT=off)."),
			});
		}
		if (chat.closed) {
			return Promise.resolve({ status: "failed", reason: DOCUMENT_CLOSED });
		}
		let cancelled = {
			status: "failed" as const,
			reason: chopinWords("The Planner job was cancelled."),
		};
		if (signal?.aborted) return Promise.resolve(cancelled);
		let { promise, resolve } = Promise.withResolvers<JobOutcome>();
		let turn: JobTurn = {
			job: value,
			prompt,
			...(payer ? { payer } : {}),
			done: outcome => {
				signal?.removeEventListener("abort", cancel);
				resolve(outcome);
			},
		};
		function cancel() {
			if (turn.settled) return;
			if (chat.job === value) {
				chat.interruption = cancelled.reason;
				chat.job = undefined;
				chat.jobOutput = undefined;
				chat.turnController?.abort();
				return;
			}
			chat.waiting = chat.waiting.filter(item => item.job !== turn);
			finishJob(turn, cancelled);
		}
		signal?.addEventListener("abort", cancel, { once: true });
		// Messages waiting in line for the Chat go first, even while nothing runs.
		if (
			chat.busy || chat.starting || lineAhead(chat) || chat.lining
			|| chat.givingCount
		) {
			if (chat.waiting.length >= MAX_QUEUE) {
				finishJob(turn, {
					status: value.kind === "decision-followup" ? "deferred" : "skipped",
					reason: chopinWords("The Planner queue is full."),
				});
				return promise;
			}
			chat.waiting.push({
				id: ulid(),
				handle: "chopin",
				text: "(background job)",
				sessionId: claimantSessionId,
				job: turn,
			});
		} else {
			startRun(context, "chopin", prompt, undefined, claimantSessionId, false, undefined, [], turn);
		}
		return promise;
	}

	return { job, cancelQueuedJobs, stopAfterPersistenceFailure };
}
