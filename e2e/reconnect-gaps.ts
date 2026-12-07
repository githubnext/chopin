/**
 * What a tab's sockets did across a hand-over, and the gaps that follow from it. The page records
 * the events as they happen, each with the key of the socket that saw it; the pairing of a close
 * with its own reopening is done here, where a unit test can hold it.
 */
export type SocketEvent = {
	/** The page's own clock, in milliseconds. */
	at: number;
	/**
	 * The logical socket stream: its path and the document it is for, never anything that changes.
	 * A make-before-break `/ws/handover` socket shares the room key (`/ws?<channel>`) with the `/ws`
	 * socket it replaces, while preserving its raw `path` and `socket` id for pairing.
	 */
	key: string;
	/** `cut` is a 1012 close, `close` any other close; `restarting` and `hello` are those frames. */
	kind: "open" | "cut" | "close" | "restarting" | "hello";
	/** Raw WebSocket pathname when captured by the observer (e.g. `"/ws"` or `"/ws/handover"`). */
	path?: string;
	/** Per-page WebSocket instance id, used to require a `/ws/handover` open to receive `hello`. */
	socket?: number;
	/** True for an early `session:restarting` pre-connect notice (not the cut's close notice). */
	early?: boolean;
};

export type SocketGap = {
	key: string;
	/** How many sockets of this kind the cut closed. */
	cuts: number;
	/** How many of them opened again. */
	reopened: number;
	/** From the first of the cut closes to the last of the reopenings; undefined while one is missing. */
	closeToOpenMs?: number;
	/** The `session:restarting` frames this kind of socket was sent. */
	restarts: number;
	/** The `session:hello` frames that came after the first of them. */
	hellos: number;
	/** Whether this kind of socket says hello at all: the document's does, the sidebar's does not. */
	greets: boolean;
	/** From the first restart frame to the last hello after it; undefined while one is missing. */
	restartToHelloMs?: number;
};

const byTime = (a: SocketEvent, b: SocketEvent) => a.at - b.at;

/**
 * The gaps of every kind of socket the cut closed. Sockets of one kind cannot be told apart, so
 * the first close is paired with the last opening: the gap of the slowest of them, whichever
 * order they came back in, and never less than the truth. A kind of its own per document keeps a
 * child's socket from standing in for its root's.
 */
