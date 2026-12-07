/**
 * Sending frames.
 *
 * Three shapes, because the distinction matters at every call site: a reply
 * goes to the one socket that asked and carries its `rid`; a relay goes to
 * everyone except the member who caused it, because they already know; a
 * broadcast goes to the whole room because the server decided something.
 *
 * Room membership is Bun's own pub/sub topic, so a relay is one call rather
 * than a loop over a set we would otherwise have to keep correct.
 */

import type { Server, ServerWebSocket } from "bun";
import type { Frame, Outgoing, Session } from "@chopin/protocol";
import type { DemoActor } from "./demo/roster";
import type { DecisionWatch } from "./socket/decision-watch";
import type { SocketOpenChannel } from "./socket/open-channel";
import type { TwoClockMoment } from "./two-clocks";

export type Identity = {
	/** Verified GitHub login. */
	handle: string;
	/** Distinguishes two tabs belonging to the same handle. */
	client: string;
	/** Validated demo actor bound at admission; `handle` is then the roster ID. */
	actor?: DemoActor;
	/** The picture the user table stores for the login; never set for a demo actor. */
	avatarUrl?: string;
};

export type AuthorizationResult = "allowed" | "denied" | "unavailable";

export type SocketData = Identity & {
	sidebar?: undefined;
	room: string;
	channelTitle: string;
	channelSlug: string;
	channelUpdatedAt: string;
	channelDescriptionRevision: number;
	channelDescription?: string;
	channelArchivedAt?: string;
	channelFullWidth?: true;
	canEdit: boolean;
	canManage: boolean;
	principalId: string;
	sessionId: string;
	authorizedUntil: number;
	credential: string;
	repositoryId: string;
	repositoryOwner: string;
	repositoryName: string;
	repositoryDefaultBranch: string;
	/**
	 * When this socket last asked GitHub what its person may do in the repository, the answer it
	 * relies on while `accessHolds` (`socket/access.ts`), by both the wall and the monotonic clock.
	 */
	accessChecked: TwoClockMoment;
	authorizationTimer?: ReturnType<typeof setTimeout>;
	authorizationRefresh?: Promise<AuthorizationResult>;
	/** Settles once the last frame this socket sent has started being handled (`receive`). */
	intake?: Promise<void>;
	closed?: boolean;
	/** The browser asked for Chat's history in pages (`chatPages=1`): it is greeted with the newest. */
	chatPages?: true;
	/** The build of the page that opened this socket (`build`), which tells one tab from it reloaded. */
	build?: string;
	/** The page load that opened this socket (`page`), which tells one tab from it reloaded. */
	page?: string;
	/**
	 * When this socket's page last said its document was in view with focus (`session:focus`), on the
	 * monotonic clock (`viewNow`).
	 */
	focusedAt?: number;
	/** When such a report last kept the document's runner awake (`focusTaken` paces it). */
	focusTakenAt?: number;
	/**
	 * Per-socket one-shot snapshot of the channel row read at `/ws` admission (`admit`), consumed on
	 * this socket's open validation and first `plan:open` only while its mutation epoch holds.
	 */
	openChannel?: SocketOpenChannel;
	/** The channel this socket's last access check read, kept for its next (`accessChannel`). */
	accessChannel?: SocketOpenChannel;
};

export type Socket = ServerWebSocket<SocketData>;

/** The Projects sidebar's socket: authenticated, bound to no room, and watching repositories. */
export type SidebarSocketData = {
	sidebar: true;
	handle: string;
	principalId: string;
	sessionId: string;
	authorizedUntil: number;
	credential: string;
	decisionWatch: DecisionWatch;
	recheckTimer?: ReturnType<typeof setTimeout>;
	closed?: boolean;
};

export type SidebarSocket = ServerWebSocket<SidebarSocketData>;

type Sender = Pick<ServerWebSocket<unknown>, "send">;

/**
 * permessage-deflate for every socket `Bun.serve` accepts, with one compressor shared by all of
 * them and reset after each message, so a socket costs no compression memory of its own.
 *
 * Only frames of at least `COMPRESS_FROM` characters are compressed (see `compress`). Opening a
 * large document sends its whole Yjs state and Chat history, over a megabyte of base64 and JSON
 * that deflate takes to about a sixth; a keystroke's update or a presence frame is a few hundred
 * bytes and gains less than it costs.
 */
export const DEFLATE = { compress: "shared", decompress: "shared" } as const;
export const COMPRESS_FROM = 1024;

function compress(text: string): boolean {
	return text.length >= COMPRESS_FROM;
}

/** Frames are addressed by room, so the topic is simply the room id. */
export function topic(room: string): string {
	return `room:${room}`;
}

function stamp<T extends Outgoing>(frame: T, extra?: Partial<Frame>): string {
	return JSON.stringify({ ...frame, ts: Math.floor(Date.now() / 1000), ...extra });
}

/** Answer one request, on the socket that made it. */
export function reply<T extends Outgoing>(ws: Sender, rid: string, frame: T): void {
	let text = stamp(frame, { rid });
	ws.send(text, compress(text));
}

/**
 * The code of a refusal for a passing reason: the request is fine, and its client sends it again,
 * with the same request id, in a moment. Every refusal of a send that is not final says it.
 */
export const PASSING: Session.Failure["code"] = "temporarily-unavailable";

/** Refuse one request, on the socket that made it. */
export function fail(
	ws: Sender,
	rid: string,
	message: string,
	code?: Session.Failure["code"],
	reason?: Session.Failure["reason"],
): void {
	ws.send(stamp(
		{
			kind: "session:error",
			ts: 0,
			message,
			...(code ? { code } : {}),
			...(reason ? { reason } : {}),
		},
		{ rid },
	));
}

/** Tell one socket something it did not ask for. */
export function tell<T extends Outgoing>(ws: Sender, frame: T): void {
	let text = stamp(frame);
	ws.send(text, compress(text));
}

/**
 * Tell the rest of the room what this member just did.
 *
 * Excludes the sender: they applied it locally before we heard about it, and
 * echoing it back is at best wasted bytes and at worst a second application.
 */
export function relay<T extends Outgoing>(ws: Socket, frame: T): void {
	let text = stamp(frame, { sender: ws.data.handle });
	ws.publish(topic(ws.data.room), text, compress(text));
}

/** Every sidebar socket watching one repository's decision counts. */
export function repositoryTopic(repositoryId: string): string {
	return `repository:${repositoryId}`;
}

/** Tell the whole room something the server decided. */
export function broadcast<T extends Outgoing>(
	server: Server<SocketData>,
	room: string,
	frame: T,
): void {
	let text = stamp(frame);
	server.publish(topic(room), text, compress(text));
}

/** Tell every sidebar socket watching a repository something the server decided. */
export function broadcastRepository<T extends Outgoing>(
	server: Server<SocketData>,
	repositoryId: string,
	frame: T,
): void {
	let text = stamp(frame);
	server.publish(repositoryTopic(repositoryId), text, compress(text));
}
