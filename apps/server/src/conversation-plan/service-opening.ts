import * as Chat from "../chat/service";
import * as Comments from "../comments/service";
import * as Service from "../plan/service";
import * as Questions from "../questions/service";
import { tell } from "../wire";
import { initialState } from "./domain";

import type { Plan as Wire, Request } from "@chopin/protocol";
import type { Socket } from "../wire";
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
): Promise<boolean> {
	await Service.exclusive(opened, async () => {
		if (!current()) throw new Error("document is unavailable");
		Service.greet(opened, ws, frame);
	});
	await servedMeanwhile();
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
