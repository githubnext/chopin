import { summarizeThread } from "@chopin/protocol/threads";

import { broadcast, fail, PASSING, reply, tell } from "../wire";
import { appendEntries, restamp, snapshotSeq, takeOut } from "./chronology";
import * as Chat from "./service";
import { NOTE_SENT, threadNote, threadNotesContext } from "./thread-notes";

import type { Chat as Wire, Frame, Outgoing, Request } from "@chopin/protocol";
import type { ClassifiedReason } from "@chopin/protocol/agent-failure";
import type { Server } from "bun";
import type { PlannerForkHooks } from "../harness/session";
import type {
	ChatSessionState,
	ChatThreadForkState,
	ChatThreadNote,
	ChatThreadRecord,
	EntryForkPoint,
	JsonValue,
	Lease,
} from "../storage/model";
import type { ChatThreadStore } from "../storage/port";
import type { ChatQueueRow } from "../storage/model";
import type { Socket, SocketData } from "../wire";
import type { TellChat } from "./thread-notes";

export type ThreadPersistence = {
	store: ChatThreadStore;
	lease: () => Lease;
};

type ManagedThread = {
	record: ChatThreadRecord;
	chat: Chat.Chat;
	untrackedAfterFork: Wire.Entry[];
	lastRemoteTurn?: { session: string; turn: string };
	/**
	 * The thread's entries that are also in the top-level Chat, under the same ids: replies sent
	 * with Also send to Chat, and the Planner's answers to those sent to it, with their failures.
	 */
	copied: Set<string>;
	/** The request ids of replies being sent with Also send to Chat, until the thread announces them. */
	copyNext: Set<string>;
	saving?: Promise<void>;
	/** Where the thread's session stood before the first turn for each message: a Retry goes back there. */
	beforeTurn: Map<
		string,
		Pick<ChatThreadForkState, "atomicEntries" | "atomicLeafId" | "remoteFrom">
	>;
	/**
	 * Its restore ended a turn a restart left running, and that isn't saved yet (`saveRepair`): until
	 * it is, nothing of its line starts or lets go of a row, so a process that stops meanwhile leaves
	 * the message running in storage with its row, for the next one to find so.
	 */
	unsaved?: true;
	/** The save of that, while one runs. */
	repairing?: Promise<boolean>;
};

type ChannelThreads = {
	/**
	 * The ids of messages being sent now, each with the transcript it is sent to (Chat's is ""), until
	 * its send ends: what `takenElsewhere` also finds, before the message is in its transcript.
	 */
	sending: Map<string, { thread: string; sends: number }>;
	loaded: boolean;
	loading?: Promise<void>;
	threads: Map<string, ManagedThread>;
	entryForks: Record<string, EntryForkPoint>;
	atomicEntries?: JsonValue[];
	atomicLeafId?: string | null;
	lastRemoteTurn?: { session: string; turn: string };
	/** What threads' Planners told the Chat's Planner, saved, that it has not read yet. */
	notes: ChatThreadNote[];
	/** Notes being saved: counted against the limits, and never given to a turn before they are. */
	staged: ChatThreadNote[];
	/** Every Decision card a thread's Planner sent a note for. */
	notedQuestions: Set<string>;
	/** The notes the Chat's last turn was given, for a Retry of that turn to be given again. */
	given?: { entryId: string; notes: ChatThreadNote[] };
	/** The notes the turn under way took, given back should it be refused before a model reads them. */
	taken?: ChatThreadNote[];
	/** The session state's saves and the turns' taking of notes, one after another. */
	sessionQueue: Promise<unknown>;
};

let channels = new WeakMap<Chat.Chat, ChannelThreads>();

function channelState(topChat: Chat.Chat): ChannelThreads {
	let found = channels.get(topChat);
	if (!found) {
		found = {
			loaded: false,
			threads: new Map(),
			entryForks: {},
			notes: [],
			staged: [],
			notedQuestions: new Set(),
			sessionQueue: Promise.resolve(),
			sending: new Map(),
		};
		channels.set(topChat, found);
	}
	return found;
}

function resolvePersistence(
	context: Chat.Room,
	override?: ThreadPersistence,
): ThreadPersistence | undefined {
	if (override) return override;
	let persistence = (
		context.plan as unknown as {
			persistence?: { storage: { chatThreads: ChatThreadStore }; lease: () => Lease };
		}
	)?.persistence;
	if (!persistence) return undefined;
	return {
		store: persistence.storage.chatThreads,
		lease: persistence.lease,
	};
}

function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

/** What a thread's loading changed in Chat: its copies that went, and the entries it added. */
type Reconciled = { removed: string[]; added: Wire.Entry[] };

/**
 * Whether a thread's saved entries say a turn was running when its process stopped, which its
 * restore ended: a message marked running, a reply still being written or a call still running, or
 * an entry the restore added (its notice).
 */
function leftRunning(saved: readonly Wire.Entry[], restored: readonly Wire.Entry[]): boolean {
	return saved.length !== restored.length
		|| saved.some(entry =>
			"turnRunning" in entry || "turnWrote" in entry || entry.streaming === true
			|| !!entry.tools?.some(tool => tool.status === "running")
		);
}

/**
 * Saves what a thread's restore made of a turn a restart left running (`unsaved`), once, whoever
 * asks while it runs; says whether the thread's line may start or let go of rows now. One whose
 * save fails stays unsaved, and is tried again by whatever next starts its line.
 */
function saveRepair(
	context: Chat.Room,
	managed: ManagedThread,
	override?: ThreadPersistence,
): Promise<boolean> {
	if (!managed.unsaved) return Promise.resolve(true);
	managed.repairing ??= saveThreadRecord(context, managed, override).then(
		() => {
			delete managed.unsaved;
			return true;
		},
		err => {
			console.error("[chat] could not save a thread a restart cut a reply in:", err);
			return false;
		},
	).finally(() => {
		managed.repairing = undefined;
	});
	return managed.repairing;
}

/**
 * Whether a request that changes a thread's line may go ahead now, its restore's repair saved
 * (`saveRepair`); one that may not is refused as passing, and its client sends it again.
 */