export function reconnectGaps(events: SocketEvent[]): SocketGap[] {
	let gaps: SocketGap[] = [];
	for (let key of new Set(events.map(event => event.key))) {
		let mine = events.filter(event => event.key === key).sort(byTime);
		// A `/ws/handover` pre-connect only counts as reopening the room once that exact socket
		// instance receives `session:hello` (becomes authoritative), never merely on `open`.
		let authoritativeHandover = new Set<number>();
		for (let event of mine) {
			if (event.path === "/ws/handover" && event.kind === "hello" && event.socket !== undefined) {
				authoritativeHandover.add(event.socket);
			}
		}
		let isAuthoritativeHandover = (event: SocketEvent) =>
			event.path === "/ws/handover"
			&& event.socket !== undefined
			&& authoritativeHandover.has(event.socket);

		let earlyRestarts = mine.filter(event => event.kind === "restarting" && event.early === true);
		let finalRestarts = mine.filter(event => event.kind === "restarting" && event.early !== true);
		let cuts = mine.filter(event => event.kind === "cut");
		if (cuts.length === 0) {
			// Ordering B / non-1012 restart: Wire promotes S2 on `open` (closing S1 normally) or treats
			// any non-1012 close after an early restart notice as a restart. Every room that received an
			// early handover notice still must produce an authoritative replacement (`hello`) within
			// `limitMs`: never skipping a silent replacement, never charging S1's live drain time on a
			// seamless speculative promotion, and never letting a delayed cold fallback measure from its
			// own open time.
			if (earlyRestarts.length === 0) continue;
			let earlyAt = earlyRestarts[0]!.at;
			let announcedSockets = new Set(
				earlyRestarts.map(event => event.socket).filter((id): id is number => id !== undefined),
			);
			let oldCloses = mine.filter(event =>
				event.kind === "close"
				&& event.at >= earlyAt
				&& (announcedSockets.size === 0
					|| (event.socket !== undefined && announcedSockets.has(event.socket)))
			);
			let handoverOpens = mine.filter(event =>
				event.kind === "open" && event.path === "/ws/handover" && event.at >= earlyAt
			);
			let authoritativeHandoverOpens = handoverOpens.filter(isAuthoritativeHandover);
			let fallbackOpens = mine.filter(event =>
				event.kind === "open" && event.path !== "/ws/handover" && event.at >= earlyAt
			);
			let authoritativeOpens = [
				...authoritativeHandoverOpens,
				...fallbackOpens,
			].sort(byTime).slice(0, earlyRestarts.length);
			// Only an actual speculative promotion where S2 opened while S1 was still live uses S2's
			// opening as the zero-downtime seam. On any non-1012 drop or cold fallback, measure from
			// S1's close (or a failed S2 retirement open, else `earlyAt`) — never from the cold
			// fallback's own open time.
			let seamAt: number;
			if (authoritativeHandoverOpens.length > 0) {
				let promotedAt = authoritativeHandoverOpens[0]!.at;
				let droppedBeforePromote = oldCloses[0] !== undefined && oldCloses[0].at < promotedAt;
				seamAt = droppedBeforePromote ? oldCloses[0]!.at : promotedAt;
			} else {
				let retireTimes = [oldCloses[0]?.at, handoverOpens[0]?.at].filter(
					(value): value is number => value !== undefined,
				);
				seamAt = retireTimes.length > 0 ? Math.min(...retireTimes) : earlyAt;
			}
			let replacementSockets = new Set(
				authoritativeOpens.map(event => event.socket).filter((id): id is number =>
					id !== undefined
				),
			);
			let hellos = mine.filter(event =>
				event.kind === "hello"
				&& event.at >= seamAt
				&& (event.socket === undefined || replacementSockets.has(event.socket))
			).slice(0, earlyRestarts.length);
			gaps.push({
				key,
				cuts: earlyRestarts.length,
				reopened: authoritativeOpens.length,
				...(authoritativeOpens.length === earlyRestarts.length
					? { closeToOpenMs: Math.max(0, authoritativeOpens.at(-1)!.at - seamAt) }
					: {}),
				restarts: earlyRestarts.length,
				hellos: hellos.length,
				greets: mine.some(event => event.kind === "hello"),
				...(hellos.length === earlyRestarts.length && hellos.length > 0
					? { restartToHelloMs: Math.max(0, hellos.at(-1)!.at - seamAt) }
					: {}),
			});
			continue;
		}
		let closedAt = cuts[0]!.at;
		let earlyAt = earlyRestarts[0]?.at;
		let reopened = mine.filter(event =>
			event.kind === "open"
			&& (event.path === "/ws/handover"
				? isAuthoritativeHandover(event) && event.at >= (earlyAt ?? closedAt)
				: event.at >= closedAt)
		).slice(0, cuts.length);
		let restarts = finalRestarts.length > 0 ? finalRestarts : earlyRestarts;
		// When only an early notice preceded the cut (no final restart frame), measure hello from
		// the cut rather than the speculative early notice while S1 was still serving.
		let restartedAt = finalRestarts.length > 0
			? finalRestarts[0]!.at
			: (earlyRestarts.length > 0 ? closedAt : undefined);
		let hellos = restartedAt === undefined
			? []
			: mine.filter(event =>
				event.kind === "hello"
				&& (isAuthoritativeHandover(event)
					? event.at >= (earlyAt ?? restartedAt)
					: event.at >= restartedAt)
			).slice(0, restarts.length);
		gaps.push({
			key,
			cuts: cuts.length,
			reopened: reopened.length,
			...(reopened.length === cuts.length
				? { closeToOpenMs: Math.max(0, reopened.at(-1)!.at - closedAt) }
				: {}),
			restarts: restarts.length,
			hellos: hellos.length,
			greets: mine.some(event => event.kind === "hello"),
			...(restartedAt !== undefined && hellos.length === restarts.length && hellos.length > 0
				? { restartToHelloMs: Math.max(0, hellos.at(-1)!.at - restartedAt) }
				: {}),
		});
	}
	return gaps;
}

/** Everything about the gaps that is wrong, one line each; empty when none is. */
export function reconnectProblems(gaps: SocketGap[], limitMs: number): string[] {
	let problems: string[] = [];
	for (let gap of gaps) {
		if (gap.reopened < gap.cuts) {
			problems.push(`${gap.key}: closed ${gap.cuts} time(s) and opened again ${gap.reopened}`);
		} else if (gap.closeToOpenMs! > limitMs) {
			problems.push(
				`${gap.key}: opened again ${gap.closeToOpenMs} ms after it closed, over the ${limitMs} ms allowed`,
			);
		}
		if (gap.greets && gap.restarts > 0 && gap.hellos < gap.restarts) {
			problems.push(
				`${gap.key}: ${gap.restarts} restart frame(s) and ${gap.hellos} hello(s) after them`,
			);
		} else if (gap.restartToHelloMs !== undefined && gap.restartToHelloMs > limitMs) {
			problems.push(
				`${gap.key}: hello came ${gap.restartToHelloMs} ms after the restart frame, over the ${limitMs} ms allowed`,
			);
		}
	}
	return problems;
}
