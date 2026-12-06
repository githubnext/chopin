import * as Chat from "../chat/service";
import * as Comments from "../comments/service";
import * as Service from "../plan/service";
import * as Questions from "../questions/service";
import { PASSING, tell } from "../wire";
import { initialState } from "./domain";

import type { Chat as ChatWire, Plan as Wire, Request, Session } from "@chopin/protocol";
import type { AuthorizationResult, Socket } from "../wire";
import type { Room } from "../rooms";

type OpeningRoom<P> = { plan?: P; opening?: Promise<P> };

/** Complete all setup before exposing a plan to concurrent socket frames. */
export async function publishOpenedPlan<P>(
	room: OpeningRoom<P>,
	opened: P,
	prepare: () => Promise<void> | void,
): Promise<P> {
	await prepare();
	room.plan = opened;
	return opened;
}

/** Preparation owns an unpublished document until close intent has been checked. */
export async function prepareOpenedPlan(
	room: Room,
	opened: Service.Plan,
	prepare: () => Promise<void> | void,
): Promise<Service.Plan> {
	try {
		if (room.closing) throw new Error("document is unavailable");
		await prepare();
		if (room.closing) throw new Error("document is unavailable");
		room.plan = opened;
		return opened;
	} catch (error) {
		try {
			await Service.abortOpening(opened);
		} catch (cleanupError) {
			let failure = new AggregateError(
				[error, cleanupError],
				"document preparation and cleanup failed",
				{
					cause: cleanupError,
				},
			);
			throw failure;
		}
		throw error;
	}
}

/** The most frames a socket may have waiting to be let in (`inTurn`), and bytes of them. */
export const INTAKE_FRAMES = 256;
export const INTAKE_BYTES = 16 * 1024 * 1024;

/** A socket's line of frames waiting to be let in (`inTurn`). */
export type Intake = { intake?: Promise<void>; waiting?: number; waitingBytes?: number };

/**
 * A socket's frame of `size` bytes, let in (`admit`) only once the frame it sent before has been let
 * in and has started being handled, then handled: a socket's frames are taken in the order they
 * came, however long one waited to be let in (an access check, a document still opening). One that
 * is not let in holds up nothing. Resolves false, taking nothing, when the socket already has
 * `INTAKE_FRAMES` frames or `INTAKE_BYTES` waiting: its caller closes it, as one sending too fast.
 */
export async function inTurn<T>(
	socket: Intake,
	size: number,
	admit: () => Promise<T | undefined>,
	handle: (admitted: T) => Promise<void>,
): Promise<boolean> {
	let waiting = socket.waiting ?? 0;
	let bytes = socket.waitingBytes ?? 0;
	if (waiting >= INTAKE_FRAMES || bytes + size > INTAKE_BYTES) return false;
	socket.waiting = waiting + 1;
	socket.waitingBytes = bytes + size;
	let turn = Promise.withResolvers<void>();
	let before = socket.intake;
	socket.intake = turn.promise;
	let admitted: T | undefined;
	try {
		await before;
		admitted = await admit();
	} finally {
		socket.waiting = (socket.waiting ?? 1) - 1;
		socket.waitingBytes = (socket.waitingBytes ?? size) - size;
		// The next frame is let in after this one's handling has started, never before.
		turn.resolve();
	}
	if (admitted !== undefined) await handle(admitted);
	return true;
}

/** What letting a socket's frame in reads of the server (`admitFrame`). */
export type Admitting = {
	/** The cut has begun: the process is handing its rooms over. */
	cutting: () => boolean;
	rooms: (id: string) => Room | undefined;
	deleting: (id: string) => boolean;
	/** Whether a reader may send a frame of this kind. */
	viewer: (kind: string) => boolean;
	access: (ws: Socket, fresh: boolean) => Promise<AuthorizationResult>;
	fail: (ws: Socket, rid: string, message: string, code?: Session.Failure["code"]) => void;
};

/**
 * Frames that change nothing of the document and are over at once (who is typing, where a cursor
 * is, that it is in view with focus): they wait for no other frame, and one sent while the document
 * opens is dropped, not kept.
 */
export const FLEETING = new Set(["chat:typing", "plan:awareness", "session:focus"]);