async function repairedOrRefused(
	context: Chat.Room,
	managed: ManagedThread,
	ws: Socket,
	rid: string,
	override?: ThreadPersistence,
): Promise<boolean> {
	if (await saveRepair(context, managed, override)) return true;
	fail(
		ws,
		rid,
		"Chopin couldn't save this thread after its restart yet, so it didn't do this. It will try again in a moment.",
		PASSING,
	);
	return false;
}

function buildManagedThread(
	topChat: Chat.Chat,
	record: ChatThreadRecord,
	rows: readonly ChatQueueRow[] = [],
	reconciled: Reconciled = { removed: [], added: [] },
): ManagedThread {
	let threadChat = Chat.restore(record.entries, false, rows, record.rootId);
	// Its senders are its document's, kept with them (`sendersOf`): a message's id is the document's
	// alone (`takenElsewhere`).
	if (topChat.senders) {
		for (let [entry, principal] of threadChat.senders ?? []) topChat.senders.set(entry, principal);
		threadChat.senders = topChat.senders;
	}
	if (record.lastSeq !== undefined) {
		threadChat.lastSeq = record.lastSeq;
		// Chat holds copies of the thread's entries, stamped past both transcripts' last sequence.
		topChat.lastSeq = Math.max(topChat.lastSeq ?? 0, record.lastSeq);
	}
	threadChat.forkBootstrap = structuredClone(record.forkState.bootstrapEntries);
	threadChat.compactions = structuredClone(record.compactions);
	threadChat.usage = record.usage ? structuredClone(record.usage) : undefined;
	if (record.usage?.contextWindow) threadChat.contextWindow = record.usage.contextWindow;
	(topChat.childChats ??= new Map()).set(record.rootId, threadChat);
	threadChat.composing = (turn, writing) =>
		topChat.typists?.composing(record.rootId, turn, writing);
	// What is in both transcripts is one object, so what streams into the thread streams into Chat.
	// The thread says what became of its own entries: Chat's copy of one the thread doesn't have (the
	// first words of a reply a restart cut off, saved in Chat but not in the thread) leaves Chat.
	let copied = new Set<string>();
	let shown = snapshotSeq(topChat);
	let removing = reconciled.removed.length;
	topChat.entries = topChat.entries.flatMap(entry => {
		if (entry.fromThread !== record.rootId) return [entry];
		let own = threadChat.entries.find(value => value.id === entry.id);
		if (own) {
			// Still the thread's in Chat, which leaves it to the thread after a restart: the thread may have
			// saved it before it was copied, and so without saying so.
			own.fromThread = record.rootId;
			copied.add(entry.id);
			return [own];
		}
		if (entry.author.kind === "member") return [entry];
		reconciled.removed.push(entry.id);
		return [];
	});
	// As a Retry's taking out does: a copy of Chat taken after this says it is newer than one with them.
	if (reconciled.removed.length > removing) {
		topChat.lastSeq = Math.max(snapshotSeq(topChat), shown) + 1;
	}
	// What the thread's restore says of a cut reply to a message also sent to Chat, its notice with
	// Retry, Chat says too, as it would have heard it live.
	for (let entry of threadChat.entries) {
		let request = entry.turnFailure?.request;
		if (request === undefined || !copied.has(request)) continue;
		if (record.entries.some(value => value.id === entry.id)) continue;
		// Past both transcripts, in time and sequence: whoever was shown Chat's history, which can be
		// ahead of the thread's, reads it as newer than what they hold, and as the latest.
		restamp(entry, topChat, threadChat);
		entry.fromThread = record.rootId;
		copied.add(entry.id);
		appendEntries(topChat, entry);
		reconciled.added.push(entry);
	}
	let managed: ManagedThread = {
		record: structuredClone(record),
		chat: threadChat,
		untrackedAfterFork: [],
		copied,
		copyNext: new Set(),
		beforeTurn: new Map(),
	};
	// An entry Chat will hold too is given a time and sequence that are right in both, before saving.
	threadChat.sharedWith = entry => goesToChat(managed, entry) ? topChat : undefined;
	return managed;
}

/**
 * Whether a thread's entry is also in the top-level Chat: a reply sent with Also send to Chat, the
 * Planner's answer to one sent to it, and the notice that its turn failed.
 */
function goesToChat(managed: ManagedThread, entry: Wire.Entry): boolean {
	if (managed.copied.has(entry.id)) return true;
	if (entry.author.kind === "member") return managed.copyNext.has(entry.id);
	return entry.author.kind === "agent" && answersCopied(managed)
		|| entry.turnFailure?.request !== undefined && managed.copied.has(entry.turnFailure.request);
}

/**
 * Whether the thread's turn running now answers a message also sent to Chat: the request it
 * answers, whether it began now, on a Retry, or as a restart sent it back. Any other turn's answer,
 * a reaction's say, stays in the thread.
 */
function answersCopied(managed: ManagedThread): boolean {
	let request = managed.chat.activeRequest?.entryId;
	return request !== undefined && managed.copied.has(request);
}

