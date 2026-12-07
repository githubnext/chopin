/**
 * Comments, as a room offers them.
 *
 * A thread marks a phrase and collects what people said about it. Resolving one
 * hides it and reopening brings it back; neither touches the document, so each
 * is a record change that is persisted before anyone is told.
 *
 * A note can be sent to the Planner. That starts, or joins, a turn about the
 * thread; the Planner answers in the thread with `reply_comment`, and whatever
 * it writes in the plan is recorded as the thread's result. The wire's `to`
 * decides whether a note is addressed — never its text.
 *
 * Threads accepted under the earlier lifecycle keep their `<Decision>` and their
 * result anchors, and the agent still owes them a review. Nothing new becomes
 * accepted or dismissed.
 *
 * Where a thread points is not in these frames. A passage moves whenever the
 * plan does, and `plan:anchors` already carries every such relationship as one
 * authoritative snapshot, so putting it here too would be a second source of
 * truth updated on a different schedule.
 */

import { limits, ulid } from "@chopin/dialect";
import { PLANNER_NAME } from "@chopin/protocol/address";

import * as room from "../plan/room";
import * as Chat from "../chat/service";
import * as Store from "./store";
import { address } from "./prompt";
import { broadcast, fail, relay, reply, tell } from "../wire";

import * as Service from "../plan/service";

import type { Server } from "bun";
import type { EditorState } from "lexical";
// `Plan` is the room's plan here; the protocol namespace of the same name is
// aliased so the two cannot be confused at a glance.
import type { Comment as Wire, Plan as Wired, Request } from "@chopin/protocol";
import type { Plan } from "../plan/service";
import type { Socket, SocketData } from "../wire";

export type { Threads } from "./store";

export const create = Store.create;

/** A comment thread as it is stored beside the plan, so it survives a restart. */
export type Record = {
	id: string;
	status: Wire.Status;
	/**
	 * The phrase it marks.
	 *
	 * Rebased with the plan while the thread is tracked, and never frozen: an
	 * accepted thread keeps its prose highlighted, so it has to keep knowing
	 * where that prose is. A resolved thread's passage is recovered on reopen.
	 */
	passage: Wired.Passage;
	notes: Wire.Note[];
	/**
	 * The prose the agent's revision produced. Absent until it anchors it, or
	 * until a turn sent this thread writes something.
	 */
	result?: Wired.AnchorSet;
	/** The marked text as it read when this resolved. Frozen; the passage is not. */
	quote?: string;
	/**
	 * Resolved because an edit took every word it marks. Its passage is the one from before that
	 * edit, so the edit that brings those words back, such as an undo, reopens it.
	 */
	removed?: true;
	resolver?: string;
	/** Unix seconds. */
	at?: number;
	/**
	 * The Planner's turn for the last note sent to it here ended without finishing, after the note
	 * was accepted: kept, so whoever opens the thread later sees it and can send the note again
	 * (`retry`). Cleared once a turn for the thread is accepted again.
	 */
	failed?: true;
	/**
	 * The note sent to the Planner here whose turn this process's stop kept from starting, before
	 * anything of it was sent: the next writer sends it, once (`resume`). Never with `failed`.
	 */
	resend?: Resend;
};

/**
 * A note kept to send again after a writer's stop, and whose turn it is: its sender's, on their
 * account and sign-in, as it would have run.
 */
export type Resend = {
	/** `pending` until a writer takes it, once, durably and before anything is sent (`picked`). */
	state: "pending" | "picked";
	/** The note's id. */
	note: string;
	userId: string;
	handle: string;
	/** The sign-in it was sent from, which its turn is run for. */
	sessionId?: string;
	repository: Chat.Room["repository"];
};

/** A record as it was stored before notes named their author. */
export function normalize(record: Record): Record {
	return { ...record, notes: record.notes.map(Store.normalize) };
}

/** The thread as clients see it. The passage travels on `plan:anchors`. */
function wire(record: Record, plan?: Plan, root?: Root): Wire.Thread {
	return {
		id: record.id,
		status: record.status,
		notes: record.notes,
		...(record.quote !== undefined ? { quote: record.quote } : {}),
		...(record.resolver ? { resolver: record.resolver } : {}),
		...(record.at !== undefined ? { at: record.at } : {}),
		...(plan && working(plan, record.id, root) ? { working: true } : {}),
		...(record.failed ? { failed: true as const } : {}),
	};
}

/**
 * Whether a Planner turn is running or waiting for this thread.
 *
 * Read from the turn and its queue rather than stored, so it cannot outlive
 * them: a restart drops both, and a thread that said otherwise would spin
 * for good. A child's threads are worked on by its root's Chat, so `root`
 * answers for them.
 */
export function working(plan: Plan, id: string, root?: Root): boolean {
	let record = plan.threads.get(id);
	if (record?.status !== "open") return false;
	return root ? root.working(id) : Chat.workingFor(plan.chat, id);
}

/** What a child's comments need of its root's Chat to say whether a thread is worked on. */
type Root = Pick<Chat.RootChat, "working">;

/**
 * What the passage reads as right now.
 *
 * Rebasing is how that question is answered: it resolves the positions and
 * re-cuts the quote from the text they now cover. The rebased passage is kept,
 * because having computed it there is no reason to store the older one. A
 * drifted passage answers with what it last read, which is the best anyone can
 * say about prose that is gone.
 */
