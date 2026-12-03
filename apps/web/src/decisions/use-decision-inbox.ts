/**
 * The Decisions inbox's list, kept live for the whole navigation: read whole as it starts and
 * after the sidebar socket reconnects or a repository's documents change, and one document at a
 * time when the socket says its cards changed (`Sidebar.Cards`). Everything shown, the switch's
 * count included, is this one list, so the count and the rows never disagree.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { documentCards, inboxCards as readInbox, markSeen } from "./inbox-api";
import {
	applyDocumentRead,
	applyWholeRead,
	cardKey,
	cardsLeft,
	EMPTY_INBOX,
	inboxCards,
	sendRead,
	withoutCard,
	withoutRepositories,
} from "./inbox-model";

import type { DecisionInboxCard } from "@chopin/protocol/decision-inbox";
import type { InboxState } from "./inbox-model";

export type DecisionInboxStatus = "loading" | "ready" | "error";

export type DecisionInbox = {
	/** Every open card, newest asked first. */
	cards: readonly DecisionInboxCard[];
	status: DecisionInboxStatus;
	/**
	 * Rises each time a card leaves the list, answered, closed or out of reach: it may be among the
	 * past decisions now. A read that changes nothing, or only adds cards, leaves it.
	 */
	reads: number;
	/** The repositories GitHub last refused the person, whose past decisions leave too. */
	dropped: ReadonlySet<string>;
	/** Read the whole list again. */
	reload: () => void;
	/** The socket says a document's cards changed: read that document again. */
	documentChanged: (channelId: string) => void;
	/**
	 * This browser saved the card at the document's `channelRevision`: it leaves at once unless a
	 * newer read already stands, and its document is read again.
	 */
	saved: (card: DecisionInboxCard, channelRevision?: number) => void;
	/** GitHub refused the person these repositories: their cards leave. */
	dropRepositories: (repositoryIds: string[]) => void;
	/** The card was shown; its dot goes, here and on the person's other browsers. */
	seen: (card: DecisionInboxCard) => void;
	unseen: (card: DecisionInboxCard) => boolean;
};

/** A list older than this is read again when the window comes back into use. */
const STALE_MS = 30_000;
/** Repositories GitHub could not be asked about are asked again after this long. */
const UNAVAILABLE_RETRY_MS = 60_000;
/** Changes to one document within this long are read once, after the last. */
const DOCUMENT_SETTLE_MS = 250;
/** A document read that failed, as while GitHub cannot be asked about it, is asked again. */
const DOCUMENT_RETRY_MS = 30_000;
const SEEN_FLUSH_MS = 400;
const SEEN_BATCH = 100;

function seenMark(card: DecisionInboxCard): string {
	return `${cardKey(card)}@${card.generation}`;
}