async function ensureLoaded(
	context: Chat.Room,
	override?: ThreadPersistence,
): Promise<ChannelThreads> {
	let state = channelState(context.chat);
	if (state.loaded) return state;
	let persistence = resolvePersistence(context, override);
	if (!persistence) {
		state.loaded = true;
		return state;
	}
	state.loading ??= (async () => {
		let [sessionState, [storedThreads, rows]] = await Promise.all([
			persistence.store.getSessionState(context.room),
			persistence.store.listThreads(context.room).then(async threads => {
				let needsQueue = threads.some(record => !state.threads.has(record.rootId));
				// What each thread's waiting messages need, kept apart from their entries; skip when no
				// unloaded threads exist, and overlap with getSessionState when any do.
				let queueRows = needsQueue
					? await (context.auth?.storage?.chatQueue?.list(context.room) ?? Promise.resolve([]))
					: [];
				return [threads, queueRows] as const;
			}),
		]);
		if (sessionState) {
			state.entryForks = structuredClone(sessionState.entryForks);
			state.atomicEntries = sessionState.atomicEntries
				? structuredClone(sessionState.atomicEntries)
				: undefined;
			state.atomicLeafId = sessionState.atomicLeafId;
			state.notes = structuredClone(sessionState.threadNotes ?? []);
			state.notedQuestions = new Set(sessionState.notedQuestions ?? []);
			state.given = sessionState.givenNotes ? structuredClone(sessionState.givenNotes) : undefined;
			context.chat.compactions = structuredClone(sessionState.compactions);
			context.chat.usage = sessionState.usage
				? structuredClone(sessionState.usage)
				: undefined;
			if (sessionState.usage?.contextWindow) {
				context.chat.contextWindow = sessionState.usage.contextWindow;
			}
		}
		let opened: ManagedThread[] = [];
		let reconciled: Reconciled = { removed: [], added: [] };
		for (let record of storedThreads) {
			if (!state.threads.has(record.rootId)) {
				let managed = buildManagedThread(context.chat, record, rows, reconciled);
				// What its restore made of a turn a restart left running is saved before anything of its
				// line starts or lets go of a row (`saveRepair`).
				if (leftRunning(record.entries, managed.chat.entries)) managed.unsaved = true;
				state.threads.set(record.rootId, managed);
				opened.push(managed);
			}
		}
		// Whoever was shown Chat's history before its threads loaded is told what that changed.
		if (reconciled.removed.length) {
			broadcast(context.server, context.room, {
				kind: "chat:removed",
				ts: 0,
				ids: reconciled.removed,
			});
		}
		for (let entry of reconciled.added) {
			broadcast(context.server, context.room, {
				kind: "chat:message",
				ts: 0,
				entry: Chat.publicEntry(entry),
			});
		}
		// Saved first, as Chat's restore is: a later restart finds the reply cut, not running still.
		// Whoever asks for the threads meanwhile waits for it, as they wait for the loading.
		await Promise.all(opened.map(managed => saveRepair(context, managed, override)));
		state.loaded = true;
		// Messages a thread kept waiting in line, through a restart, start once it is loaded again,
		// and rows a thread no longer needs go: only once what its restore did is saved.
		for (let managed of opened) {
			if (managed.unsaved) continue;
			if (managed.chat.queue.length > 0 || managed.chat.staleRows?.length) {
				Chat.resume(buildThreadRoom(context, managed, override));
			}
		}
	})();
	try {
		await state.loading;
	} finally {
		state.loading = undefined;
	}
	return state;
}

/** Runs `work` after every save of the session state and taking of notes queued before it. */
function inSessionQueue<T>(state: ChannelThreads, work: () => Promise<T> | T): Promise<T> {
	let done = state.sessionQueue.catch(() => {}).then(work);
	state.sessionQueue = done;
	return done;
}

/**
 * Saves the top-level session state. With `note`, the note is saved with it and only then joins
 * the notes the next turn is given, before anything queued after it runs.
 */
function saveTopSessionState(
	context: Chat.Room,
	state: ChannelThreads,
	override?: ThreadPersistence,
	note?: ChatThreadNote,
): Promise<void> {
	return inSessionQueue(state, async () => {
		await ensureLoaded(context, override);
		let persistence = resolvePersistence(context, override);
		if (persistence) {
			await persistence.store.putSessionState(
				persistence.lease(),
				sessionRecord(context, state, note),
			);
		}
		if (note) {
			state.notes.push(note);
			if (note.question) state.notedQuestions.add(note.question);
		}
	});
}

function sessionRecord(
	context: Chat.Room,
	state: ChannelThreads,
	note?: ChatThreadNote,
): ChatSessionState {
	let notes = note ? [...state.notes, note] : state.notes;
	let noted = new Set(state.notedQuestions);
	if (note?.question) noted.add(note.question);
	return {
		channelId: context.room,
		compactions: structuredClone(context.chat.compactions ?? []),
		...(context.chat.usage ? { usage: structuredClone(context.chat.usage) } : {}),
		...(state.atomicEntries !== undefined
			? {
				atomicEntries: structuredClone(state.atomicEntries),
				atomicLeafId: state.atomicLeafId ?? null,
			}
			: {}),
		entryForks: structuredClone(state.entryForks),
		...(notes.length ? { threadNotes: structuredClone(notes) } : {}),
		...(noted.size ? { notedQuestions: [...noted] } : {}),
		...(state.given ? { givenNotes: structuredClone(state.given) } : {}),
		updatedAt: new Date(),
	};
}

async function saveThreadRecord(
	context: Chat.Room,
	managed: ManagedThread,
	override?: ThreadPersistence,
	entries?: readonly Wire.Entry[],
): Promise<void> {
	let task = async () => {
		let current = entries ?? managed.chat.entries;
		managed.record.entries = current.map(Chat.storedThreadEntry);
		if (managed.chat.lastSeq !== undefined) managed.record.lastSeq = managed.chat.lastSeq;
		managed.record.compactions = structuredClone(managed.chat.compactions ?? []);
		if (managed.chat.usage) managed.record.usage = structuredClone(managed.chat.usage);
		else delete managed.record.usage;
		managed.record.updatedAt = new Date();
		let persistence = resolvePersistence(context, override);
		if (!persistence) return;
		await persistence.store.putThread(persistence.lease(), managed.record);
	};
	let run = (managed.saving ?? Promise.resolve()).then(task, task);
	managed.saving = run.catch(() => {});
	return run;
}

/**
 * Compute the exact fork state at `rootIndex` in `topEntries`:
 * - `bootstrapEntries` carries the conversation up to and including the root message (never later).
 * - When Atomic recorded a session tree at or before `rootIndex`, `atomicEntries` and
 *   `atomicLeafId` branch the Atomic session at that exact entry.
 * - When `remote` recorded a turn at or before `rootIndex`, `remoteFrom` names that session and
 *   turn for `fork` over `session-forks`.
 * - Any room-only messages between that last Planner turn and `rootIndex` are kept in
 *   `untrackedAfterFork` so native forks still see what collaborators said up to the root.
 */
