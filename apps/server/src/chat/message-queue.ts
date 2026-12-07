/**
 * The line a Chat keeps of messages waiting for Planner turns of their own.
 *
 * A person's message to the Planner that no turn can take now waits here: people's own messages
 * in the order they were sent, ahead of every instruction another document's orchestration sent
 * for a person, which wait in the order they were sent too. Each starts a turn of its own, as its
 * sender's request, once the turns ahead of it have ended. Chopin's own turns (`Chat.waiting`)
 * wait behind all of them.
 *
 * A waiting message's entry carries where it stands (`queued`, which everyone sees). What its turn
 * needs to start as its sender's request (sender, login session, focus, orchestrating document,
 * repository) is kept apart, one row per message in `ChatQueueStore`, which no client and no
 * earlier release reads. The entry and its row together restore the line in the same order after a
 * restart, or when a Chat is opened again (`fromEntries`).
 */

import type { Chat as Wire } from "@chopin/protocol";
import type { ChatQueueRow } from "../storage/model";
import type { Focus } from "./address";

/** What a waiting message's turn needs, kept in its row and never sent to a client. */
export type Waits = {
	/** The sender, whose request the turn is. */
	userId: string;
	/** The login session the message was sent from, which the turn is run for. */
	sessionId?: string;
	/** The child document open beside Chat when it was sent. */
	focus?: Focus;
	/** Set on an instruction another document's orchestration sent: that document, by id and title. */
	orchestrated?: { source: string; from: string };
	/** An MCP caller's instruction, read as written. */
	invoked?: true;
	/**
	 * An MCP caller's instruction kept while a machine starts the document's Planner: what its start
	 * reads again, so it starts only while its caller still stands (`KeptCaller`).
	 */
	caller?: KeptCaller;
	/** The document's repository as the request named it, for a process that opens the Chat again. */
	repository?: { id: string; owner: string; name: string; defaultBranch: string };
};

/**
 * The caller of an MCP instruction kept in line while a machine starts the document's Planner, as
 * its call found them: when the call began on the database's clock (ISO 8601) and their sign-out
 * generation then, both read before their standing was, and the OAuth grant the call came through.
 * Its turn starts only while that grant still names them, the Chopin login it was sent from is still
 * signed in, and nothing signed them out everywhere since the call began.
 */
export type KeptCaller = { asked: string; generation: number; grant: string };

/** Why a waiting message left the line without starting, for whoever waits to hear. */
export type LetGo = "archived" | "deleted" | "access" | "removed" | "kept" | "closed";

/** A message waiting in line, as the Chat holds it. */
export type Queued = Waits & {
	/** Its entry's id. */
	entry: string;
	handle: string;
	/** The words the Planner reads, as its entry shows them. */
	text: string;
	references?: Wire.Reference[];
	/**
	 * Told once, in this process only, that its turn started (`true`), or why it left the line, or,
	 * `kept`, that it stays saved in line for the next Chat to start.
	 */
	delivered?: (started: true | LetGo) => void;
	/** Called once, in this process only, when its turn has ended or it left the line. */
	settled?: () => void;
	/**
	 * A Retry of its message's failed reply, waiting for its machine: in this process only, its turn
	 * runs the message again as a Retry does. The next process runs it as the message it is.
	 */
	retry?: true;
};

/** The key that orders the line: people's own before orchestrated instructions, then by sending. */
function key(item: Pick<Queued, "orchestrated">, seq: number): [number, number] {
	return [item.orchestrated ? 1 : 0, seq];
}

function before(a: [number, number], b: [number, number]): boolean {
	return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
}

/**
 * Where `item` goes in `queue`: after every person's message sent before it, ahead of every one
 * sent after it, and, for an orchestrated instruction, behind every person's message. `seqOf` is
 * each entry's place in the transcript, which is the order things were sent.
 */
export function placeOf(
	queue: readonly Queued[],
	item: Queued,
	seqOf: (entry: string) => number,
): number {
	let own = key(item, seqOf(item.entry));
	let at = queue.findIndex(other => before(own, key(other, seqOf(other.entry))));
	return at < 0 ? queue.length : at;
}