function reading(plan: Plan, record: Record): { quote: string; record: Record } {
	let passage = room.rebasePassage(plan.document, record.passage);
	let next: Record = { ...record, passage };
	plan.threads.set(record.id, next);
	return { quote: passage.quote, record: next };
}

// -- relationships ---------------------------------------------------------

/**
 * Whether a thread still points into the document.
 *
 * Dismissed threads, and resolved threads that changed nothing, are hidden, so
 * nobody is shown where they point and their positions are not kept current.
 * A resolved thread recovers its passage from its relative positions and quote
 * when it is reopened. A resolved thread whose turn wrote something keeps
 * pointing at what it wrote, so the margin can still say so.
 */
function tracked(record: Record): boolean {
	if (record.status === "resolved") return !!record.result && record.result.anchors.length > 0;
	return record.status === "open" || record.status === "accepted";
}

/**
 * A thread's relationships, with an entry for one that has never been anchored.
 *
 * An accepted thread with no result is pending: the agent owes a review. An
 * open one is not — there is nothing outstanding until there is a decision.
 */
export function anchors(plan: Plan): Wired.ThreadAnchors[] {
	let out: Wired.ThreadAnchors[] = [];

	for (let record of plan.threads.values()) {
		if (!tracked(record)) continue;

		let accepted = record.status === "accepted";
		out.push({
			thread: record.id,
			subject: record.passage,
			result: record.result ?? {
				anchors: [],
				pending: accepted,
				...(accepted ? { reason: "missing" as const } : {}),
			},
		});
	}

	return out;
}

/** The editor state each plan's threads were last brought forward onto, and the records that left. */
const rebased = new WeakMap<Plan, { state: EditorState; records: WeakSet<Record> }>();

/**
 * Bring every thread forward onto the document as it is now, and say whether any now reads otherwise:
 * its passage or its result.
 *
 * `edit`: a batch that changed only the blocks whose digests were `changed`, from the editor state
 * `before`. A thread brought forward onto `before` and not changed since, none of whose blocks is one
 * of those, reads exactly as it did, and is left as it is.
 */
export function rebase(
	plan: Plan,
	edit?: { before: EditorState; changed: ReadonlySet<string> },
): boolean {
	let last = rebased.get(plan);
	let kept = edit && last?.state === edit.before ? last.records : undefined;
	let records = new WeakSet<Record>();
	let moved = false;
	for (let [id, record] of plan.threads) {
		if (!tracked(record)) continue;
		if (kept?.has(record) && !names(record, edit!.changed)) {
			records.add(record);
			continue;
		}

		let next: Record = {
			...record,
			// Words a batch only moved are found where it moved them for an open thread, which settling
			// would otherwise resolve and the next edit open again where they are found.
			passage: room.rebasePassage(
				plan.document,
				record.passage,
				record.status === "open" ? edit?.before : undefined,
			),
		};

		if (record.result) {
			let anchors = room.rebase(plan.document, record.result.anchors);
			let lost = anchors.some(anchor => anchor.orphaned);
			next.result = {
				...record.result,
				anchors,
				...(lost ? { pending: true, reason: "orphaned" as const } : {}),
			};
		}

		moved ||= JSON.stringify([next.passage, next.result])
			!== JSON.stringify([record.passage, record.result]);
		plan.threads.set(id, next);
		records.add(next);
	}
	rebased.set(plan, { state: plan.document.editor.getEditorState(), records });
	return moved;
}

/** Whether a thread's passage or result names a block whose digest is one of `digests`. */
function names(record: Record, digests: ReadonlySet<string>): boolean {
	return record.passage.blocks.some(block => digests.has(block.digest))
		|| !!record.result?.anchors.some(anchor => digests.has(anchor.digest));
}

/** What one edit did to threads: those it took every word of, and those whose words it brought back. */
export type Settled = { removed: string[]; returned: string[] };

/**
 * Whether an open thread has nothing left in the document.
 *
 * Its subject covers no text, or none of its blocks is left, and nothing its turns wrote is still
 * there. A thread with part of its text, or a block of it, keeps that.
 */
function gone(record: Record): boolean {
	let { passage, result } = record;
	let subject = passage.length === 0
		|| (!!passage.drifted && passage.blocks.every(block => block.orphaned));
	return subject && !result?.anchors.some(anchor => !anchor.orphaned);
}

/** A passage that still covers text, as one taken before an edit is. */
function covers(passage: Wired.Passage | undefined): passage is Wired.Passage {
	return !!passage && passage.length > 0 && !passage.drifted;
}

/**
 * Resolve every open thread an edit left without text, and reopen every thread an edit removed
 * whose words are back. Call after `rebase`, with the threads as they were before the edit, and
 * persist with the edit before `announceSettled`.
 *
 * A thread whose one block the edit replaced, as turning a paragraph into a heading does, follows
 * its words into the block the edit wrote, found among blocks whose digests are not in
 * `blocksBefore`. A removed thread keeps the passage it had before the edit and the words it
 * marked, as a thread somebody resolved keeps its quote. `editor` is who made the edit.
 */