function buildInitialFork(
	state: ChannelThreads,
	topEntries: readonly Wire.Entry[],
	rootIndex: number,
): { forkState: ChatThreadForkState; untrackedAfterFork: Wire.Entry[] } {
	let prefix = topEntries.slice(0, rootIndex + 1).map(Chat.publicEntry);
	let atomicLeafId: string | null | undefined;
	let atomicIndex = -1;
	let remoteFrom: { session: string; turn?: string } | undefined;
	let remoteIndex = -1;

	for (let index = rootIndex; index >= 0; index--) {
		let point = state.entryForks[prefix[index]!.id];
		if (!point) continue;
		if (atomicLeafId === undefined && point.atomicLeafId !== undefined) {
			atomicLeafId = point.atomicLeafId;
			atomicIndex = index;
		}
		if (remoteFrom === undefined && point.remote !== undefined) {
			remoteFrom = { ...point.remote };
			remoteIndex = index;
		}
		if (atomicLeafId !== undefined && remoteFrom !== undefined) break;
	}

	let hasAtomic = atomicLeafId !== undefined && !!state.atomicEntries?.length;
	let forkState: ChatThreadForkState = {
		bootstrapEntries: prefix,
		...(hasAtomic
			? {
				atomicEntries: structuredClone(state.atomicEntries!),
				atomicLeafId,
			}
			: {}),
		...(remoteFrom ? { remoteFrom } : {}),
	};

	let nativeIndex = hasAtomic ? atomicIndex : remoteFrom ? remoteIndex : -1;
	let untrackedAfterFork = nativeIndex >= 0 ? prefix.slice(nativeIndex + 1) : [];
	return { forkState, untrackedAfterFork };
}

const THREAD_FRAME_KINDS = new Set<string>([
	"chat:message",
	"chat:delta",
	"chat:tool",
	"chat:state",
	"chat:queue",
	"chat:removed",
	"chat:context",
	"chat:compaction",
	"chat:reactions",
]);

/**
 * What of a thread frame the top-level Chat is told too, keeping the top-level transcript in step:
 * a reply sent with Also send to Chat, and, when it was sent to the Planner, every message of the
 * Planner's answer and the notice that its turn failed, streaming as they stream in the thread.
 * Their entries are one object in both transcripts, marked `fromThread`. What a Retry takes out of
 * the thread leaves Chat too.
 */
function copyToChat(
	top: Chat.Room,
	managed: ManagedThread,
	frame: Frame,
	override?: ThreadPersistence,
): Outgoing | undefined {
	let rootId = managed.record.rootId;
	let topChat = top.chat;
	let shared = (id: string) => managed.chat.entries.find(entry => entry.id === id);
	switch (frame.kind) {
		case "chat:message": {
			let entry = (frame as Wire.Message).entry;
			if (!goesToChat(managed, entry)) return undefined;
			if (entry.author.kind === "member") managed.copyNext.delete(entry.id);
			entry.fromThread = rootId;
			let own = shared(entry.id);
			if (own) own.fromThread = rootId;
			if (!managed.copied.has(entry.id)) {
				managed.copied.add(entry.id);
				let copied = own ?? structuredClone(entry);
				appendEntries(topChat, copied);
				entry.ts = copied.ts;
				if (copied.seq !== undefined) entry.seq = copied.seq;
			}
			if (!entry.streaming) {
				if (managed.record.lastSeq !== managed.chat.lastSeq) {
					void saveThreadRecord(top, managed, override).catch(err =>
						console.error("[chat] could not save a thread's message:", err)
					);
				}
				void top.persist().catch(err =>
					console.error("[chat] could not save a thread's message in Chat:", err)
				);
			}
			return { ...(frame as Wire.Message), entry };
		}
		case "chat:delta":
			return managed.copied.has((frame as Wire.Delta).id) ? frame as Wire.Delta : undefined;
		case "chat:tool":
			return managed.copied.has((frame as Wire.Tool).entry) ? frame as Wire.Tool : undefined;
		case "chat:removed": {
			let ids = (frame as Wire.Removed).ids.filter(id => managed.copied.has(id));
			if (!ids.length) return undefined;
			for (let id of ids) managed.copied.delete(id);
			takeOut(topChat, ids);
			void top.persist().catch(err =>
				console.error("[chat] could not take a thread's retried reply out of Chat:", err)
			);
			return { ...(frame as Wire.Removed), ids };
		}
		case "chat:state":
			return undefined;
		case "chat:reactions": {
			// The message is one object in both transcripts: Chat saves and shows its reactions too.
			if (!managed.copied.has((frame as Wire.Reactions).id)) return undefined;
			void top.persist().catch(err =>
				console.error("[chat] could not save a thread's reaction in Chat:", err)
			);
			return frame as Wire.Reactions;
		}
	}
	return undefined;
}

