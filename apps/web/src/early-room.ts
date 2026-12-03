import { safeSessionStorage } from "@chopin/editor/browser-storage";
import { parseDocumentPath } from "@chopin/protocol/document-url";

import { activeActor, actorResolutionNeeded } from "./active-actor";
import { keptCopy } from "./document-cache";
import { documentIntent } from "./document-intent";
import { Wire } from "./wire";

import type { CachedDocument } from "@chopin/editor";
import type { DocumentAddress } from "./document-intent";
import type { WireCallbacks } from "./wire";

/**
 * The document a page opens on, asked for as the page starts.
 *
 * Opening a document used to wait on a chain: the session, then the shell, then the document's
 * record (which names its channel), then the room's connection, then the editor, which asked for
 * the document last. Little of that is work; most of it is each step waiting for the one before.
 * A page whose address is a document now reads the record as its code starts, and once that names
 * the channel opens the room's connection and asks for the document on it, while the session and
 * the shell are still loading. The room takes the connection over when it mounts (`adoptEarlyRoom`),
 * with every frame that arrived on it kept for it in order (`Wire`'s `held`), and the editor takes
 * the document's reply (`takeOpen`).
 *
 * A document this reader opened before is asked for from the copy this browser kept of it
 * (`document-cache.ts`), with that copy's epoch and state vector, so that the reply is only what
 * the copy lacks; the editor starts from that same copy. The copy is read once the session says
 * whose this page is (`signedIn`), so it is never another account's.
 *
 * It is a head start and nothing else. It is made with the page's own cookies before the session
 * is known, so for a reader who is signed out, or may not read the document, its read fails or its
 * connection is refused, and it is dropped without a word: the room makes its own, and says what
 * that says. A connection lost before the room takes it is dropped too, rather than handed over
 * with a gap in it. It is only for the document the page opened on, at the address it was opened
 * at or the document's own, and only for the room that shows that document as the same person:
 * another route, another document's room, or a demo collaborator not settled yet drops it, and so
 * does a room that has not taken it within `UNCLAIMED_MS`. A child's record, which opens with its
 * parent's room, opens no connection.
 */

/** How long a connection opened at the start waits for its room before it is closed. */
export const UNCLAIMED_MS = 30_000;

type Early = {
	/** The address the page opened, and the document's own once its record names it. */
	addresses: DocumentAddress[];
	/** The demo collaborator the connection speaks as, if any. */
	actor?: string;
	channelId?: string;
	wire?: Wire;
	timer: ReturnType<typeof setTimeout>;
	/** The account the session names, once it has answered. */
	account: PromiseWithResolvers<string>;
};

let early: Early | undefined;

/** Start reading the document `pathname` names, and then open its room, if it names one. */
export function openEarlyRoom(pathname: string, search: string): void {
	let route = parseDocumentPath(pathname);
	// A child opens with its parent, which is read another way.
	if (!route?.slug || early) return;
	// Who the page speaks as is only settled with the session.
	if (actorResolutionNeeded(search, 0, safeSessionStorage)) return;
	let address = { owner: route.owner, repository: route.repository, slug: route.slug };
	let detail = documentIntent.start(address);
	if (!detail) return;
	let current: Early = {
		addresses: [address],
		actor: activeActor()?.id,
		timer: setTimeout(dropEarlyRoom, UNCLAIMED_MS),
		account: Promise.withResolvers(),
	};
	early = current;
	detail.then(record => {
		if (early !== current) return;
		// A child opens with its parent, whose room is the one that mounts first.
		if (record.channel.parentChannelId) return dropEarlyRoom();
		// The page goes on to show the document at its own address: another case, or its new name.
		current.addresses.push({
			owner: record.repository.owner,
			repository: record.repository.name,
			slug: record.channel.slug,
		});
		current.channelId = record.channel.id;
		let channel = record.channel.id;
		let from = current.account.promise.then(user => keptCopy(user, channel)).then(resumeFrom);
		let wire = new Wire({
			channelId: channel,
			held: true,
			onStatus: status => {
				if (status === "connected") {
					void from.then(open => {
						// Not once the room has taken the connection: its editor may have asked for itself.
						if (early === current) wire.openAhead(open);
					});
				} else if (status !== "connecting") dropEarlyRoom();
			},
		});
		current.wire = wire;
	}, () => {
		if (early === current) dropEarlyRoom();
	});
}

/** The session answered, for `user`: the copy this browser kept for them can be read. */
export function signedIn(user: string): void {
	early?.account.resolve(user);
}

/**
 * What the open sends for a kept copy: the copy, and its state vector in the wire's base64. Nothing
 * without a copy, or for one Yjs can't read, which the open then goes without.
 */
async function resumeFrom(
	copy: CachedDocument | undefined,
): Promise<{ copy: CachedDocument; vector: string } | undefined> {
	if (!copy) return undefined;
	try {
		let Y = await import("yjs");
		let binary = "";
		for (let byte of Y.encodeStateVectorFromUpdate(copy.state)) binary += String.fromCharCode(byte);
		return { copy, vector: btoa(binary) };
	} catch {
		return undefined;
	}
}

/**
 * The connection opened at the start, for the room that shows `channelId`, with that room's own
 * callbacks; nothing if there is none, or it is for another document or another collaborator. Asked
 * once: whatever the answer, the connection is the room's or closed afterwards.
 */
export function adoptEarlyRoom(channelId: string, callbacks: WireCallbacks): Wire | undefined {
	let current = early;
	early = undefined;
	if (!current) return undefined;
	clearTimeout(current.timer);
	let wire = current.wire;
	if (wire && current.channelId === channelId && current.actor === activeActor()?.id) {
		wire.adopt(callbacks);
		return wire;
	}
	wire?.dispose();
	return undefined;
}

/** Close the connection opened at the start unless the page still shows the document it is for. */
export function keepEarlyRoom(
	route: { page: string; owner?: string; repository?: string; slug?: string },
): void {
	let shown = early?.addresses.some(address =>
		route.page === "document" && route.owner === address.owner
		&& route.repository === address.repository && route.slug === address.slug
	);
	if (!shown) dropEarlyRoom();
}

export function dropEarlyRoom(): void {
	let current = early;
	early = undefined;
	if (!current) return;
	clearTimeout(current.timer);
	current.wire?.dispose();
}