export function settle(
	plan: Plan,
	before: ReadonlyMap<string, Record>,
	editor: string,
	blocksBefore: ReadonlySet<string> = new Set(),
): Settled {
	let removed: string[] = [];
	let returned: string[] = [];

	for (let [id, record] of plan.threads) {
		if (record.status === "open" && gone(record)) {
			let earlier = before.get(id)?.passage;
			let passage = covers(earlier) ? earlier : record.passage;
			let moved = record.passage.drifted
				? room.relocatePassage(plan.document, passage, blocksBefore)
				: undefined;
			if (moved) {
				plan.threads.set(id, { ...record, passage: moved });
				continue;
			}
			plan.threads.set(id, {
				...record,
				passage,
				status: "resolved",
				resolver: editor,
				at: Math.floor(Date.now() / 1000),
				quote: passage.quote,
				removed: true,
			});
			removed.push(id);
			continue;
		}

		if (record.status !== "resolved" || !record.removed || Store.room(plan.threads)) continue;
		let passage = room.recoverPassage(plan.document, record.passage);
		if (!passage) continue;
		let next: Record = { ...record, status: "open", passage };
		delete next.at;
		delete next.quote;
		delete next.removed;
		delete next.resolver;
		plan.threads.set(id, next);
		returned.push(id);
	}

	return { removed, returned };
}

/** Tell the room what `settle` did, once it is durable. */
export function announceSettled(
	plan: Plan,
	server: Server<SocketData>,
	roomId: string,
	settled: Settled,
): void {
	for (let id of settled.removed) {
		let record = plan.threads.get(id);
		if (record?.status !== "resolved") continue;
		Store.closed(plan.comments, record);
		broadcast(server, roomId, {
			kind: "comment:resolved",
			ts: 0,
			id,
			status: "resolved",
			resolver: record.resolver ?? "system",
			at: record.at ?? 0,
			quote: record.quote ?? "",
		});
	}
	for (let id of settled.returned) {
		let record = plan.threads.get(id);
		if (record?.status !== "open") continue;
		plan.comments.closed.delete(id);
		broadcast(server, roomId, { kind: "comment:reopened", ts: 0, thread: wire(record, plan) });
	}
}

/**
 * Mark every result as needing review.
 *
 * The passage a decision produced is the thing most likely to have been
 * rewritten, and a link to where it used to be is worse than an admission that
 * nobody has checked.
 */
export function invalidate(plan: Plan, reason: Wired.AnchorReason): void {
	for (let [id, record] of plan.threads) {
		if (record.status !== "accepted" || !record.result) continue;
		plan.threads.set(id, {
			...record,
			result: { ...record.result, pending: true, reason },
		});
	}
}

/** Everything the agent still owes a review on. */
export function outstanding(plan: Plan): Array<{ thread: string; reason: Wired.AnchorReason }> {
	let out: Array<{ thread: string; reason: Wired.AnchorReason }> = [];

	for (let record of plan.threads.values()) {
		if (record.status !== "accepted") continue;
		if (record.result && !record.result.pending) continue;
		out.push({ thread: record.id, reason: record.result?.reason ?? "missing" });
	}

	return out;
}

/** Whether an accepted thread has already been acted on and anchored. */
export function applied(plan: Plan, id: string): boolean {
	let record = plan.threads.get(id);
	return !!record?.result && !record.result.pending;
}

/**
 * Record what a turn wrote as the decision it was asked to act on.
 *
 * The agent is told to say this itself with `anchor_plan`, and when it does
 * that answer is better than this one: it can pick out the two blocks of five
 * that actually came from the decision. But a thread whose result is never
 * anchored points at nothing for good, and the prose it was about is gone by
 * then — rewriting it is what acceptance asked for. So the blocks a turn
 * authored stand in until the agent says otherwise.
 *
 * Not pending: anchors derived from the change itself are as fresh as anchors
 * get. Only applied when nothing trustworthy is already there, so a precise
 * answer from a previous turn is never coarsened by a later guess.
 */
export function attribute(plan: Plan, thread: string, blocks: number[]): void {
	let record = plan.threads.get(thread);
	if (!record || (record.status !== "accepted" && record.status !== "open")) return;
	if (record.status === "accepted" && record.result && !record.result.pending) return;
	if (blocks.length === 0) return;

	try {
		let current = room.digests(plan.document);
		// An open thread can be sent to the Planner more than once, and each
		// turn adds to what it produced rather than replacing it.
		let kept = record.status === "open" && record.result
			? record.result.anchors.filter(anchor => !anchor.orphaned)
			: [];
		let seen = new Set(kept.map(anchor => anchor.digest));
		let anchors: Wired.Anchor[] = [...kept];
		for (let index of blocks) {
			let hash = current[index];
			if (!hash || seen.has(hash)) continue;
			seen.add(hash);
			anchors.push(room.anchorAt(plan.document, index, hash));
		}
		if (anchors.length === kept.length) return;

		plan.threads.set(thread, { ...record, result: { anchors, pending: false } });
	} catch (err) {
		// A decision that cannot be pointed at is worse than one pointed at
		// coarsely, and both are better than a failed edit.
		console.error(`[comments] could not attribute a revision to ${thread}:`, err);
	}
}

