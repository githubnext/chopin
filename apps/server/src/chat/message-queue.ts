/**
 * The line a Chat keeps of messages waiting for Planner turns of their own.
 *
 * A person's message to the Planner that no turn can take now waits here: people's own messages
 * in the order they were sent, ahead of every instruction another document's orchestration sent
 * for a person, which wait in the order they were sent too. Each starts a turn of its own, as its
 * sender's request, once the turns ahead of it have ended. Chopin's own turns (`Chat.waiting`)
 * wait behind all of them.
 *
 * The line is its entries: each waiting entry carries where it stands (`queued`, which everyone
 * sees) and what its turn needs to start as its sender's request (`waits`, which only the server
 * reads), and both are saved with the transcript. So a restart, or a Chat opened again, has the
 * same line, in the same order (`fromEntries`).
 */

import type { Chat as Wire } from "@chopin/protocol";
import type { Focus } from "./address";

/** What a waiting entry keeps for its turn, saved with it and never sent to a client. */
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
	 * The document's repository as the sender's request named it, which a process that opens the
	 * Chat again starts the turn in.
	 */
	repository?: { id: string; owner: string; name: string; defaultBranch: string };
};

/** A message waiting in line, as the Chat holds it. */
export type Queued = Waits & {
	/** Its entry's id. */
	entry: string;
	handle: string;
	/** The words the Planner reads, as its entry shows them. */
	text: string;
	references?: Wire.Reference[];
	/** Told once, in this process only, whether its turn started (`true`) or it was let go. */
	delivered?: (started: boolean) => void;
	/** Called once, in this process only, when its turn has ended or it was let go. */
	settled?: () => void;
};

/** An entry as the server keeps it while it waits. */
export type WaitingEntry = Wire.Entry & { waits?: Waits };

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

/** Whether an entry waits in line: it has its turn's needs and a place. */
export function waiting(entry: Wire.Entry): entry is WaitingEntry & { waits: Waits } {
	let saved = entry as WaitingEntry;
	return entry.author.kind === "member" && !!saved.waits
		&& typeof saved.waits.userId === "string" && saved.queued?.position !== undefined
		&& saved.queued.started === undefined;
}

/** The line a transcript holds, in order. */
export function fromEntries(entries: readonly Wire.Entry[]): Queued[] {
	let seqs = new Map(entries.map((entry, index) => [entry.id, entry.seq ?? index]));
	let queue: Queued[] = [];
	for (let entry of entries) {
		if (!waiting(entry) || entry.author.kind !== "member") continue;
		let item = itemOf(entry, entry.author.handle, entry.waits);
		queue.splice(placeOf(queue, item, id => seqs.get(id) ?? 0), 0, item);
	}
	return queue;
}

/** The line's item for a waiting entry. */
export function itemOf(entry: Wire.Entry, handle: string, waits: Waits): Queued {
	return {
		entry: entry.id,
		handle,
		text: entry.text,
		...(entry.references?.length ? { references: entry.references } : {}),
		userId: waits.userId,
		...(waits.sessionId ? { sessionId: waits.sessionId } : {}),
		...(waits.focus ? { focus: waits.focus } : {}),
		...(waits.orchestrated ? { orchestrated: waits.orchestrated } : {}),
		...(waits.invoked ? { invoked: true as const } : {}),
	};
}

/** What an item keeps on its entry while it waits. */
export function waitsOf(item: Waits): Waits {
	return {
		userId: item.userId,
		...(item.sessionId ? { sessionId: item.sessionId } : {}),
		...(item.focus ? { focus: item.focus } : {}),
		...(item.orchestrated ? { orchestrated: item.orchestrated } : {}),
		...(item.invoked ? { invoked: true as const } : {}),
		...(item.repository
			? {
				repository: {
					id: item.repository.id,
					owner: item.repository.owner,
					name: item.repository.name,
					defaultBranch: item.repository.defaultBranch,
				},
			}
			: {}),
	};
}

/** The repository the first message in line was sent for, if a line is saved in `entries`. */
export function lineRepository(entries: readonly Wire.Entry[]): Waits["repository"] {
	for (let entry of entries) {
		if (waiting(entry) && entry.waits.repository) return entry.waits.repository;
	}
	return undefined;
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
		if (!entry?.queued || entry.queued.position === index + 1) return;
		entry.queued = { ...entry.queued, rev: entry.queued.rev + 1, position: index + 1 };
		changed.push(entry);
	});
	return changed;
}

/** Marks an entry as no longer waiting: its turn started (`started`), or it was let go. */
export function leave(entry: Wire.Entry, started?: number): void {
	let saved = entry as WaitingEntry;
	delete saved.waits;
	let { position: _position, ...rest } = entry.queued ?? { rev: 0 };
	entry.queued = { ...rest, rev: rest.rev + 1, ...(started !== undefined ? { started } : {}) };
}
