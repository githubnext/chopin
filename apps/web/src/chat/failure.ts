/**
 * What the failure banner says and offers, as plain decisions.
 *
 * Two things feed it: a Planner turn that ended without finishing its reply (the server's system
 * notice carries a structured `turnFailure`), and a refused room message. Both are the one failure
 * family of `ErrorState`. A reply cut off as its machine's connection dropped is the connection's to
 * tell while the machine is away (`connection-phase.ts`), so one cause never shows two banners; once
 * the machine is back, it is a failed reply its sender may ask again.
 * The words are a machine's and a person's own, none of Chopin's terms (`status-copy.test.tsx`).
 */

import { AI_ACCOUNTS_PATH } from "@chopin/protocol/ai-credentials";
import { clockTime } from "@chopin/protocol/provider-wait";

import type { Chat } from "@chopin/protocol";
import type { PlannerPlace } from "./model-picker-state";
import type { SendFailure } from "./references";

export type FailureKind = Chat.TurnFailure["kind"] | "send";

export type FailureView = {
	kind: FailureKind;
	title: string;
	/** The machine's or server's own words, exactly as reported. */
	detail?: string;
	link?: { label: string; href: string };
	/** Whether sending the same turn again can help. */
	retry: boolean;
	/**
	 * Until when the model's provider asked to wait, while that wait lasts: the same turn fails
	 * again before then, so Retry waits for it, and `detail` says when on the reader's clock.
	 */
	retryAt?: number;
};

const TITLE: Record<Chat.TurnFailure["kind"], string> = {
	error: "Couldn't finish the reply.",
	refused: "The reply stopped: it needed something it isn't allowed to use.",
	tool: "The reply stopped: a tool it needed isn't available.",
	"timed-out": "The reply took too long.",
	unreachable: "Couldn't reach this session's machine to reply.",
	dropped: "The reply stopped because this session's machine disconnected.",
};

/** A message that waited for its session's machine, which didn't start: no reply began. */
const MACHINE_DIDNT_START = "This session's machine didn't start, so the message wasn't answered.";

/** Whether sending the same turn again can help: not for one that was refused, which would be again. */
const RETRYABLE: Record<Chat.TurnFailure["kind"], boolean> = {
	error: true,
	refused: false,
	tool: true,
	"timed-out": true,
	unreachable: true,
	dropped: true,
};

/**
 * What the banner says of `failure` and offers. A reply cut off as its machine's connection dropped
 * says nothing until the machine is back (`machineBack`: its Planner attached again), as the
 * connection tells it until then.
 */
export function failureView(
	failure: Chat.TurnFailure,
	now = Date.now(),
	machineBack = false,
): FailureView | undefined {
	if (failure.kind === "dropped" && !machineBack) return undefined;
	let waiting = failure.retryAt !== undefined && now < failure.retryAt
		? failure.retryAt
		: undefined;
	let wait = waiting === undefined ? undefined : `Try again at ${clockTime(waiting, now)}.`;
	let detail = [failure.detail, wait].filter(Boolean).join(" ");
	return {
		kind: failure.kind,
		title: failure.code === "machine-didnt-start" ? MACHINE_DIDNT_START : TITLE[failure.kind],
		...(detail ? { detail } : {}),
		retry: RETRYABLE[failure.kind],
		...(waiting !== undefined ? { retryAt: waiting } : {}),
	};
}

/** When the latest failed reply's wait on its model's provider ends, which the banner waits for. */
export function failureWait(entries: readonly Chat.Entry[]): number | undefined {
	return entries.findLast(entry => entry.turnFailure)?.turnFailure?.retryAt;
}

/** Where a refusal for want of an AI account sends the person to add one. */
export const AI_ACCOUNTS_LINK = { label: "Open AI accounts", href: AI_ACCOUNTS_PATH };

/**
 * The refused room message, in the server's words. Where no machine took it, or the person has no
 * AI account chopin can use, sending it again cannot help, so the action that can is offered
 * instead: where to look at the runners, or at their AI accounts.
 */