/** Record the prose a thread's revision produced. */
export function relate(
	plan: Plan,
	thread: string,
	blocks: Array<{ index: number; digest: string }>,
): string | undefined {
	let record = plan.threads.get(thread);
	if (!record) return `no comment thread ${thread}`;
	if (record.status === "dismissed") return `comment thread ${thread} was dismissed`;

	let current = room.digests(plan.document);
	let found: Wired.Anchor[] = [];

	for (let block of blocks) {
		let hash = current[block.index];
		if (!hash) return `no block at index ${block.index}`;
		if (hash !== block.digest) return `block ${block.index} has changed; read the plan again`;
		found.push(room.anchorAt(plan.document, block.index, hash));
	}

	// An empty list is a real answer: reviewed, and deliberately related to
	// nothing. It is not the same as never having looked.
	// A thread sent to the Planner gathers what each of its turns produced. Only
	// an accepted thread's single revision is replaced outright.
	if (record.status !== "accepted" && record.result) {
		let seen = new Set(found.map(anchor => anchor.digest));
		let kept = record.result.anchors.filter(anchor => !anchor.orphaned && !seen.has(anchor.digest));
		found = [...kept, ...found];
	}
	plan.threads.set(thread, { ...record, result: { anchors: found, pending: false } });
	return undefined;
}

// -- sockets ---------------------------------------------------------------

/** Every thread worth showing, for somebody who has just arrived; `root` for a child. */
export function greet(plan: Plan, ws: Socket, root?: Root): void {
	tell(ws, {
		kind: "comment:sync",
		ts: 0,
		threads: [...plan.threads.values()]
			.filter(tracked)
			.map(record => wire(record, plan, root)),
	});
}

function said(text: string): string | undefined {
	let value = text.trim();
	if (!value) return undefined;
	return value.length > limits.MAX_NOTE ? undefined : value;
}

/** How the Planner is reached, for a note sent to it. Absent for an ordinary note. */
export type Addressed = Chat.Room;

type Admitted =
	| { planner?: Wire.Planner; reservation?: Chat.Reservation }
	| { refused: string; code?: "planner-not-attached" };

/**
 * Whether a note sent to the Planner can be acted on, asked before it is saved.
 *
 * A turn that is running refuses the note rather than saving one nobody will act on (nothing is
 * held for the next turn), as does a remote Planner nobody has attached. A server without a
 * Planner still takes it — it is a comment either way — and says so. A child's note is admitted
 * by its root's Chat, which runs its turn, and refused if the child no longer belongs to a live
 * root.
 */
async function admit(
	msg: { to?: unknown },
	context: Addressed | undefined,
): Promise<Admitted> {
	if (msg.to === undefined) return {};
	if (msg.to !== "planner" || !context) {
		return { refused: `A comment can only be sent to ${PLANNER_NAME}.` };
	}
	if (context.person) await context.plannerStarting?.(context.person.userId).catch(() => {});
	let admitted: Wire.Planner | "busy";
	if (context.root) {
		try {
			// Held from here until its turn starts on the root's Chat, as for a note in a root (below).
			let reserved = await context.root.reserve();
			if (reserved.reservation) return { planner: "running", reservation: reserved.reservation };
			admitted = reserved.admitted;
		} catch (err) {
			console.error("[comments] could not reach the root document's Chat:", err);
			return { refused: `${PLANNER_NAME} can't be reached from this document right now.` };
		}
	} else {
		// Under HARNESS=remote a turn with no Planner attached, or whose machine is away, would
		// never run.
		let unattached = context.config.agent ? await context.plannerNotAttached?.() : undefined;
		if (unattached) return { refused: unattached.message, code: "planner-not-attached" };
		admitted = Chat.admission(context);
		// Held from here until its turn starts: a turn Chopin starts while the note is saved, such as
		// a background job's, never takes its place once the person is told it runs.
		if (admitted === "running") {
			let reservation = Chat.reserveTurn(context);
			if (reservation) return { planner: admitted, reservation };
			admitted = "busy";
		}
	}
	if (admitted === "busy") {
		return {
			refused: `${PLANNER_NAME} is working on something else. Try again when it has finished.`,
		};
	}
	return { planner: admitted };
}

/** Mark a phrase and say the first thing about it. */
export async function start(
	plan: Plan,
	server: Server<SocketData>,
	roomId: string,
	ws: Socket,
	msg: Request<Wire.Start.Ask>,
	context?: Addressed,
): Promise<void> {
	let refuse = (
		reason: "invalid" | "full" | "busy",
		message: string,
		code?: "planner-not-attached",
	) =>
		reply(ws, msg.rid, {
			kind: "comment:start",
			ts: 0,
			ok: false,
			reason,
			message,
			...(code ? { code } : {}),
		});

	let full = Store.room(plan.threads);
	if (full) return refuse("full", full.message);

	let text = said(msg.text);
	if (!text) return refuse("invalid", "A comment needs something in it.");

	let passage: Wired.Passage;
	try {
		passage = room.passageAt(plan.document, msg.blocks, msg.quote, msg.offset, msg.length);
	} catch (err) {
		return refuse("invalid", err instanceof Error ? err.message : "could not mark that passage");
	}

	let admitted = await admit(msg, context);
	if ("refused" in admitted) {
		return refuse(msg.to === "planner" ? "busy" : "invalid", admitted.refused, admitted.code);
	}
	let { reservation } = admitted;

	let first = Store.note(ws.data.handle, text, admitted.planner ? "planner" : undefined);
	let record: Record = { id: ulid(), status: "open", passage, notes: [first] };
	plan.threads.set(record.id, record);
	let finish = async () => {
		reply(ws, msg.rid, {
			kind: "comment:start",
			ts: 0,
			ok: true,
			thread: wire(record),
			...(admitted.planner ? { planner: admitted.planner } : {}),
		});
		relay(ws, { kind: "comment:opened", ts: 0, thread: wire(record) });
		// The passage travels separately, and a card with nothing to highlight is
		// what the room sees until it arrives — so it goes now, not on the next edit.
		Service.anchors(plan, server, roomId);
		if (context && admitted.planner) await send(context, record.id, first, reservation);
		else reservation?.release();
	};
	return Service.persist(plan).then(finish, error => {
		reservation?.release();
		throw error;
	});
}

