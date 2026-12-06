/**
 * What Chat keeps of a Planner turn its process handed to the next one (`turn-handover`), for the
 * next process to go on with it in the same entries, or to end it saying what its writes came to.
 * Ids and small values only: the words of its reply are read back from the transcript, which the
 * guard says is the one this was written beside.
 */

import { createHash } from "node:crypto";

import type { Payer } from "../ai/payer";
import type { Chat as Wire } from "@chopin/protocol";
import type { Focus } from "./address";

export type HandedChat = {
	turn: Wire.Turn;
	writing?: string;
	tooling?: string;
	/** The harness's text part ids and the entries they write into. */
	messageIds: [string, string][];
	/** The calls and the entries their rows are filed in. */
	toolEntries: [string, string][];
	/** The person's message the turn answers, when one began it. */
	request?: { entryId: string; userId: string; claimantSessionId?: string; focus?: Focus };
	answering?: string;
	/** Who caused the turn, whose AI accounts it goes on running on in the next process. */
	payer?: Payer;
	captured: string[];
	/**
	 * The messages given to the turn that it took (`givenTaken`), by id, as Chat knew when this was
	 * written. One still marked given that is not here may never have reached the turn.
	 */
	given?: string[];
	/** The entries the turn wrote, by id. */
	entries: string[];
	/** What those entries held when the process that handed the turn over committed them (`guard`). */
	guard: string;
	/**
	 * Kept as the turn ran (`turn-reattach`), not handed over: its client sends every frame again, so
	 * the process that takes it back writes its reply again in new entries, in place of those the
	 * process that was killed wrote. Those are the agent's entries after `afterSeq`, the sequence the
	 * transcript had given out when the turn was sent. `documentChat` says it is a turn of the
	 * document's own Chat, as every turn armed now is: an earlier release armed a thread's turns too,
	 * which only the thread could take back.
	 */
	rebuild?: { afterSeq: number; documentChat?: true };
};

/**
 * What a turn's entries hold, as a digest: their words, and each call's state and report count.
 * A transcript that did not commit what the process handing over had shows a different one, so the
 * next process never goes on from a reply with a hole in it.
 */
export function guard(entries: readonly Wire.Entry[], ids: readonly string[]): string {
	let wanted = new Set(ids);
	let shown = entries.filter(entry => wanted.has(entry.id)).map(entry => [
		entry.id,
		entry.text,
		(entry.tools ?? []).map(
			tool => [tool.id, tool.name, tool.status, tool.rev ?? 0, tool.result ?? ""],
		),
	]);
	return createHash("sha256").update(JSON.stringify([ids.length, shown])).digest("hex");
}

/** Whether a value read back from a hold is Chat's part of a handed-over turn. */
export function handedChat(value: unknown): HandedChat | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	let chat = value as Partial<HandedChat>;
	if (
		typeof chat.guard !== "string" || !Array.isArray(chat.entries) || !chat.turn
		|| typeof chat.turn.id !== "string" || !Array.isArray(chat.messageIds)
		|| !Array.isArray(chat.toolEntries) || !Array.isArray(chat.captured)
		|| (chat.given !== undefined && !Array.isArray(chat.given))
	) return undefined;
	return chat as HandedChat;
}
