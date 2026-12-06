import { useCallback, useEffect, useRef, useState } from "react";

import {
	awaitingRetry,
	emptyResyncQueue,
	newlyWatched,
	planDecisionWatch,
	requestResync,
	retryDecisionWatch,
	retryDelay,
	settleDecisionWatch,
	takeResyncs,
	unwatchedDecisionWatch,
} from "./sidebar-decision-watch";
import { Wire } from "./wire";

import type { Sidebar } from "@chopin/protocol";
import type { ResyncQueue, WatchLedger } from "./sidebar-decision-watch";

type Handlers = {
	onCounts: (counts: Sidebar.Decisions) => void;
	onSnapshot: (snapshot: Sidebar.Snapshot) => void;
	/** A watched repository's documents changed: one was created, renamed, archived, restored or deleted. */
	onCatalogue: (change: Sidebar.Catalogue) => void;
	/** A document's open decision cards changed, which the Decisions inbox reads again. */
	onCards?: (change: Sidebar.Cards) => void;
	/** The socket is back after a loss: anything sent meanwhile was missed. */
	onReconnect?: () => void;
	/** A recheck of the person's access dropped these repositories. */
	onUnwatched?: (repositoryIds: string[]) => void;
	/** The server answered a watch: which repositories it watches, refused or couldn't check. */
	onWatched?: (reply: Sidebar.Watched) => void;
	/**
	 * The socket began watching these repositories on this connection. Nothing was sent of their
	 * documents before it did, so a document created, renamed, archived or deleted in between was
	 * missed: read them again.
	 */
	onWatching?: (repositoryIds: string[]) => void;
};

/**
 * Keep the Projects sidebar's decision counts and documents live through its own socket,
 * whether or not a document is open, watching every repository the sidebar shows. Returns a
 * function that asks for a fresh snapshot of a repository whose total conflicts.
 */
export function useSidebarDecisions(
	repositories: Sidebar.WatchedRepository[],
	handlers: Handlers,
): (repositoryId: string) => void {
	let [wire, setWire] = useState<Wire>();
	let [connection, setConnection] = useState(0);
	let [retry, setRetry] = useState(0);
	let latestHandlers = useRef(handlers);
	latestHandlers.current = handlers;
	let latestRepositories = useRef(repositories);
	latestRepositories.current = repositories;
	let latestWire = useRef<Wire | undefined>(undefined);
	latestWire.current = wire;
	let ledger = useRef<WatchLedger>(new Map());
	let generation = useRef(0);
	let retryAttempts = useRef(0);
	let retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	let resyncs = useRef<ResyncQueue>(emptyResyncQueue());
	let resyncTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	let connections = useRef(0);
	/** Repositories the server said it watches on this connection. */
	let watching = useRef(new Set<string>());

	useEffect(() => {
		let socket = new Wire({
			sidebar: true,
			onStatus: status => {
				generation.current++;
				ledger.current = new Map();
				watching.current = new Set();
				resyncs.current = emptyResyncQueue();
				clearTimeout(retryTimer.current);
				retryTimer.current = undefined;
				clearTimeout(resyncTimer.current);
				resyncTimer.current = undefined;
				if (status === "connected") {
					setConnection(current => current + 1);
					if (connections.current++ > 0) latestHandlers.current.onReconnect?.();
				}
			},
		});
		let unsubscribe = [
			socket.on<Sidebar.Decisions>("sidebar:decisions", frame => {
				latestHandlers.current.onCounts(frame);
			}),
			socket.on<Sidebar.Snapshot>("sidebar:snapshot", frame => {
				latestHandlers.current.onSnapshot(frame);
			}),
			socket.on<Sidebar.Catalogue>("sidebar:catalogue", frame => {
				latestHandlers.current.onCatalogue(frame);
			}),
			socket.on<Sidebar.Cards>("sidebar:cards", frame => {
				latestHandlers.current.onCards?.(frame);
			}),
			socket.on<Sidebar.Unwatched>("sidebar:unwatched", frame => {
				ledger.current = unwatchedDecisionWatch(ledger.current, frame.repositoryIds);
				for (let repositoryId of frame.repositoryIds) watching.current.delete(repositoryId);
				latestHandlers.current.onUnwatched?.(frame.repositoryIds);
			}),
		];
		setWire(socket);
		return () => {
			for (let stop of unsubscribe) stop();
			clearTimeout(retryTimer.current);
			retryTimer.current = undefined;
			clearTimeout(resyncTimer.current);
			resyncTimer.current = undefined;
			socket.dispose();
			setWire(undefined);
		};
	}, []);

	useEffect(() => {
		if (!wire?.connected) return;
		let plan = planDecisionWatch(ledger.current, repositories);
		ledger.current = plan.ledger;
		let sentIn = generation.current;
		for (let repositoryIds of plan.unwatch) {
			for (let repositoryId of repositoryIds) watching.current.delete(repositoryId);
			wire.send("sidebar:unwatch", { repositoryIds });
		}
		for (let frame of plan.frames) {
			wire.ask<Sidebar.Watched>("sidebar:watch", { repositories: frame.repositories })
				.catch(() => undefined)
				.then(reply => {
					if (generation.current !== sentIn) return;
					ledger.current = settleDecisionWatch(ledger.current, frame, reply);
					if (reply) {
						let started = newlyWatched(ledger.current, watching.current, reply);
						for (let repositoryId of started) watching.current.add(repositoryId);
						latestHandlers.current.onWatched?.(reply);
						if (started.length > 0) latestHandlers.current.onWatching?.(started);
					}
					if (!awaitingRetry(ledger.current)) {
						retryAttempts.current = 0;
						return;
					}
					if (retryTimer.current) return;
					retryTimer.current = setTimeout(() => {
						retryTimer.current = undefined;
						if (generation.current !== sentIn) return;
						ledger.current = retryDecisionWatch(ledger.current);
						setRetry(current => current + 1);
					}, retryDelay(retryAttempts.current++));
				});
		}
	}, [connection, repositories, retry, wire]);

	let flushResyncs = useCallback(() => {
		let socket = latestWire.current;
		if (!socket?.connected) return;
		let plan = takeResyncs(
			resyncs.current,
			ledger.current,
			latestRepositories.current,
			Date.now(),
		);
		resyncs.current = plan.queue;
		// The watch reply needs no settling: the ledger already holds these repositories.
		for (let repositories of plan.frames) {
			socket.ask<Sidebar.Watched>("sidebar:watch", { repositories }).catch(() => undefined);
		}
		if (plan.wait === undefined || resyncTimer.current) return;
		resyncTimer.current = setTimeout(() => {
			resyncTimer.current = undefined;
			flushResyncs();
		}, plan.wait);
	}, []);

	return useCallback((repositoryId: string) => {
		resyncs.current = requestResync(resyncs.current, repositoryId);
		flushResyncs();
	}, [flushResyncs]);
}