/** Add to an open thread. */
export async function respond(
	plan: Plan,
	ws: Socket,
	msg: Request<Wire.Reply.Ask>,
	context?: Addressed,
): Promise<void> {
	let refuse = (reason: "invalid" | "busy", message: string, code?: "planner-not-attached") =>
		reply(ws, msg.rid, {
			kind: "comment:reply",
			ts: 0,
			id: msg.id,
			ok: false,
			reason,
			message,
			...(code ? { code } : {}),
		});

	let text = said(msg.text);
	if (!text) return refuse("invalid", "A comment needs something in it.");

	let admitted = await admit(msg, context);
	if ("refused" in admitted) {
		return refuse(msg.to === "planner" ? "busy" : "invalid", admitted.refused, admitted.code);
	}
	let { reservation } = admitted;

	let outcome = Store.reply(
		plan.comments,
		plan.threads,
		msg.id,
		ws.data.handle,
		text,
		admitted.planner ? "planner" : undefined,
	);
	if (!outcome.ok) {
		reservation?.release();
		return reply(ws, msg.rid, { kind: "comment:reply", ts: 0, id: msg.id, ...outcome });
	}

	Store.typing(plan.comments, msg.id, ws.data.client, ws.data.handle, false);
	// A turn for the thread is accepted again: it is no longer the one that failed, and a note kept
	// to send again after a stop is answered by this one instead.
	if (admitted.planner === "running") {
		let record = plan.threads.get(msg.id);
		delete record?.failed;
		if (record?.resend?.state === "pending") delete record.resend;
	}
	let finish = async () => {
		reply(ws, msg.rid, {
			kind: "comment:reply",
			ts: 0,
			id: msg.id,
			ok: true,
			note: outcome.note,
			...(admitted.planner ? { planner: admitted.planner } : {}),
		});
		relay(ws, { kind: "comment:said", ts: 0, id: msg.id, note: outcome.note });
		if (context && admitted.planner) await send(context, msg.id, outcome.note, reservation);
		else reservation?.release();
	};
	return Service.persist(plan).then(finish, error => {
		reservation?.release();
		throw error;
	});
}

/** Tell everyone whether the Planner is on a thread, and why it stopped if it did not finish. */
function announce(
	context: Pick<Addressed, "server" | "room">,
	id: string,
	working: boolean,
	reason?: Wire.Working["reason"],
): void {
	broadcast(context.server, context.room, {
		kind: "comment:working",
		ts: 0,
		id,
		working,
		...(reason ? { reason } : {}),
	});
}

/**
 * Hand a saved note to the Planner.
 *
 * Only after the note is durable and the room has it, so the turn never reads
 * a thread somebody else cannot see. A server without a Planner says so on the
 * thread rather than in Chat: the note is the thing that was asked about.
 *
 * A child's note runs on its root's Chat, the only one, with the child as the
 * turn's focus: the notice goes in the root's transcript and the turn edits the
 * child and answers here.
 */
async function send(
	context: Addressed,
	id: string,
	note: Wire.Note,
	reservation?: Chat.Reservation,
	options: {
		waits?: boolean;
		/** Asked as its turn starts, and again just before its prompt goes out: `false` sends nothing. */
		allowed?: () => Promise<boolean>;
	} = {},
): Promise<void> {
	let { plan, root } = context;
	if (!context.config.agent) {
		reservation?.release();
		return announce(context, id, false, "off");
	}

	let record = plan.threads.get(id);
	if (!record || record.status !== "open") return reservation?.release();
	let { text, said, about } = turn(context, record, note.text);
	// A note kept to send again waits behind a turn that runs; one a person sends now is refused.
	if (!options.waits) about.asked = true;
	if (options.allowed) {
		about.authorize = options.allowed;
		about.sending = options.allowed;
	}
	// Held for it since it was admitted (`admit`): its turn starts in that hold.
	if (reservation) about.reservation = reservation;
	// The turn runs on the AI accounts of whoever sent the note to the Planner.
	if (context.person) about.payer = context.person;
	try {
		await (root
			? root.instruct(Store.speaker(note), text, said, about)
			: Chat.instruct(context, Store.speaker(note), text, said, about));
	} catch (err) {
		reservation?.release();
		console.error("[comments] could not send a comment to the Planner:", err);
		await keepFailed(context, id);
		return announce(context, id, working(plan, id, root), "failed");
	}
	// Only when a turn is now running; a refusal already said why it is not.
	if (working(plan, id, root)) announce(context, id, true);
}

/** What the Planner is told about a thread, and how its turn reports back. */
function turn(
	context: Addressed,
	record: Record,
	note: string,
): { text: string; said: string; about: Chat.Instruction } {
	let { plan, root } = context;
	let id = record.id;
	let quote = reading(plan, record).quote;
	// How many notes the turn could read when it began; set again if a folded turn starts.
	let seen = { notes: record.notes.length };
	let text = address(plan.threads.get(id) ?? record, quote, root ? context.room : undefined);
	let said = `Comment on “${excerpt(quote)}” sent to ${PLANNER_NAME}`;
	let about: Chat.Instruction = {
		thread: id,
		// Resolved before its turn came round: nobody is waiting for it now.
		spent: () => plan.threads.get(id)?.status !== "open",
		started: () => {
			seen.notes = plan.threads.get(id)?.notes.length ?? 0;
		},
		ended: outcome => ended(context, id, outcome, seen.notes),
		comment: { thread: id, excerpt: excerpt(quote), note },
	};
	return { text, said, about };
}