export function useDecisionInbox(enabled: boolean): DecisionInbox {
	let [state, setState] = useState<InboxState>(EMPTY_INBOX);
	let [status, setStatus] = useState<DecisionInboxStatus>("loading");
	let [shown, setShown] = useState<ReadonlySet<string>>(() => new Set());
	let [reads, setReads] = useState(0);
	let [dropped, setDropped] = useState<ReadonlySet<string>>(() => new Set());
	let current = useRef(state);
	let commit = useCallback((update: (state: InboxState) => InboxState) => {
		let before = current.current;
		let next = update(before);
		if (next === before) return;
		current.current = next;
		setState(next);
		if (cardsLeft(before, next)) setReads(value => value + 1);
	}, []);

	let whole = useRef<{ running: boolean; again: boolean; at: number }>({
		running: false,
		again: false,
		at: 0,
	});
	let retry = useRef<ReturnType<typeof setTimeout>>(undefined);
	let live = useRef(true);
	useEffect(() => {
		live.current = true;
		return () => {
			live.current = false;
			clearTimeout(retry.current);
		};
	}, []);

	let reload = useCallback(() => {
		let read = whole.current;
		if (read.running) {
			read.again = true;
			return;
		}
		read.running = true;
		read.again = false;
		clearTimeout(retry.current);
		let request = sendRead(current.current);
		current.current = request.state;
		void readInbox().then(
			({ cards, refused, unavailable }) => {
				if (!live.current) return;
				commit(state => applyWholeRead(state, cards, request.sent, unavailable));
				read.at = Date.now();
				setStatus("ready");
				// GitHub's answer can pass, either way: both are asked about again.
				if (unavailable.length > 0 || refused.length > 0) {
					retry.current = setTimeout(reload, UNAVAILABLE_RETRY_MS);
				}
			},
			() => {
				if (!live.current) return;
				// A list already shown stays; only a first read that fails is an error.
				setStatus(status => status === "ready" ? status : "error");
			},
		).finally(() => {
			read.running = false;
			if (read.again && live.current) reload();
		});
	}, [commit]);

	let documents = useRef(new Map<string, { running: boolean; again: boolean; timer?: number }>());
	let readDocument = useCallback((channelId: string) => {
		let reads = documents.current;
		let read = reads.get(channelId) ?? { running: false, again: false };
		reads.set(channelId, read);
		if (read.running) {
			read.again = true;
			return;
		}
		read.running = true;
		read.again = false;
		let request = sendRead(current.current, channelId);
		current.current = request.state;
		void documentCards(channelId).then(
			result => {
				if (!live.current) return;
				commit(state =>
					applyDocumentRead(state, channelId, request.sent, result.channelRevision, result.cards)
				);
			},
			() => {
				// Its cards stay as they were until a read succeeds.
				if (!live.current || read.again || read.timer) return;
				read.timer = window.setTimeout(() => {
					read.timer = undefined;
					readDocument(channelId);
				}, DOCUMENT_RETRY_MS);
			},
		).finally(() => {
			read.running = false;
			if (read.again && live.current) readDocument(channelId);
			else if (!read.timer) reads.delete(channelId);
		});
	}, [commit]);
	let documentChanged = useCallback((channelId: string) => {
		let reads = documents.current;
		let read = reads.get(channelId) ?? { running: false, again: false };
		reads.set(channelId, read);
		window.clearTimeout(read.timer);
		read.timer = window.setTimeout(() => {
			read.timer = undefined;
			readDocument(channelId);
		}, DOCUMENT_SETTLE_MS);
	}, [readDocument]);
	useEffect(() => () => {
		for (let read of documents.current.values()) window.clearTimeout(read.timer);
	}, []);

	let saved = useCallback((card: DecisionInboxCard, channelRevision?: number) => {
		commit(state => withoutCard(state, cardKey(card), channelRevision));
		// Whatever was read of the document before the save is answered too late to stand, even
		// while the read after it waits behind one already on its way.
		current.current = sendRead(current.current, card.channelId).state;
		readDocument(card.channelId);
	}, [commit, readDocument]);
	let dropRepositories = useCallback((repositoryIds: string[]) => {
		commit(state => withoutRepositories(state, repositoryIds));
		setDropped(new Set(repositoryIds));
	}, [commit]);

	let outbox = useRef(new Map<string, DecisionInboxCard>());
	let flushTimer = useRef<number>(undefined);
	let flush = useCallback(() => {
		flushTimer.current = undefined;
		let batch = [...outbox.current.values()].slice(0, SEEN_BATCH);
		for (let card of batch) outbox.current.delete(seenMark(card));
		if (batch.length === 0) return;
		// A mark that cannot be sent leaves the dot on other browsers; this one already took it off.
		void markSeen(
			batch.map(card => ({ channelId: card.channelId, id: card.id, generation: card.generation })),
		).catch(() => {});
		if (outbox.current.size > 0) flushTimer.current = window.setTimeout(flush, SEEN_FLUSH_MS);
	}, []);
	let seen = useCallback((card: DecisionInboxCard) => {
		let mark = seenMark(card);
		setShown(marks => marks.has(mark) ? marks : new Set([...marks, mark]));
		if (card.seen) return;
		outbox.current.set(mark, card);
		flushTimer.current ??= window.setTimeout(flush, SEEN_FLUSH_MS);
	}, [flush]);
	useEffect(() => () => window.clearTimeout(flushTimer.current), []);
	let unseen = useCallback(
		(card: DecisionInboxCard) => !card.seen && !shown.has(seenMark(card)),
		[shown],
	);

	useEffect(() => {
		if (enabled) reload();
	}, [enabled, reload]);
	useEffect(() => {
		if (!enabled) return;
		let revalidate = () => {
			if (document.visibilityState !== "visible") return;
			if (Date.now() - whole.current.at >= STALE_MS) reload();
		};
		window.addEventListener("focus", revalidate);
		document.addEventListener("visibilitychange", revalidate);
		return () => {
			window.removeEventListener("focus", revalidate);
			document.removeEventListener("visibilitychange", revalidate);
		};
	}, [enabled, reload]);

	let cards = useMemo(() => inboxCards(state), [state]);
	return useMemo(() => ({
		cards,
		documentChanged,
		dropped,
		dropRepositories,
		reads,
		reload,
		saved,
		seen,
		status,
		unseen,
	}), [
		cards,
		documentChanged,
		dropped,
		dropRepositories,
		reads,
		reload,
		saved,
		seen,
		status,
		unseen,
	]);
}