function wrapThreadServer(
	top: Chat.Room,
	managed: ManagedThread,
	override?: ThreadPersistence,
): Server<SocketData> {
	let server = top.server;
	let room = top.room;
	let publishSummary = () => {
		let summary = summarizeThread(
			managed.record.rootId,
			managed.record.forkedAt,
			managed.chat.entries.map(Chat.publicEntry),
		);
		broadcast(server, room, {
			kind: "chat:thread-summary",
			ts: 0,
			summary,
		});
	};

	return new Proxy(server, {
		get(target, prop, receiver) {
			if (prop !== "publish") {
				let value = Reflect.get(target, prop, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			}
			return (
				topicName: string,
				data: string | ArrayBufferView | ArrayBuffer,
				compress?: boolean,
			) => {
				if (typeof data === "string") {
					try {
						let parsed = JSON.parse(data) as Frame;
						if (THREAD_FRAME_KINDS.has(parsed.kind)) {
							let copied = copyToChat(top, managed, parsed, override);
							let wrapped: Wire.InThread = {
								kind: "chat:in-thread",
								ts: parsed.ts || nowSeconds(),
								rootId: managed.record.rootId,
								frame: parsed as Wire.InThreadFrame,
							};
							let result = target.publish(topicName, JSON.stringify(wrapped), compress);
							if (copied) broadcast(target, room, copied);
							if (parsed.kind === "chat:message" || parsed.kind === "chat:removed") {
								publishSummary();
							}
							return result;
						}
					} catch {
						// Fall through to raw publish if non-JSON.
					}
				}
				return target.publish(topicName, data as string, compress);
			};
		},
	});
}

/**
 * Before a Retry runs a message's turn again: the Atomic session tree goes back to the leaf it had
 * before the failed attempt, and the fork points recorded for the message and what followed it are
 * forgotten, so neither the next turn's session nor a later thread fork holds the attempt. What
 * members said after the message is then untracked, and the turn is given it as transcript.
 */
function rewind(state: ChannelThreads, entries: readonly Wire.Entry[], entryId: string): void {
	let at = entries.findIndex(entry => entry.id === entryId);
	if (at < 0) return;
	for (let entry of entries.slice(at)) delete state.entryForks[entry.id];
	if (!state.atomicEntries?.length) return;
	let leaf: string | null = null;
	for (let index = at - 1; index >= 0; index--) {
		let point = state.entryForks[entries[index]!.id];
		if (point?.atomicLeafId !== undefined) {
			leaf = point.atomicLeafId;
			break;
		}
	}
	state.atomicLeafId = leaf;
}

/** Attach top-level session fork, context-usage and compaction hooks to a top-level `Chat.Room`. */
export function bindTopLevel(
	context: Chat.Room,
	override?: ThreadPersistence,
): Chat.Room {
	if (context.rootChannelId || context.sessionForks) return context;
	let state = channelState(context.chat);
	return {
		...context,
		sessionForks: {
			prepareTurn(currentEntryId, retry) {
				if (retry && currentEntryId) rewind(state, context.chat.entries, currentEntryId);
				let hasAtomic = !!state.atomicEntries?.length;
				let untrackedEntries = hasAtomic
					? context.chat.entries.filter(
						entry =>
							entry.id !== currentEntryId
							&& state.entryForks[entry.id]?.atomicLeafId === undefined,
					)
					: undefined;
				let fork: PlannerForkHooks = {
					...(hasAtomic
						? {
							atomicEntries: state.atomicEntries,
							atomicLeafId: state.atomicLeafId,
						}
						: {}),
					onAtomicEntries: (entries, leafId) => {
						state.atomicEntries = entries as JsonValue[];
						state.atomicLeafId = leafId;
					},
					onRemoteTurn: point => {
						state.lastRemoteTurn = point;
					},
				};
				return {
					fork,
					skipBootstrap: hasAtomic,
					untrackedEntries,
				};
			},
			async load() {
				await ensureLoaded(context, override);
			},
			takeNotes(currentEntryId, retry) {
				return inSessionQueue(state, async () => {
					await ensureLoaded(context, override);
					let replayed = retry && currentEntryId && state.given?.entryId === currentEntryId
						? state.given.notes
						: [];
					let notes = [...replayed, ...state.notes];
					if (!notes.length) return undefined;
					state.notes = [];
					state.given = currentEntryId ? { entryId: currentEntryId, notes } : undefined;
					state.taken = notes;
					return threadNotesContext(notes);
				});
			},
			returnNotes() {
				return inSessionQueue(state, async () => {
					let taken = state.taken;
					state.taken = undefined;
					if (!taken?.length) return;
					// Back where the next turn takes them, and not given again by a Retry as well.
					state.notes = [...taken, ...state.notes];
					state.given = undefined;
				});
			},
			async finishTurn(requestEntryId, turnEntries) {
				let point: EntryForkPoint = {
					...(state.atomicEntries?.length ? { atomicLeafId: state.atomicLeafId ?? null } : {}),
					...(state.lastRemoteTurn ? { remote: { ...state.lastRemoteTurn } } : {}),
				};
				if (point.atomicLeafId !== undefined || point.remote !== undefined) {
					if (requestEntryId) state.entryForks[requestEntryId] = { ...point };
					for (let entry of turnEntries) {
						// A thread's answer copied into Chat meanwhile is not this session's.
						if (entry.author.kind !== "system" && entry.fromThread === undefined) {
							state.entryForks[entry.id] = { ...point };
						}
					}
				}
				await saveTopSessionState(context, state, override);
			},
		},
		onSessionMetaChanged: () => saveTopSessionState(context, state, override),
	};
}

/**
 * How a thread's Planner tells the Chat Planner of its own document what a person decided in the
 * thread. The note is saved with the document's Chat session before any turn can be given it or
 * the Planner is told it was sent, and waits there for the Chat Planner's next turn.
 */
function tellChat(
	topContext: Chat.Room,
	managed: ManagedThread,
	override?: ThreadPersistence,
): TellChat {
	return async request => {
		let state = channelState(topContext.chat);
		if (!state.loaded) await ensureLoaded(topContext, override);
		let note = threadNote(
			request,
			{
				rootId: managed.record.rootId,
				root: managed.record.root,
				entries: managed.chat.entries,
				requester: managed.chat.activeRequest?.handle,
			},
			{
				asked: new Set(managed.record.askedQuestions ?? []),
				answeredBy: id => {
					let record = topContext.plan.records.get(id);
					return record?.status === "answered" ? record.resolver ?? "" : undefined;
				},
				noted: new Set([
					...state.notedQuestions,
					...state.staged.flatMap(value => value.question ? [value.question] : []),
				]),
			},
			state.notes.length + state.staged.length,
			nowSeconds(),
		);
		state.staged.push(note);
		try {
			await saveTopSessionState(topContext, state, override, note);
		} catch (err) {
			console.error("[chat] could not save a thread's note to the Chat Planner:", err);
			throw new Error("The note could not be saved. Nothing was sent.", { cause: err });
		} finally {
			state.staged = state.staged.filter(value => value.id !== note.id);
		}
		return NOTE_SENT;
	};
}

function buildThreadRoom(
	topContext: Chat.Room,
	managed: ManagedThread,
	override?: ThreadPersistence,
): Chat.Room {
	let wrappedServer = wrapThreadServer(topContext, managed, override);
	return {
		investigations: topContext.investigations,
		chat: managed.chat,
		plan: topContext.plan,
		server: wrappedServer,
		room: topContext.room,
		config: topContext.config,
		decide: topContext.decide,
		auth: topContext.auth,
		claimantSessionId: topContext.claimantSessionId,
		...(topContext.person ? { person: topContext.person } : {}),
		repository: topContext.repository,
		plannerNotAttached: topContext.plannerNotAttached,
		aiAccount: topContext.aiAccount,
		plannerStarting: topContext.plannerStarting,
		// A reply in a thread is the document's conversation too: alone, it goes to the Planner.
		people: topContext.people,
		steers: topContext.steers,
		// A thread's turn runs on its own payer's accounts, and takes no one else's message mid-run.
		perPerson: topContext.perPerson,
		...(topContext.plannerRefusal ? { plannerRefusal: topContext.plannerRefusal } : {}),
		// A thread's waiting message is its sender's request as much as one in Chat is.
		writes: topContext.writes,
		signedIn: topContext.signedIn,
		activeOwner: topContext.activeOwner,
		openPlannerSession: topContext.openPlannerSession,
		modelChoice: topContext.modelChoice,
		sessionChoice: topContext.sessionChoice,
		commands: topContext.commands,
		fileExists: topContext.fileExists,
		readsImages: topContext.readsImages,
		ownerAvailable: topContext.ownerAvailable,
		references: topContext.references,
		hold: topContext.hold,
		children: topContext.children,
		createDocument: topContext.createDocument,
		orchestrate: topContext.orchestrate,
		// A reaction saves the transcript it is about to make, before it changes the live one.
		persist: async next => {
			await saveThreadRecord(topContext, managed, override, next?.().entries);
		},
		threadRoot: managed.record.rootId,
		...(topContext.tellAccount ? { tellAccount: topContext.tellAccount } : {}),
		tellChat: tellChat(topContext, managed, override),
		threadAsked: ids => {
			let asked = new Set(managed.record.askedQuestions ?? []);
			if (ids.every(id => asked.has(id))) return;
			managed.record.askedQuestions = [...new Set([...asked, ...ids])];
			saveThreadRecord(topContext, managed, override).catch(err =>
				console.error("[chat] could not save the Decision cards a thread asked:", err)
			);
		},
		sessionForks: {
			prepareTurn(currentEntryId, retry) {
				let forkState = managed.record.forkState;
				// A Retry forks where the thread stood before the message's failed attempt, never from it.
				if (currentEntryId !== undefined) {
					let before = managed.beforeTurn.get(currentEntryId);
					if (retry && before) {
						delete forkState.atomicEntries;
						delete forkState.atomicLeafId;
						delete forkState.remoteFrom;
						Object.assign(forkState, structuredClone(before));
					} else if (!before) {
						managed.beforeTurn.set(
							currentEntryId,
							structuredClone({
								...(forkState.atomicEntries ? { atomicEntries: forkState.atomicEntries } : {}),
								...(forkState.atomicLeafId !== undefined
									? { atomicLeafId: forkState.atomicLeafId }
									: {}),
								...(forkState.remoteFrom ? { remoteFrom: forkState.remoteFrom } : {}),
							}),
						);
					}
				}
				let hasAtomic = !!forkState.atomicEntries?.length;
				let hasRemote = !!forkState.remoteFrom;
				let untrackedEntries = [
					...managed.untrackedAfterFork,
					...managed.chat.entries.filter(
						entry =>
							entry.id !== currentEntryId
							&& entry.author.kind === "member"
							&& entry.to !== "planner",
					),
				];
				let fork: PlannerForkHooks = {
					...(hasAtomic
						? {
							atomicEntries: forkState.atomicEntries,
							atomicLeafId: forkState.atomicLeafId,
						}
						: {}),
					onAtomicEntries: (entries, leafId) => {
						forkState.atomicEntries = entries as JsonValue[];
						forkState.atomicLeafId = leafId;
					},
					...(hasRemote ? { remoteFrom: { ...forkState.remoteFrom! } } : {}),
					onRemoteTurn: point => {
						managed.lastRemoteTurn = point;
						forkState.remoteFrom = { ...point };
					},
				};
				return {
					fork,
					skipBootstrap: hasAtomic || hasRemote,
					untrackedEntries,
				};
			},
			async finishTurn() {
				// Once the first forked turn finishes, trailing room messages before the root are in context.
				managed.untrackedAfterFork = [];
				await saveThreadRecord(topContext, managed, override);
			},
		},
		onSessionMetaChanged: () => saveThreadRecord(topContext, managed, override),
	};
}

async function ensureThreadForRoot(
	topContext: Chat.Room,
	state: ChannelThreads,
	rootId: string,
	handle: string,
	createIfMissing: boolean,
	override?: ThreadPersistence,
): Promise<{ managed?: ManagedThread; root?: Wire.Entry }> {
	let existing = state.threads.get(rootId);
	let rootIndex = topContext.chat.entries.findIndex(entry => entry.id === rootId);
	let liveRoot = rootIndex >= 0 ? Chat.publicEntry(topContext.chat.entries[rootIndex]!) : undefined;
	if (existing) {
		if (liveRoot) existing.record.root = liveRoot;
		return { managed: existing, root: existing.record.root };
	}
	if (!liveRoot) return {};
	if (!createIfMissing) return { root: liveRoot };

	let { forkState, untrackedAfterFork } = buildInitialFork(
		state,
		topContext.chat.entries,
		rootIndex,
	);
	let record: ChatThreadRecord = {
		channelId: topContext.room,
		rootId,
		root: liveRoot,
		forkedAt: nowSeconds(),
		createdBy: handle,
		entries: [],
		compactions: [],
		forkState,
		updatedAt: new Date(),
	};
	let persistence = resolvePersistence(topContext, override);
	if (persistence) {
		await persistence.store.putThread(persistence.lease(), record);
	}
	let managed = buildManagedThread(topContext.chat, record);
	managed.untrackedAfterFork = untrackedAfterFork;
	state.threads.set(rootId, managed);
	return { managed, root: liveRoot };
}

/** Send thread summaries and top-level usage/compactions to a newly joined socket. */
export async function greetThreads(
	topContext: Chat.Room,
	ws: Socket,
	override?: ThreadPersistence,
): Promise<void> {
	if (topContext.rootChannelId) return;
	let state = await ensureLoaded(topContext, override);
	let summaries: Wire.ThreadSummary[] = [];
	for (let managed of state.threads.values()) {
		let summary = summarizeThread(
			managed.record.rootId,
			managed.record.forkedAt,
			managed.chat.entries.map(Chat.publicEntry),
		);
		if (summary.replyCount > 0) summaries.push(summary);
	}
	let compactions = topContext.chat.compactions;
	let usage = topContext.chat.usage;
	let compacting = topContext.chat.compacting;
	if (
		summaries.length === 0 && !usage && !compactions?.length && !compacting
	) {
		return;
	}
	tell(ws, {
		kind: "chat:threads",
		ts: 0,
		summaries,
		...(usage ? { usage } : {}),
		...(compactions?.length ? { compactions } : {}),
		...(compacting ? { compacting: true } : {}),
	});
}

/** Answer `chat:thread` for any viewer (or writer creating a thread fork). */
export async function openThread(
	topContext: Chat.Room,
	ws: Socket,
	frame: Request<Wire.OpenThread>,
	canCreate: boolean,
	override?: ThreadPersistence,
): Promise<void> {
	if (topContext.rootChannelId) {
		fail(ws, frame.rid, "this document's Chat is on its root document");
		return;
	}
	if (typeof frame.rootId !== "string" || !frame.rootId || frame.rootId.length > 128) {
		fail(ws, frame.rid, "invalid thread root id");
		return;
	}
	let state: ChannelThreads;
	try {
		state = await ensureLoaded(topContext, override);
	} catch (err) {
		console.error("[chat] could not load threads:", err);
		fail(ws, frame.rid, "could not open thread", PASSING);
		return;
	}
	let result: Awaited<ReturnType<typeof ensureThreadForRoot>>;
	try {
		result = await ensureThreadForRoot(
			topContext,
			state,
			frame.rootId,
			ws.data.handle,
			canCreate && frame.create === true,
			override,
		);
	} catch (err) {
		console.error("[chat] could not initialize thread:", err);
		fail(ws, frame.rid, "could not open thread", PASSING);
		return;
	}
	if (!result.root) {
		fail(ws, frame.rid, "thread root message was not found");
		return;
	}
	let managed = result.managed;
	let opened: Outgoing = {
		kind: "chat:thread",
		ts: 0,
		rootId: frame.rootId,
		root: result.root,
		forkedAt: managed?.record.forkedAt ?? nowSeconds(),
		entries: managed ? managed.chat.entries.map(Chat.publicEntry) : [],
		yours: managed ? Chat.yoursOf(managed.chat, ws) : [],
		...(managed ? { seq: snapshotSeq(managed.chat) } : {}),
		busy: managed?.chat.busy ?? false,
		...(managed?.chat.turn ? { turn: managed.chat.turn } : {}),
		...(managed?.chat.usage ? { usage: managed.chat.usage } : {}),
		...(managed?.chat.compactions?.length ? { compactions: managed.chat.compactions } : {}),
		...(managed?.chat.compacting ? { compacting: true } : {}),
	};
	reply(ws, frame.rid, opened);
}

/**
 * Run a failed turn again for its message: in the top-level Chat, or in the message's thread. A
 * thread's reply also sent to Chat is the thread's to run again, whichever transcript asks.
 */
export async function retryMessage(
	topContext: Chat.Room,
	ws: Socket,
	msg: Request<Wire.Retry>,
	override?: ThreadPersistence,
): Promise<void> {
	let boundTop = bindTopLevel(topContext, override);
	let state = await ensureLoaded(boundTop, override);
	let thread = (msg as { thread?: unknown }).thread;
	if (thread !== undefined && (typeof thread !== "string" || !thread || thread.length > 128)) {
		fail(ws, msg.rid, "invalid thread root id");
		return;
	}
	if (thread === undefined) {
		thread = boundTop.chat.entries.find(entry => entry.id === msg.message)?.fromThread;
	}
	if (thread === undefined) {
		await Chat.retry(boundTop, ws, msg);
		return;
	}
	let managed = state.threads.get(thread as string);
	if (!managed) {
		fail(ws, msg.rid, "thread was not found");
		return;
	}
	// Not before what the thread's restore made of a turn a restart left running is saved: until
	// then, storage says its message's turn runs, and that message keeps its row. Its client asks again.
	if (!await repairedOrRefused(boundTop, managed, ws, msg.rid, override)) return;
	// The answer streams into Chat again, as the failed one did: its turn answers a copied message.
	await Chat.retry(buildThreadRoom(boundTop, managed, override), ws, msg);
}

/**
 * Loads the document's threads, which starts the messages any of them kept waiting in line, as a
 * starting process does for every document with one.
 */
export async function loadLines(
	topContext: Chat.Room,
	override?: ThreadPersistence,
): Promise<void> {
	await ensureLoaded(bindTopLevel(topContext, override), override);
}

/**
 * Ends the messages that wait for the document's machine (`Chat.endWaitingForMachine`), in its Chat
 * and in each of its threads, its threads loaded first. Answers how many ended.
 */
export async function endWaitingForMachine(
	topContext: Chat.Room,
	why: (handle: string) => ClassifiedReason,
	ends?: (entry: Wire.Entry) => boolean,
	override?: ThreadPersistence,
): Promise<number> {
	let boundTop = bindTopLevel(topContext, override);
	let state = await ensureLoaded(boundTop, override);
	let ended = await Chat.endWaitingForMachine(boundTop, why, ends);
	for (let managed of state.threads.values()) {
		if (managed.chat.queue.length === 0) continue;
		if (!await saveRepair(boundTop, managed, override)) continue;
		ended += await Chat.endWaitingForMachine(
			buildThreadRoom(boundTop, managed, override),
			why,
			ends,
		);
	}
	return ended;
}

/**
 * Starts the lines of a document's Chat and its threads, as each stands (`Chat.resume`): its
 * threads loaded first.
 */
export async function resumeLines(topContext: Chat.Room, override?: ThreadPersistence) {
	let boundTop = bindTopLevel(topContext, override);
	let state = await ensureLoaded(boundTop, override);
	Chat.resume(boundTop);
	for (let managed of state.threads.values()) {
		if (!managed.chat.queue.length) continue;
		// Not before what its restore made of a turn a restart left running is saved.
		if (!await saveRepair(boundTop, managed, override)) continue;
		Chat.resume(buildThreadRoom(boundTop, managed, override));
	}
}

export function waitingMessage(topChat: Chat.Chat) {
	for (let thread of channelState(topChat).threads.values()) {
		if (thread.chat.queue[0]) return thread.chat.queue[0];
	}
	return undefined;
}

/**
 * Route a change to one's own message waiting in line (`chat:edit-queued`, `chat:cancel-queued`)
 * to the Chat it waits in: the top-level Chat, or the thread `thread` names.
 */
export async function changeQueued(
	topContext: Chat.Room,
	ws: Socket,
	msg: Request<Wire.EditQueued> | Request<Wire.CancelQueued>,
	override?: ThreadPersistence,
): Promise<void> {
	let boundTop = bindTopLevel(topContext, override);
	let thread = (msg as { thread?: unknown }).thread;
	if (thread === undefined) return Chat.editQueued(boundTop, ws, msg);
	if (typeof thread !== "string" || !thread || thread.length > 128) {
		return fail(ws, msg.rid, "invalid thread root id");
	}
	let state = await ensureLoaded(boundTop, override);
	let managed = state.threads.get(thread);
	if (!managed) return fail(ws, msg.rid, "thread was not found");
	if (!await repairedOrRefused(boundTop, managed, ws, msg.rid, override)) return;
	return Chat.editQueued(buildThreadRoom(boundTop, managed, override), ws, msg);
}

/** Route `chat:send` to either top-level Chat or a forked thread, handling `alsoToChat`. */
/**
 * Whether `requestId` already names a message in another of the document's transcripts than
 * `thread` (Chat's is ""). Who sent each message is kept for the whole document by its id
 * (`Chat.sendersOf`), so no message takes an id another transcript has; a thread message's copy in
 * Chat is that same message.
 */
function takenElsewhere(
	top: Chat.Chat,
	state: ChannelThreads,
	thread: string,
	requestId: unknown,
): boolean {
	if (typeof requestId !== "string") return false;
	let sent = state.sending.get(requestId);
	if (sent !== undefined && sent.thread !== thread) return true;
	if (thread && top.entries.some(entry => entry.id === requestId && entry.fromThread !== thread)) {
		return true;
	}
	for (let [root, managed] of state.threads) {
		if (root !== thread && managed.chat.entries.some(entry => entry.id === requestId)) return true;
	}
	return false;
}

/**
 * Sends to `thread`'s transcript (Chat's is "") under `requestId`, which no other transcript's send
 * can take until the sends to this one under it end: by then its message is in its transcript, or
 * was refused. Called right after `takenElsewhere`, with nothing awaited between them.
 */
async function sendClaimed(
	state: ChannelThreads,
	thread: string,
	requestId: unknown,
	send: () => Promise<void>,
): Promise<void> {
	if (typeof requestId !== "string") return await send();
	let claim = state.sending.get(requestId) ?? { thread, sends: 0 };
	claim.sends++;
	state.sending.set(requestId, claim);
	try {
		await send();
	} finally {
		if (--claim.sends === 0) state.sending.delete(requestId);
	}
}

export async function sendMessage(
	topContext: Chat.Room,
	ws: Socket,
	msg: Request<Wire.Send>,
	override?: ThreadPersistence,
): Promise<void> {
	let boundTop = bindTopLevel(topContext, override);
	let requestId = (msg as { requestId?: unknown }).requestId;
	if (msg.thread === undefined) {
		let state = await ensureLoaded(boundTop, override);
		if (takenElsewhere(boundTop.chat, state, "", requestId)) {
			fail(ws, msg.rid, "chat request id conflicts with existing state");
			return;
		}
		await sendClaimed(state, "", requestId, () => Chat.send(boundTop, ws, msg));
		return;
	}
	if (typeof msg.thread !== "string" || !msg.thread || msg.thread.length > 128) {
		fail(ws, msg.rid, "invalid thread root id");
		return;
	}
	if (topContext.rootChannelId) {
		fail(ws, msg.rid, "this document's Chat is on its root document");
		return;
	}
	let state = await ensureLoaded(boundTop, override);
	let { managed } = await ensureThreadForRoot(
		boundTop,
		state,
		msg.thread,
		ws.data.handle,
		true,
		override,
	);
	if (!managed) {
		fail(ws, msg.rid, "thread root message was not found");
		return;
	}
	// Before its id is checked and claimed, which nothing may come between, as another transcript
	// could take the id meanwhile.
	if (!await repairedOrRefused(boundTop, managed, ws, msg.rid, override)) return;
	if (takenElsewhere(boundTop.chat, state, msg.thread, requestId)) {
		fail(ws, msg.rid, "chat request id conflicts with existing state");
		return;
	}
	let also = msg.alsoToChat === true && typeof requestId === "string"
		&& !managed.copied.has(requestId);
	if (also) managed.copyNext.add(requestId as string);
	let tRoom = buildThreadRoom(boundTop, managed, override);
	await sendClaimed(state, msg.thread, requestId, async () => {
		try {
			await Chat.send(tRoom, ws, msg);
		} finally {
			if (also) managed.copyNext.delete(requestId as string);
		}
	});
	let copy = also
		? boundTop.chat.entries.find(entry => entry.id === requestId && entry.fromThread === msg.thread)
		: undefined;
	if (copy) {
		Chat.copiedToChat(boundTop, ws, copy, typeof msg.focus === "string" ? msg.focus : undefined);
	}
}

/** Route a Stop (`chat:abort`) to a thread or to top-level Chat. */
export async function controlMessage(
	topContext: Chat.Room,
	ws: Socket,
	frame: Request<Wire.Abort>,
	override?: ThreadPersistence,
): Promise<void> {
	let boundTop = bindTopLevel(topContext, override);
	if (frame.thread === undefined) {
		await Chat.abort(boundTop, ws);
		return;
	}
	if (typeof frame.thread !== "string" || !frame.thread || frame.thread.length > 128) {
		fail(ws, frame.rid, "invalid thread root id");
		return;
	}
	let state = await ensureLoaded(boundTop, override);
	let managed = state.threads.get(frame.thread);
	if (!managed) {
		fail(ws, frame.rid, "thread was not found");
		return;
	}
	let tRoom = buildThreadRoom(boundTop, managed, override);
	await Chat.abort(tRoom, ws);
}

/**
 * A thread's room, for what is done to a thread outside `chat:send`: its replies' reactions, and the
 * turn that answers a reaction made in it. With `create`, a thread nobody has opened to write in yet
 * is started at its root, as a first reply would start it.
 */
export async function threadRoomFor(
	topContext: Chat.Room,
	rootId: string,
	handle: string,
	create: boolean,
	override?: ThreadPersistence,
): Promise<Chat.Room | undefined> {
	if (topContext.rootChannelId) return undefined;
	let boundTop = bindTopLevel(topContext, override);
	let state = await ensureLoaded(boundTop, override);
	let { managed } = await ensureThreadForRoot(boundTop, state, rootId, handle, create, override);
	// Nothing is done in a thread before what its restore made of a turn a restart left running is
	// saved: one that can't be yet fails as a passing error, which its caller says as such.
	if (managed && !await saveRepair(boundTop, managed, override)) {
		throw new Error("Chopin couldn't save this thread after its restart yet.");
	}
	return managed && buildThreadRoom(boundTop, managed, override);
}