/**
 * The turn a thread was sent to has finished.
 *
 * If the Planner said something but never replied in the thread, its last word
 * in Chat is posted there for it: somebody asked in the thread, so the thread is
 * where they will look. Only when the thread is still open and nothing from the
 * Planner has followed the latest note sent to it.
 */
async function ended(
	context: Addressed,
	id: string,
	outcome: Chat.Ended,
	seen: number,
): Promise<void> {
	let { plan } = context;
	let record = plan.threads.get(id);
	let text = outcome.text?.trim().slice(0, limits.MAX_NOTE);
	if (outcome.status === "done" && record?.status === "open" && text) {
		let last = record.notes.slice(0, seen).findLastIndex(note => note.to === "planner");
		let answered = record.notes.slice(last + 1).some(note => note.author === "planner");
		if (!answered) {
			await post(plan, context.server, context.room, id, text).catch(err => {
				console.error("[comments] could not post the Planner's reply:", err);
			});
		}
	}

	// A turn that never ran while its thread is still open, as when its Chat closed first, left the
	// note it was accepted for unanswered: that is a failure, as one that ran and failed is.
	let failed = outcome.status === "failed"
		|| (outcome.status === "skipped" && record?.status === "open");
	// This process's turn for a note kept to send again is over, however it ended.
	let resent = takenHere(plan).delete(id);
	// One this process's stop kept from starting, with nothing of it sent, waits for the next writer,
	// in the same write that records the stop; not one that was already taken once.
	if (failed && outcome.unsent && !resent && keepToSendAgain(context, id)) {
		await Service.persist(plan).catch(err =>
			console.error("[comments] could not save a comment to send again:", err)
		);
		return announce(context, id, false);
	}
	let reason = outcome.status === "stopped"
		? "stopped" as const
		: failed
		? "failed" as const
		: undefined;
	// Read again: posting its reply awaited, and a rebase meanwhile replaces the record.
	let now = plan.threads.get(id);
	if (failed) await keepFailed(context, id);
	else if (now?.resend) {
		delete now.resend;
		await Service.persist(plan).catch(err =>
			console.error("[comments] could not save that a comment was sent again:", err)
		);
	}
	announce(context, id, false, reason);
}

/** The threads whose kept note this process took (`resume`), each until its turn ends. */
const taken = new WeakMap<Plan, Set<string>>();

function takenHere(plan: Plan): Set<string> {
	let threads = taken.get(plan);
	if (!threads) taken.set(plan, threads = new Set());
	return threads;
}

/**
 * Keep the last note sent to the Planner on an open thread to send again, for whoever sent it.
 * Set at once, so the stop's own commit of the plan carries it if nothing else saves it first. Not
 * for a child's note, which runs on its root's Chat, nor without a sender to run it for.
 */
function keepToSendAgain(context: Addressed, id: string): boolean {
	let record = context.plan.threads.get(id);
	let person = context.person;
	if (!record || record.status !== "open" || record.failed || context.root || !person) return false;
	let note = record.notes.findLast(value => value.to === "planner");
	if (!note) return false;
	record.resend = {
		state: "pending",
		note: note.id,
		userId: person.userId,
		handle: person.handle,
		...(context.claimantSessionId ? { sessionId: context.claimantSessionId } : {}),
		repository: context.repository,
	};
	return true;
}

/** Whether any thread keeps a note to send again. */
export function resending(plan: Plan): boolean {
	return [...plan.threads.values()].some(record => record.resend);
}

/**
 * Send each note a writer's stop kept from its turn (`Record.resend`), once, for whoever sent it:
 * `open` gives the Chat as theirs. A note another process took and never finished fails, with
 * Retry, since it may have been sent. One whose thread was resolved, or that a later note to the
 * Planner answers, is forgotten. Before it is sent its sender must still be able to write to the
 * repository and still be signed in; it waits while that can't be told, or while no Planner is
 * attached, and fails, with Retry, when they can't. Taken in a write of its own before anything is
 * sent, which a writer whose lease has moved on cannot make: it then sends nothing.
 */
export async function resume(plan: Plan, open: (mark: Resend) => Addressed): Promise<void> {
	for (let record of plan.threads.values()) {
		if (record.resend && !takenHere(plan).has(record.id)) await resendOne(plan, record.id, open);
	}
}