/**
 * The room a frame is for, once it may be handled there: nothing if the socket is closed, the cut
 * has begun, the room is gone, or the socket may not send it. A document is answered before its
 * Chat is read and is editable while it still opens, so a frame sent meanwhile waits for the open,
 * and is then handled in a room that is whole, once `letIn` finds it still may be.
 */
export async function admitFrame(
	ws: Socket,
	frame: { kind: string; rid?: string },
	at: Admitting,
): Promise<Room | undefined> {
	let ping = frame.kind === "session:ping";
	// The cut has begun: an edit, a message or a request is neither applied nor answered. The
	// client keeps what it sent until a server acknowledges it, and sends it to the next one.
	if (ws.data.closed || (at.cutting() && !ping)) return;
	let room = at.rooms(ws.data.room);
	if (!room) return;
	if (at.deleting(room.id)) {
		if (frame.rid) at.fail(ws, frame.rid, "document is unavailable");
		return;
	}
	if (!at.viewer(frame.kind)) {
		// A typing report shows its writer to the room at once, so it is taken on the socket's current
		// grant, not the one cached since its last check.
		let access = await at.access(ws, frame.kind === "chat:typing");
		if (access === "unavailable") {
			if (frame.rid) at.fail(ws, frame.rid, "authorization is temporarily unavailable", PASSING);
			return;
		}
		if (access === "denied") {
			if (frame.rid) at.fail(ws, frame.rid, "authorization expired");
			ws.close(4403, "authorization expired");
			return;
		}
	}
	if (room.opening && frame.kind !== "plan:open" && !ping) {
		if (FLEETING.has(frame.kind)) return;
		await readyPlan(room).catch(() => undefined);
	}
	return room;
}

/**
 * Whether a frame `admitFrame` let into `room` may still be handled there, checked with nothing awaited
 * between this and its handling: what changed while it waited (its access check, the open) counts.
 * A frame whose socket closed or whose process is cutting over is dropped, as the client sends it
 * again to what serves it next; one whose socket lost its room, whose document is going, or whose
 * socket may no longer send it is refused, so the client is not left waiting on it.
 */
export function letIn(
	ws: Socket,
	frame: { kind: string; rid?: string },
	room: Room,
	at: Admitting,
): boolean {
	if (ws.data.closed || (at.cutting() && frame.kind !== "session:ping")) return false;
	let refused = at.rooms(room.id) !== room || room.members.get(ws.data.client) !== ws
		? "document is unavailable"
		: at.deleting(room.id)
		? "document is unavailable"
		: !ws.data.canEdit && !at.viewer(frame.kind)
		? "repository write access is required"
		: undefined;
	if (refused === undefined) return true;
	if (frame.rid) at.fail(ws, frame.rid, refused);
	return false;
}

type Answering = Pick<Room, "restored" | "answering">;

/**
 * An open starting: `answer`, and every opener who joins before the document is restored, is
 * answered with it as soon as it is (the returned callback, `Service.open`'s `ready`). What an open
 * before it left is dropped.
 */
export function restoring(
	room: Answering,
	answer?: (restored: Service.Plan) => void,
): (restored: Service.Plan) => void {
	room.answering = new Set(answer ? [answer] : []);
	room.restored = undefined;
	return document => {
		room.restored = document;
		let answering = room.answering;
		room.answering = undefined;
		for (let waiting of answering ?? []) waiting(document);
	};
}

/**
 * An opener joining an open under way: answered at once if its document is restored, or as soon as
 * it is. Once the open has settled (`stopAnswering`) it is greeted in full when the plan is open.
 */
export function answerWhenRestored(
	room: Answering,
	answer: (restored: Service.Plan) => void,
): void {
	if (room.restored) answer(room.restored);
	else room.answering?.add(answer);
}

/** The open has settled, opened or failed: nobody is answered with what it restored. */
export function stopAnswering(room: Answering): void {
	room.restored = undefined;
	room.answering = undefined;
}

/** A chat send racing first open must wait for processor attachment. */
export async function readyPlan<P>(room: OpeningRoom<P>): Promise<P | undefined> {
	if (room.opening) await room.opening;
	return room.plan;
}