/**
 * Whether an entry says it waits in line: a member's message with a place and no start. In the
 * top-level Chat (`thread` empty) a reply copied from a thread never does: it waits in its thread.
 */
export function waiting(entry: Wire.Entry, thread = ""): boolean {
	return entry.author.kind === "member" && entry.queued?.position !== undefined
		&& entry.queued.started === undefined && (thread !== "" || entry.fromThread === undefined);
}

/**
 * The line a transcript and its rows hold, in order. The entry says whether a message waits: it has
 * a place, and neither a start nor a let-go (`waiting`); its row only says what its turn needs. A
 * row is written before its entry says it waits and goes after its entry says it started or was let
 * go, and a row that could not go is let go later, so a row left behind never starts or restarts a
 * message. `stale` names the rows with no waiting entry, and `orphans` the entries that say they
 * wait with no row, which wait no longer.
 */
export function fromEntries(
	entries: readonly Wire.Entry[],
	rows: readonly ChatQueueRow[] = [],
	thread = "",
): { queue: Queued[]; stale: ChatQueueRow[]; orphans: Wire.Entry[] } {
	let seqs = new Map(entries.map((entry, index) => [entry.id, entry.seq ?? index]));
	let byEntry = new Map(rows.filter(row => row.thread === thread).map(row => [row.entryId, row]));
	let queue: Queued[] = [];
	let orphans: Wire.Entry[] = [];
	for (let entry of entries) {
		if (!waiting(entry, thread)) continue;
		let row = byEntry.get(entry.id);
		byEntry.delete(entry.id);
		if (!row) {
			orphans.push(entry);
			continue;
		}
		let item = itemOf(entry, row);
		queue.splice(placeOf(queue, item, id => seqs.get(id) ?? 0), 0, item);
	}
	return { queue, stale: [...byEntry.values()], orphans };
}

/** The line's item for a waiting entry and its row. */
export function itemOf(entry: Wire.Entry, row: ChatQueueRow): Queued {
	return {
		entry: entry.id,
		handle: row.handle,
		text: entry.text,
		...(entry.references?.length ? { references: entry.references } : {}),
		userId: row.userId,
		...(row.sessionId ? { sessionId: row.sessionId } : {}),
		...(row.focus ? { focus: row.focus } : {}),
		...(row.orchestrated ? { orchestrated: row.orchestrated } : {}),
		...(row.invoked ? { invoked: true as const } : {}),
		...(row.caller ? { caller: row.caller } : {}),
		...(row.repository ? { repository: row.repository } : {}),
	};
}

/** The row that keeps what an item's turn needs. */
export function rowOf(
	channelId: string,
	thread: string,
	item: Queued,
	createdAt: Date,
): ChatQueueRow {
	return {
		channelId,
		thread,
		entryId: item.entry,
		userId: item.userId,
		handle: item.handle,
		...(item.sessionId ? { sessionId: item.sessionId } : {}),
		...(item.focus ? { focus: item.focus } : {}),
		...(item.orchestrated ? { orchestrated: item.orchestrated } : {}),
		...(item.invoked ? { invoked: true } : {}),
		...(item.caller ? { caller: item.caller } : {}),
		...(item.repository ? { repository: item.repository } : {}),
		createdAt,
	};
}

/**
 * Gives each waiting entry its place in line, and returns the entries whose place changed, each
 * with a larger `rev`, for the room to be sent again.
 */
export function renumber(queue: readonly Queued[], entries: readonly Wire.Entry[]): Wire.Entry[] {
	let byId = new Map(entries.map(entry => [entry.id, entry]));
	let changed: Wire.Entry[] = [];
	queue.forEach((item, index) => {
		let entry = byId.get(item.entry);
		if (!entry || entry.queued?.position === index + 1) return;
		entry.queued = { ...entry.queued, rev: (entry.queued?.rev ?? 0) + 1, position: index + 1 };
		changed.push(entry);
	});
	return changed;
}

/** Marks an entry as no longer waiting: its turn started (`started`), or it was let go. */
export function leave(entry: Wire.Entry, started?: number): void {
	let { position: _position, ...rest } = entry.queued ?? { rev: 0 };
	entry.queued = { ...rest, rev: rest.rev + 1, ...(started !== undefined ? { started } : {}) };
}