async function resendOne(
	plan: Plan,
	id: string,
	open: (mark: Resend) => Addressed,
): Promise<void> {
	// Rebasing replaces a thread's record with a moved copy that keeps the same mark, at any await:
	// every step reads, and writes, the record as it is now.
	let current = () => plan.threads.get(id);
	let mark = current()?.resend;
	if (!mark) return;
	let context = open(mark);
	let still = () => current()?.resend === mark && !takenHere(plan).has(id);
	let forget = async () => {
		let record = current();
		if (!record || !still()) return;
		delete record.resend;
		await Service.persist(plan).catch(err =>
			console.error("[comments] could not forget a comment kept to send again:", err)
		);
	};
	let failNow = async () => {
		if (!still()) return;
		await keepFailed(context, id);
		announce(context, id, false, "failed");
	};
	let lastSent = () => current()?.notes.findLast(value => value.to === "planner");
	if (current()?.status !== "open") return forget();
	if (mark.state === "picked") return failNow();
	let note = current()?.notes.find(value => value.id === mark.note);
	if (!note || lastSent()?.id !== note.id) return forget();
	if (!context.config.agent) return;
	let writes = context.writes
		? await context.writes(mark.userId, mark.sessionId, mark.handle).catch(() => undefined)
		: true;
	let signedIn = context.signedIn
		? await context.signedIn(mark.userId, mark.sessionId).catch(() => undefined)
		: "live";
	if (writes === undefined || signedIn === undefined || signedIn === "pending") return;
	if (writes === false || signedIn !== "live") return failNow();
	// Asked again as its turn starts, which may be after a turn that runs now, and just before its
	// prompt goes out: not for a sender who can't by then, as for a Chat message a restart sent back.
	let allowed = async () => {
		let may = context.writes
			? await context.writes(mark.userId, mark.sessionId, mark.handle).catch(() => undefined)
			: true;
		let live = context.signedIn
			? await context.signedIn(mark.userId, mark.sessionId).catch(() => undefined)
			: "live";
		return may === true && live === "live";
	};
	if (await context.plannerNotAttached?.()) return;
	let record = current();
	if (!record || !still() || record.status !== "open" || lastSent()?.id !== note.id) return;
	// Held for it from here when nothing runs; otherwise it waits behind the turn that does.
	let reservation = Chat.admission(context) === "running" ? Chat.reserveTurn(context) : undefined;
	takenHere(plan).add(id);
	let picked: Resend = { ...mark, state: "picked" };
	record.resend = picked;
	try {
		await Service.persist(plan);
	} catch (err) {
		takenHere(plan).delete(id);
		let now = current();
		if (now?.resend === picked) now.resend = mark;
		reservation?.release();
		console.error("[comments] could not take a comment to send again:", err);
		return;
	}
	await send(context, id, note, reservation, { waits: !reservation, allowed });
}

/**
 * A turn for an open thread failed after its note was accepted: the thread keeps that, durably,
 * so it is never only told to whoever was there, and anyone can send the note again (`retry`).
 */
async function keepFailed(context: Addressed, id: string): Promise<void> {
	let record = context.plan.threads.get(id);
	if (!record || record.status !== "open" || (record.failed && !record.resend)) return;
	// Never both: a thread offering Retry keeps nothing to send again.
	delete record.resend;
	record.failed = true;
	await Service.persist(context.plan).catch(err =>
		console.error("[comments] could not save that a comment's turn failed:", err)
	);
}

/**
 * Send the last note sent to the Planner on a thread whose turn failed to the Planner again, as
 * that note was: admitted and held for as a new note to the Planner is, and refused as one is,
 * while a turn runs or no Planner is attached. Unlike a new note, it is refused where no Planner
 * runs at all, since it would add nothing. Adds no note. The thread stays failed when it is
 * refused, is no longer failed once the retry is accepted, and fails again, kept so, if its turn
 * does.
 */
export async function retry(
	plan: Plan,
	ws: Socket,
	msg: Request<Wire.Retry.Ask>,
	context?: Addressed,
): Promise<void> {
	let refuse = (
		reason: "invalid" | "busy",
		message: string,
		code?: "planner-not-attached",
	) =>
		reply(ws, msg.rid, {
			kind: "comment:retry",
			ts: 0,
			id: msg.id,
			ok: false,
			reason,
			message,
			...(code ? { code } : {}),
		});
	let nothing = `There is nothing on this thread to send to ${PLANNER_NAME} again.`;
	let failedNote = () => {
		let record = plan.threads.get(msg.id);
		if (!record || record.status !== "open" || !record.failed) return undefined;
		let note = record.notes.findLast(value => value.to === "planner");
		return note ? { record, note } : undefined;
	};
	if (!context || !failedNote()) return refuse("invalid", nothing);

	let admitted = await admit({ to: "planner" }, context);
	if ("refused" in admitted) return refuse("busy", admitted.refused, admitted.code);
	let { reservation } = admitted;
	// A new note is still kept when no Planner runs here; a retry adds no note, so it would do
	// nothing at all, and the thread stays failed.
	if (admitted.planner !== "running") {
		reservation?.release();
		return refuse(
			"invalid",
			`${PLANNER_NAME} isn't running here, so nothing can be sent to it again.`,
		);
	}
	// Read again: the thread may have been resolved, retried or answered meanwhile.
	let found = failedNote();
	if (!found) {
		reservation?.release();
		return refuse("invalid", nothing);
	}
	let { record, note } = found;
	delete record.failed;
	let finish = async () => {
		reply(ws, msg.rid, { kind: "comment:retry", ts: 0, id: msg.id, ok: true, planner: "running" });
		await send(context, msg.id, note, reservation);
	};
	return Service.persist(plan).then(finish, error => {
		record.failed = true;
		reservation?.release();
		throw error;
	});
}

/** Add the Planner's note to an open thread, durably, then tell the room. */
async function post(
	plan: Plan,
	server: Server<SocketData>,
	roomId: string,
	id: string,
	text: string,
): Promise<{ ok: true; note: Wire.Note } | Store.Refusal> {
	let outcome = Store.append(plan.comments, plan.threads, id, Store.answer(text));
	if (!outcome.ok) return outcome;
	try {
		await Service.persist(plan);
	} catch (err) {
		Store.restore(plan.comments, plan.threads, outcome.previous);
		throw err;
	}
	broadcast(server, roomId, { kind: "comment:said", ts: 0, id, note: outcome.note });
	return { ok: true, note: outcome.note };
}