/** An archive that failed early still has to observe a concurrent first open. */
export async function recoverOpenedPlan<P>(
	room: OpeningRoom<P> | undefined,
): Promise<P | undefined> {
	if (!room) return undefined;
	if (!room.plan) {
		try {
			await room.opening;
		} catch {
			// A failed open left no plan or job coordinator to reattach.
		}
	}
	return room.plan;
}

/**
 * Answer an opener with the document as soon as it is restored, while its Chat is still read
 * (`Service.open`), after `present` (who the document names): the rest of the greeting follows once
 * it is open (`greetJoinedPlan`). The answer is awaited only once the plan is open, so an opener that
 * leaves before then has its refusal given there, not left unhandled, which would stop the server.
 */
export function answerOpen(
	restored: Service.Plan,
	ws: Socket,
	frame: Request<Wire.Open.Ask>,
	current: () => boolean,
	present: () => Promise<void>,
): Promise<void> {
	let answer = (async () => {
		await present();
		await Service.exclusive(restored, async () => {
			// A document whose open failed meanwhile is closed, and nothing of it is sent.
			if (!current() || restored.persistence.closing) throw new Error("document is unavailable");
			Service.greet(restored, ws, frame);
		});
	})();
	answer.catch(() => {});
	return answer;
}

/**
 * One turn of the event loop, I/O included: what other sockets sent meanwhile is served first.
 * Bun runs `setImmediate` callbacks before it reads sockets again, so it would not do.
 */
export function servedMeanwhile(): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, 0));
}

/**
 * The document first, then everything else.
 *
 * The reply and the rest are two turns of the document's queue, with one turn of the event loop
 * between them: building a long Chat's history takes a while, and nobody should wait for it but the
 * person opening it. The queue is not held across that turn, so a change someone makes during it
 * is saved, or refused and undone, before the rest is read: its save is queued ahead of the rest,
 * and a writer undoes a refused change as soon as its save fails. The socket is already subscribed,
 * so what the room is told in between reaches it in order, and the rest, read later, replaces it.
 * An opener `answered` as the document was restored (`answerOpen`) has had the reply, so only the
 * rest is sent.
 *
 * Resolves false when the socket or room is gone after the reply: nothing more is sent.
 */
export async function greetJoinedPlan(
	opened: Service.Plan,
	ws: Socket,
	frame: Request<Wire.Open.Ask>,
	conversationPlan: boolean,
	current: () => boolean,
	root?: Pick<Chat.RootChat, "working">,
	answered = false,
): Promise<boolean> {
	if (!answered) {
		await Service.exclusive(opened, async () => {
			if (!current()) throw new Error("document is unavailable");
			Service.greet(opened, ws, frame);
		});
		await servedMeanwhile();
	}
	return Service.exclusive(opened, async () => {
		// The reply was answered; a socket or room gone since hears of it through its own close.
		if (!current()) return false;
		Questions.greet(opened, ws);
		Comments.greet(opened, ws, root);
		// A child's Chat is its root's. A kept child may still hold what its old
		// Chat derived, so it is shown an empty Conversation instead.
		let child = !!opened.parentChannelId;
		if (!child) Chat.greet(opened.chat, ws);
		if (conversationPlan) {
			tell(ws, {
				kind: "conversation-plan:snapshot",
				ts: 0,
				state: child ? initialState() : opened.conversationPlan,
				jobs: child ? [] : opened.conversationPlanJobs,
			});
		}
		return true;
	});
}

/**
 * Answer a socket's ask for older Chat entries (`chat:page`) from what is committed, in the
 * document's queue as its greeting is: a change whose save is under way is in it only once saved.
 * Resolves false, sending nothing, when the socket or room is gone by then.
 */
export function answerPage(
	opened: Service.Plan,
	ws: Socket,
	ask: Request<ChatWire.PageAsk>,
	current: () => boolean,
): Promise<boolean> {
	return Service.exclusive(opened, async () => {
		if (!current()) return false;
		Chat.page(opened.chat, ws, ask);
		return true;
	});
}

/** Recovery must also settle an attachment after the plan has been published. */
export async function recoverAttachedPlan<P>(
	room: OpeningRoom<P> | undefined,
): Promise<P | undefined> {
	if (room?.opening) {
		try {
			await room.opening;
		} catch {
			// A failed first open must not replace the archive outcome.
		}
	}
	return recoverOpenedPlan(room);
}