export function sendFailureView(
	failure: Pick<SendFailure, "text">,
	code: string | undefined,
): FailureView {
	return {
		kind: "send",
		title: failure.text,
		retry: code !== "planner-not-attached"
			&& code !== "planner-busy"
			&& code !== "planner-starting"
			&& code !== "queue-full"
			&& code !== "no-ai-account",
		...(code === "planner-not-attached"
			? { link: { label: "Open runners", href: "/runners" } }
			: code === "no-ai-account"
			? { link: AI_ACCOUNTS_LINK }
			: {}),
	};
}

export type FailureBanner = FailureView & {
	/** The failed turn's notice in the transcript, which the banner stands in for. */
	entry: string;
	/** The message whose turn failed, which Retry runs again; set wherever `retry` is. */
	request?: string;
};

/**
 * The failed reply the banner tells now: the latest failed turn, until anyone says something
 * after it (a member or the agent has moved on) or a reply is running (a new turn). A system
 * notice after it, such as a pause, does not end it. `retry` is also false unless this person
 * asked for the reply that failed, in a message that was sent to the Planner: nobody runs
 * another's message again. Who asked is their account, as the server tells each account's own
 * browsers (`yours`); a server that tells none is read by the login. Retry runs that message's turn again (`chat:retry`); it sends nothing new.
 * While the wait its model's provider asked for lasts (`retryAt`), Retry is there but held. A reply
 * cut off as its machine's connection dropped is told only once the document's Planner is attached
 * again (`place`, where the room last said it is).
 */
export function failureBanner(
	entries: readonly Chat.Entry[],
	turn: Chat.Turn | undefined,
	handle: string,
	now = Date.now(),
	place?: PlannerPlace,
	yours?: ReadonlySet<string>,
): FailureBanner | undefined {
	let machineBack = place === "attached";
	if (turn) return undefined;
	for (let index = entries.length - 1; index >= 0; index--) {
		let entry = entries[index]!;
		if (entry.turnFailure) {
			let view = failureView(entry.turnFailure, now, machineBack);
			if (!view) return undefined;
			let asked = entry.turnFailure.request
				? entries.find(candidate => candidate.id === entry.turnFailure!.request)
				: undefined;
			let mine = !!asked && asked.author.kind === "member" && asked.to === "planner"
				&& (yours ? yours.has(asked.id) : asked.author.handle === handle);
			return {
				...view,
				retry: view.retry && mine,
				entry: entry.id,
				...(view.retry && mine ? { request: asked!.id } : {}),
				// Where chopin had no AI account to start on, the one who asked is pointed to theirs.
				...(entry.turnFailure.code === "no-ai-account" && mine ? { link: AI_ACCOUNTS_LINK } : {}),
			};
		}
		if (entry.author.kind !== "system") return undefined;
	}
	return undefined;
}

/** A Retry the server refused, in its words, with the refusal's code where it gave one. */
export type RetryRefusal = { text: string; code?: string };

export function retryRefusal(error: { message: string; code?: string | undefined }): RetryRefusal {
	return { text: error.message, ...(error.code ? { code: error.code } : {}) };
}

/**
 * The failure banner once its Retry was refused: the failed reply still stands, with the server's
 * words for why it could not run again. Where the person has no AI account chopin can use, the
 * banner points to AI accounts, and Retry stays for once they have added one.
 */
export function refusedRetryView(
	failed: FailureBanner,
	refusal: RetryRefusal | undefined,
): FailureBanner {
	if (!refusal) return failed;
	return {
		...failed,
		detail: refusal.text,
		...(refusal.code === "no-ai-account" ? { link: AI_ACCOUNTS_LINK } : {}),
	};
}

/** The transcript without the failed reply's own line, which the banner tells instead. */
export function withoutFailure<T extends { id: string }>(
	entries: T[],
	entry: string | undefined,
): T[] {
	return entry === undefined ? entries : entries.filter(item => item.id !== entry);
}