/**
 * The Planner answers in a thread.
 *
 * Only the thread its running turn was sent, `acting`: a turn has no business
 * speaking in a conversation nobody asked it into, and one about a thread
 * resolved since is refused like any other late reply. `plan` is the document
 * holding the thread, which for a child is not the one whose turn is running.
 */
export async function answer(
	plan: Plan,
	server: Server<SocketData>,
	roomId: string,
	thread: string,
	text: string,
	acting: string | undefined,
): Promise<{ ok: true; note: string } | { ok: false; reason: string; message: string }> {
	if (acting !== thread) {
		return {
			ok: false,
			reason: "not-asked",
			message: "You can only reply in the comment thread this turn was sent.",
		};
	}
	let value = said(text);
	if (!value) {
		return {
			ok: false,
			reason: "invalid",
			message: `A reply needs text, at most ${limits.MAX_NOTE} characters.`,
		};
	}
	let outcome = await post(plan, server, roomId, thread, value);
	if (outcome.ok) return { ok: true, note: outcome.note.id };
	return outcome.reason === "resolved"
		? { ok: false, reason: "resolved", message: "The thread was resolved; nobody is waiting." }
		: { ok: false, reason: outcome.reason, message: outcome.message };
}

/** Somebody is, or has stopped, writing a reply. */
export function typing(plan: Plan, ws: Socket, msg: Wire.Typing.Input): void {
	Store.typing(plan.comments, msg.id, ws.data.client, ws.data.handle, msg.writing);
	relay(ws, {
		kind: "comment:typing",
		ts: 0,
		id: msg.id,
		writing: msg.writing,
		client: ws.data.client,
		handle: ws.data.handle,
	});
}

/** Drop a departed member from every thread they were writing in. */
export function away(plan: Plan, ws: Socket): void {
	Store.away(plan.comments, ws.data.client);
}

/**
 * Close a thread.
 *
 * Nothing about the document changes, so the record is the whole of it: change
 * it, persist it, and only then answer and tell the room. A failed write puts
 * the thread back as it was and tells nobody but the sender.
 */
export async function resolve(
	plan: Plan,
	server: Server<SocketData>,
	roomId: string,
	ws: Socket,
	msg: Request<Wire.Resolve.Ask>,
): Promise<void> {
	let held = plan.threads.get(msg.id);
	let quote = held?.status === "open" ? reading(plan, held).quote : "";

	let outcome = Store.resolve(plan.comments, plan.threads, msg.id, ws.data.handle, quote);
	if (!outcome.ok) {
		return reply(ws, msg.rid, { kind: "comment:resolve", ts: 0, id: msg.id, ...outcome });
	}

	try {
		await Service.persist(plan);
	} catch (err) {
		Store.restore(plan.comments, plan.threads, outcome.previous);
		console.error("[comments] could not save a resolved thread:", err);
		return fail(ws, msg.rid, "could not resolve the comment");
	}

	let { at = 0, resolver = ws.data.handle } = outcome.thread;
	reply(ws, msg.rid, { kind: "comment:resolve", ts: 0, id: msg.id, ok: true, resolver, at });
	broadcast(server, roomId, {
		kind: "comment:resolved",
		ts: 0,
		id: msg.id,
		status: "resolved",
		resolver,
		at,
		quote,
	});
	Service.anchors(plan, server, roomId);
}

/**
 * Open a resolved thread again.
 *
 * Its passage was not rebased while it was resolved, so it is brought forward
 * now, before the room is told where it points.
 */
export async function reopen(
	plan: Plan,
	server: Server<SocketData>,
	roomId: string,
	ws: Socket,
	msg: Request<Wire.Reopen.Ask>,
): Promise<void> {
	let outcome = Store.reopen(plan.comments, plan.threads, msg.id);
	if (!outcome.ok) {
		return reply(ws, msg.rid, { kind: "comment:reopen", ts: 0, id: msg.id, ...outcome });
	}

	let record: Record = {
		...outcome.thread,
		passage: room.rebasePassage(plan.document, outcome.thread.passage),
	};
	plan.threads.set(record.id, record);

	try {
		await Service.persist(plan);
	} catch (err) {
		Store.restore(plan.comments, plan.threads, outcome.previous);
		console.error("[comments] could not save a reopened thread:", err);
		return fail(ws, msg.rid, "could not reopen the comment");
	}

	reply(ws, msg.rid, { kind: "comment:reopen", ts: 0, id: msg.id, ok: true, thread: wire(record) });
	broadcast(server, roomId, { kind: "comment:reopened", ts: 0, thread: wire(record) });
	Service.anchors(plan, server, roomId);
}

/** Enough of the passage to recognise it in a line of transcript. */
export function excerpt(quote: string): string {
	let value = quote.replace(/\s+/g, " ").trim();
	if (value.length <= 60) return value;
	let cut = value.slice(0, 60);
	// Back up to a word boundary unless that would discard most of the excerpt.
	let boundary = value[60] === " " ? 60 : cut.lastIndexOf(" ");
	return `${(boundary > 30 ? cut.slice(0, boundary) : cut).replace(/[\s.,;:!?-]+$/, "")}…`;
}
