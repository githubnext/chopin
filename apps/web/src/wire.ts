/**
 * The client end of the wire.
 *
 * Three verbs, because that is all anything needs: `on` to watch a kind, `send`
 * to say something, `ask` to say something and be answered. Replies correlate
 * by `rid`, so a request does not need its own reply kind and two requests of
 * the same kind cannot be confused for one another.
 *
 * The URL is derived from `location`, never configured. That is what makes the
 * same build work on localhost, over a LAN address, and through a tunnel.
 */

import { BUILD_PARAM, PAGE_PARAM, REFUSAL_HEADER } from "@chopin/protocol/restart";

import { activeActor } from "./active-actor";
import {
	HANDOVER_PATH,
	handoverPath,
	lossOf,
	quietLeft,
	refusalOf,
	restartDelay,
	restartRetryDelay,
	runningBuild,
} from "./wire-loss";

import type { Session } from "@chopin/protocol";
import type { CachedDocument, EarlyOpen } from "@chopin/editor";

export type Status =
	| "connecting"
	| "connected"
	| "reconnecting"
	| "denied"
	| "deleted"
	| "closed";

export type Unsubscribe = () => void;

/** A request the server refused; `code` marks a refusal to present in full. */
export class WireRefusal extends Error {
	readonly code: Session.Failure["code"];
	/** Why a message to the Planner was refused, beside `planner-not-attached`. */
	readonly reason: Session.Failure["reason"];

	constructor(message: string, code?: Session.Failure["code"], reason?: Session.Failure["reason"]) {
		super(message);
		this.name = "WireRefusal";
		this.code = code;
		this.reason = reason;
	}
}

/**
 * A request that was waiting for its answer when its connection went. `restarting` says the server
 * closed it because it is restarting, which ends within moments: a caller whose request can be made
 * again safely may keep its work and do so, without saying anything.
 */
export class WireLost extends Error {
	readonly restarting: boolean;

	constructor(message: string, restarting = false) {
		super(message);
		this.name = "WireLost";
		this.restarting = restarting;
	}
}

type Frame = { kind: string; ts: number; rid?: string; sender?: string };

type Listener = (frame: never) => void;

type Pending = {
	resolve: (frame: never) => void;
	reject: (error: Error) => void;
};

type WireTarget = { channelId: string } | { sidebar: true };

/** A connection that was lost and is being re-established, and how many attempts have failed. */
export type Outage = { failures: number };

/** What the room tells a connection it takes over (`adopt`): everything but where it goes. */
export type WireCallbacks = {
	onStatus?: (status: Status, reason?: string) => void;
	/**
	 * Told when an outage begins, each time an attempt in it fails, and, with `undefined`, when the
	 * connection opens again. Automatic attempts and a person's both count, and neither a manual
	 * reconnect nor the network coming back resets the count: only a connection that opens does.
	 * A loss the server announced as a restart (close code 1012) raises none for `RESTART_QUIET_MS`,
	 * and the attempts that fail meanwhile are not counted: a restart that is over by then is never
	 * reported, and one that is not is reported then, as any other loss. A refusal ends the quiet at
	 * once and raises none: the server is not coming back for this connection.
	 */
	onOutage?: (outage: Outage | undefined) => void;
	onAuthenticationRequired?: () => void;
	/** The document was deleted; `by` is who deleted it, when the server said. */
	onDeleted?: (by?: string) => void;
};

export type WireOptions = WireTarget & WireCallbacks & {
	/**
	 * Keep every frame that arrives until `release`, for a connection opened before anything that
	 * listens to it exists (`early-room.ts`).
	 */
	held?: boolean;
};

/**
 * The document's open, asked before the provider that applies it existed (`openAhead`).
 *
 * Its reply is answered the moment it arrives, but every frame from it on waits until the provider
 * has applied it (`takeOpen`): an update relayed after the reply means nothing to a document that
 * has not had the reply yet.
 */
type OpenAhead = {
	rid: string;
	reply: Promise<never>;
	/** The copy kept from an earlier visit whose epoch and state vector the open sent. */
	copy?: CachedDocument;
	/** Handed to a provider already, which says when it has applied it. */
	taken: boolean;
	/** The reply's frame, once it has arrived: it and every frame after it are held. */
	arrived?: Frame;
};

type Refusal = { reason: string; authentication: boolean };

const BASE_DELAY = 500;
const MAX_DELAY = 15_000;
/** The least time between attempts that a wake may start. */
const WAKE_GAP = 1000;
/**
 * When, after a loss, one attempt is guaranteed to start.
 *
 * Just inside the 1.5 s grace the page waits out before saying anything
 * (`CONNECTION_GRACE` in the editor), so a short outage reconnects before it
 * is shown rather than flashing a notice, and a lock, for a moment past it.
 */
const RESCUE_AT = 1200;
/**
 * How long a client waits for a speculative `/ws/handover` socket after the old socket has closed
 * before discarding it and falling back to ordinary `/ws` reconnect (bounded by `RESCUE_AT` and
 * the server's `reconnectWithinMs`).
 */
const HANDOVER_FALLBACK_MS = RESCUE_AT;
/**
 * The longest the probe that asks why a connection was lost may take. A probe that never answers
 * (a network that drops packets rather than refusing them) must not stall the retries, nor keep
 * the page from saying it is offline.
 */
const PROBE_TIMEOUT = 4000;

function endpoint(options: WireOptions, path?: typeof HANDOVER_PATH): string {
	let url = new URL("sidebar" in options ? "/ws/sidebar" : (path ?? "/ws"), location.href);
	url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
	if ("channelId" in options) {
		url.searchParams.set("channel", options.channelId);
		let actor = activeActor();
		if (actor) url.searchParams.set("actor", actor.id);
		// Chat's history in pages: the newest with the document, older ones as the reader asks.
		url.searchParams.set("chatPages", "1");
	}
	let build = runningBuild(globalThis.document);
	if (build) url.searchParams.set(BUILD_PARAM, build);
	url.searchParams.set(PAGE_PARAM, PAGE);
	return url.href;
}

/**
 * This page load, the same on each of its connections (`PAGE_PARAM`): 8 random bytes in hex. Not
 * `randomUUID`, which a page served without HTTPS lacks.
 */
const PAGE = Array.from(
	crypto.getRandomValues(new Uint8Array(8)),
	byte => byte.toString(16).padStart(2, "0"),
)
	.join("");

function rid(): string {
	return crypto.randomUUID().slice(0, 8);
}

export class Wire {
	#options: WireOptions;
	#socket: WebSocket | undefined;
	/** Speculative make-before-break socket waiting on `/ws/handover` while `#socket` keeps serving. */
	#handover: WebSocket | undefined;
	/** Fallback deadline after the primary socket closes so a hung `/ws/handover` never blocks `/ws`. */
	#handoverTimer: ReturnType<typeof setTimeout> | undefined;
	/** Server's told `reconnectWithinMs` from the early restart notice, bounding post-close S2 wait. */
	#handoverWithinMs: number | undefined;
	/** Server's told `reconnectSpreadMs` preserved if S2 closes after S1 so fallback uses `#restart(spread)`. */
	#handoverSpread: unknown;
	#listeners = new Map<string, Set<Listener>>();
	#pending = new Map<string, Pending>();
	#attempts = 0;
	/** Attempts that ended without opening since the last connection did. */
	#failures = 0;
	#attemptedAt = 0;
	/** When the current outage began, or undefined while connected. */
	#lostAt: number | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	/** Whether the probe after a loss is still awaiting its answer. */
	#probing = false;
	/** Whether `onOutage` has been told of this outage, so that it is told when it ends. */
	#outageTold = false;
	/** Raises the outage of a restart that outlasts its quiet period. */
	#quietTimer: ReturnType<typeof setTimeout> | undefined;
	/**
	 * Undefined until the first transition, so the first one always announces.
	 *
	 * Started at `"connecting"` this would swallow its own opening state, and a
	 * caller sharing one status across instances — React mounting, discarding
	 * and remounting is exactly this — would keep displaying the dead
	 * instance's last word until the new one happened to reach a different
	 * state. A socket that never opens then reports the previous socket's
	 * closure forever.
	 */
	#status: Status | undefined;
	#everConnected = false;
	/** Whether the current outage began with the server saying it is restarting. */
	#restarting = false;
	/** Whether the open socket was told by `session:restarting` that its close is a restart. */
	#announced = false;
	/** How long that notice said to spread the first attempt to come back over (`reconnectSpreadMs`). */
	#spread: unknown;
	#disposed = false;
	#terminal = false;
	#connectionGeneration = 0;
	/** The server's clock less this one's, as the open socket's hello set it. */
	#serverOffset: number | undefined;
	/** Frames received and not yet handed to listeners, in the order they arrived. */
	#queue: Frame[] = [];
	#held: boolean;
	#draining = false;
	#early: OpenAhead | undefined;

	constructor(options: WireOptions) {
		this.#options = options;
		this.#held = options.held === true;
		addEventListener("online", this.#wake);
		addEventListener("focus", this.#wake);
		globalThis.document?.addEventListener("visibilitychange", this.#wake);
		this.#connect();
	}

	/**
	 * Skip the rest of the backoff when the network or the person comes back.
	 *
	 * The timer alone can sit out most of its 15 s cap after the network has
	 * already returned, with the page still saying it is offline. Only a wire
	 * waiting on that timer, or on the probe that precedes it, is woken; an
	 * attempt already in flight is left to finish.
	 *
	 * Focus and visibility say only that the person is back, not the network,
	 * and they can fire in bursts. So they never wake the wire sooner than
	 * `WAKE_GAP` after the last attempt, and only `online` forgets the
	 * backoff: a deploy outage must not turn every tab switch on every client
	 * into a fresh run of fast retries.
	 */
	#wake = (event: Event) => {
		if (this.#disposed || this.#terminal) return;
		if (this.#timer === undefined && !this.#probing) return;
		if (globalThis.document?.visibilityState === "hidden") return;
		let online = event.type === "online";
		if (!online && Date.now() - this.#attemptedAt < WAKE_GAP) return;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		if (online) this.#attempts = 0;
		this.#connect();
	};

	#unlisten(): void {
		removeEventListener("online", this.#wake);
		removeEventListener("focus", this.#wake);
		globalThis.document?.removeEventListener("visibilitychange", this.#wake);
	}

	get status(): Status {
		return this.#status ?? "connecting";
	}

	/**
	 * Take over a connection that something else opened, with the room's own callbacks, and be told
	 * where it stands now. Frames stay held until `release`.
	 */
	adopt(callbacks: WireCallbacks): void {
		let target: WireTarget = "sidebar" in this.#options
			? { sidebar: true }
			: { channelId: this.#options.channelId };
		this.#options = { ...target, ...callbacks };
		callbacks.onStatus?.(this.status);
	}

	/**
	 * Hand the frames held since this connection opened to the listeners there are now, in the order
	 * they arrived, and every later one as it arrives. Those from the open's reply on still wait for
	 * the provider to apply it.
	 */
	release(): void {
		this.#held = false;
		this.#drain();
	}

	/**
	 * Open the document now, before the provider that will apply it exists, from the copy kept of it
	 * on an earlier visit when there is one: with that copy's epoch and state vector (`vector`), so
	 * that the server answers with only what the copy lacks. The reply, with the copy, is kept for the
	 * first provider to `takeOpen` it on this connection; a loss of the connection drops it.
	 */
	openAhead(from?: { copy: CachedDocument; vector: string }): void {
		if (this.#early) return;
		let request = this.#request<never>(
			"plan:open",
			from ? { epoch: from.copy.epoch, vector: from.vector } : {},
		);
		if (!request) return;
		// Nobody may be waiting on it yet; whoever takes it is told how it ended.
		request.reply.catch(() => {});
		this.#early = { ...request, copy: from?.copy, taken: false };
	}

	/**
	 * The document's open asked by `openAhead`, once, while its connection lasts, unless the provider
	 * that took it offers it `again`.
	 */
	takeOpen<T>(): EarlyOpen<T> | undefined {
		let early = this.#early;
		if (!early || early.taken) return undefined;
		early.taken = true;
		let arrived = early.arrived;
		return {
			reply: early.reply,
			// A refusal is never a reply: `reply` rejects with it.
			arrived: arrived && arrived.kind !== "session:error" ? arrived as T : undefined,
			copy: early.copy,
			done: () => {
				if (this.#early !== early) return;
				this.#early = undefined;
				this.#drain();
			},
			again: () => {
				if (this.#early !== early) return;
				// For a document rebuilt without the copy, which is the one the reply is not for.
				early.taken = false;
				early.copy = undefined;
			},
		};
	}

	/**
	 * Whether the connection was lost because the server is restarting, until it is back or refuses it.
	 *
	 * A restart is expected to end on its own within moments, so what is shown about it may
	 * wait longer than for any other loss. What has to act on the connection must not: read
	 * `status` and `connected` for that.
	 */
	get restarting(): boolean {
		return this.#restarting;
	}

	/**
	 * Whether a request can be carried right now.
	 *
	 * Not the same as the reported status: `connected` is published from the
	 * socket's open event, and a caller may be asking before that has run.
	 * This reads the socket itself, which is what `ask` will do a moment later.
	 */
	get connected(): boolean {
		return this.#socket?.readyState === WebSocket.OPEN;
	}

	/** Which connection this is: it changes as each new socket starts, before it opens. */
	get generation(): number {
		return this.#connectionGeneration;
	}

	/**
	 * The server's clock now, in milliseconds, as the open connection's `session:hello` set it:
	 * its `now` is taken as the server's time when the hello arrived, so this is never ahead of the
	 * server's clock, but for this one gaining on it since, and behind it by the hello's transit at
	 * most. Undefined until the hello of the connection open now has arrived.
	 */
	serverNow(): number | undefined {
		return this.#serverOffset === undefined ? undefined : Date.now() + this.#serverOffset;
	}

	/**
	 * Try again now, at a person's request.
	 *
	 * The backoff starts over: someone who asks to reconnect is saying the
	 * network may be back, and after a few failed asks the next automatic
	 * attempt must not still be waiting out the cap.
	 */
	reconnect(): void {
		if (this.#disposed || this.#terminal) return;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#attempts = 0;
		this.#clearHandover();
		let previous = this.#socket;
		this.#socket = undefined;
		this.#ended();
		this.#abandon("connection restarted");
		previous?.close();
		this.#connect();
	}

	#clearHandover(): void {
		clearTimeout(this.#handoverTimer);
		this.#handoverTimer = undefined;
		this.#handoverWithinMs = undefined;
		this.#handoverSpread = undefined;
		let pending = this.#handover;
		this.#handover = undefined;
		pending?.close();
	}

	#set(status: Status, reason?: string): void {
		if (this.#status === status) return;
		this.#status = status;
		this.#options.onStatus?.(status, reason);
	}

	#attachSocket(socket: WebSocket, alreadyOpen: boolean): void {
		let opened = alreadyOpen;
		if (!alreadyOpen) {
			socket.addEventListener("open", () => {
				if (this.#socket !== socket) return;
				opened = true;
				let recovered = this.#outageTold;
				this.#outageTold = false;
				this.#everConnected = true;
				this.#attempts = 0;
				this.#failures = 0;
				this.#lostAt = undefined;
				this.#restarting = false;
				clearTimeout(this.#quietTimer);
				this.#quietTimer = undefined;
				if (recovered) this.#options.onOutage?.(undefined);
				this.#set("connected");
			});
		}

		socket.addEventListener("message", event => {
			if (this.#socket !== socket) return;
			if (typeof event.data !== "string") return;
			this.#receive(event.data);
		});

		socket.addEventListener("close", event => {
			// A socket superseded by a reconnect or handover promotion must not drive status or retries.
			if (this.#socket !== socket) return;
			this.#socket = undefined;
			this.#serverOffset = undefined;
			let deletion = this.#ended();
			if (this.#terminal) return;
			let loss = lossOf(event.code, this.#announced);
			let spread = this.#spread;
			this.#announced = false;
			this.#spread = undefined;
			if (deletion || loss === "deleted") {
				this.#deleted(deletion?.by);
				return;
			}
			this.#lostAt ??= Date.now();
			// A restart is expected to end on its own within moments: until its quiet has passed, an
			// attempt that fails is not counted and no outage is raised for it (`#quietLeft`).
			if (loss === "restart") this.#restarting = true;
			if (!opened && this.#quietLeft() <= 0) this.#failures++;
			this.#raiseOutage();
			this.#abandon("connection lost", loss === "restart");
			// Said now, not once the probe has answered: until then nothing else says it is lost.
			this.#set("reconnecting");
			if (loss === "restart" && this.#handover) {
				clearTimeout(this.#handoverTimer);
				this.#handoverSpread = spread;
				let told = this.#handoverWithinMs;
				let boundMs = typeof told === "number" && Number.isFinite(told) && told > 0
					? Math.min(HANDOVER_FALLBACK_MS, told)
					: HANDOVER_FALLBACK_MS;
				this.#handoverTimer = setTimeout(() => {
					this.#handoverTimer = undefined;
					if (this.#disposed || this.#terminal || this.#socket || !this.#handover) return;
					this.#clearHandover();
					this.#restart(spread);
				}, boundMs);
				return;
			}
			if (loss === "restart") this.#restart(spread);
			else void this.#retry();
		});
	}

	/**
	 * Opens a background socket to the literal same-origin `/ws/handover` path while the current
	 * socket continues serving edits. Promotes synchronously upon open (detaching the old socket so
	 * at most one socket ever carries frames) and falls back silently to `/ws` if it closes early.
	 */
	#preConnect(path: typeof HANDOVER_PATH): void {
		if (this.#disposed || this.#terminal || this.#handover || !("channelId" in this.#options)) {
			return;
		}
		let next = new WebSocket(endpoint(this.#options, path));
		this.#handover = next;
		next.addEventListener("open", () => {
			if (this.#disposed || this.#terminal || this.#handover !== next) {
				next.close();
				return;
			}
			clearTimeout(this.#handoverTimer);
			this.#handoverTimer = undefined;
			this.#handoverWithinMs = undefined;
			this.#handoverSpread = undefined;
			this.#handover = undefined;
			clearTimeout(this.#timer);
			this.#timer = undefined;
			let previous = this.#socket;
			this.#socket = next;
			this.#connectionGeneration++;
			this.#probing = false;
			this.#announced = false;
			this.#spread = undefined;
			this.#serverOffset = undefined;
			let recovered = this.#outageTold;
			this.#outageTold = false;
			this.#everConnected = true;
			this.#attempts = 0;
			this.#failures = 0;
			this.#lostAt = undefined;
			this.#restarting = false;
			clearTimeout(this.#quietTimer);
			this.#quietTimer = undefined;
			this.#attachSocket(next, true);
			if (previous) {
				previous.close();
				let deletion = this.#ended();
				if (deletion) {
					this.#deleted(deletion.by);
					return;
				}
				if (this.#disposed || this.#terminal || this.#socket !== next) return;
				this.#abandon("connection restarted", true);
				// Transition through reconnecting -> connected without raising an outage so providers
				// re-open the document on the new socket and replay their outbox.
				this.#set("reconnecting");
				if (this.#disposed || this.#terminal || this.#socket !== next) return;
			} else if (recovered) {
				this.#options.onOutage?.(undefined);
				if (this.#disposed || this.#terminal || this.#socket !== next) return;
			}
			this.#set("connected");
		});
		next.addEventListener("close", () => {
			if (this.#handover !== next) return;
			clearTimeout(this.#handoverTimer);
			this.#handoverTimer = undefined;
			let fallbackSpread = this.#handoverSpread;
			this.#handoverWithinMs = undefined;
			this.#handoverSpread = undefined;
			this.#handover = undefined;
			if (!this.#disposed && !this.#terminal && !this.#socket && !this.#timer) {
				this.#restart(fallbackSpread);
			}
		});
	}

	#connect(): void {
		if (this.#disposed || this.#terminal) return;
		this.#clearHandover();
		this.#connectionGeneration++;
		// A new attempt supersedes any probe still awaiting its answer.
		this.#probing = false;
		this.#attemptedAt = Date.now();
		this.#set(this.#everConnected ? "reconnecting" : "connecting");

		let socket = new WebSocket(endpoint(this.#options));
		this.#socket = socket;
		this.#announced = false;
		this.#spread = undefined;
		this.#serverOffset = undefined;
		this.#attachSocket(socket, false);
	}

	#quietLeft(): number {
		return quietLeft(this.#restarting, this.#lostAt, Date.now());
	}

	/**
	 * Tell `onOutage` the connection is lost, with how many attempts have failed.
	 *
	 * Not while a restart is quiet: the server said it is coming back, and nothing is to show for
	 * that yet, which is what the outage is for. If the restart outlasts its quiet period the
	 * outage is raised then, whether or not an attempt has failed by that time, and goes on as
	 * for any other loss.
	 */
	#raiseOutage(): void {
		let quiet = this.#quietLeft();
		if (quiet <= 0) {
			this.#outageTold = true;
			this.#options.onOutage?.({ failures: this.#failures });
			return;
		}
		if (this.#quietTimer !== undefined) return;
		this.#quietTimer = setTimeout(() => {
			this.#quietTimer = undefined;
			if (this.#lostAt === undefined || this.#disposed || this.#terminal) return;
			this.#outageTold = true;
			this.#options.onOutage?.({ failures: this.#failures });
		}, quiet);
	}

	/**
	 * Come back after the server said it is restarting.
	 *
	 * Not asked first whether the door is open: it is about to be shut, and the first attempt
	 * is what finds out. It waits a jittered moment so that every tab of the server does not
	 * return in the same instant, over what the restart's notice said (`spread`): none behind a
	 * proxy that holds the attempt until the next process is ready. An attempt that fails is
	 * followed by another soon while the restart is quiet, and after that the ordinary ladder goes
	 * on from where it was.
	 */
	#restart(spread: unknown): void {
		if (this.#disposed || this.#terminal) return;
		this.#attempts++;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#connect();
		}, restartDelay(Math.random(), spread));
	}

	/**
	 * Work out why a connection attempt was refused.
	 *
	 * A browser cannot see the status of a failed upgrade — a rejected access
	 * key and an unreachable server both surface as a bare close. The endpoint
	 * answers an ordinary request with the reason, so ask it once rather than
	 * retrying eight times against a door that will not open.
	 */
	async #refusal(): Promise<Refusal | undefined> {
		try {
			let response = await fetch(endpoint(this.#options).replace(/^ws/, "http"), {
				headers: { "x-chopin-socket-probe": "1" },
				signal: AbortSignal.timeout(PROBE_TIMEOUT),
			});
			let refusal = refusalOf(response.status, response.headers.get(REFUSAL_HEADER) === "1");
			if (refusal) {
				return { reason: await response.text(), authentication: refusal === "authentication" };
			}
		} catch {
			// Unreachable, or too slow to say, rather than refused; the retry loop is the right answer.
		}
		return undefined;
	}

	async #retry(): Promise<void> {
		if (this.#disposed || this.#terminal) return;
		let generation = this.#connectionGeneration;

		this.#probing = true;
		let refusal = await this.#refusal();
		if (this.#disposed || this.#terminal || generation !== this.#connectionGeneration) return;
		this.#probing = false;
		if (refusal) {
			// A refusal says the server is not about to return for this connection: the restart's
			// quiet ends here, with no outage raised for it.
			this.#clearHandover();
			this.#restarting = false;
			clearTimeout(this.#quietTimer);
			this.#quietTimer = undefined;
			if (refusal.authentication) this.#options.onAuthenticationRequired?.();
			return this.#set("denied", refusal.reason);
		}

		// While a restart is quiet the next attempt is never far off, so that a server that is
		// back is found at once, and those attempts do not count towards the backoff that follows.
		let quiet = this.#quietLeft() > 0;
		let delay = quiet
			? restartRetryDelay(Math.random())
			: Math.min(BASE_DELAY * 2 ** this.#attempts, MAX_DELAY) * (0.5 + Math.random());
		if (!quiet && this.#lostAt !== undefined) {
			let rescue = this.#lostAt + RESCUE_AT - Date.now();
			if (rescue > 0) delay = Math.min(delay, rescue);
		}
		if (!quiet) this.#attempts++;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#connect();
		}, delay);
	}

	#receive(raw: string): void {
		let frame: Frame;
		try {
			frame = JSON.parse(raw) as Frame;
		} catch {
			return;
		}

		if (frame.kind === "session:hello") {
			let now = (frame as { now?: unknown }).now;
			if (typeof now === "number" && Number.isFinite(now)) this.#serverOffset = now - Date.now();
		}
		if (frame.kind === "session:restarting") {
			this.#announced = true;
			this.#spread = (frame as { reconnectSpreadMs?: unknown }).reconnectSpreadMs;
			let next = handoverPath((frame as { nextPath?: unknown }).nextPath);
			if ((frame as { early?: unknown }).early === true && next) {
				let within = (frame as { reconnectWithinMs?: unknown }).reconnectWithinMs;
				this.#handoverWithinMs = typeof within === "number" && Number.isFinite(within) && within > 0
					? within
					: undefined;
				this.#preConnect(next);
			}
		}
		let early = this.#early;
		if (early && frame.rid === early.rid) {
			early.arrived = frame;
			this.#answer(frame);
		}
		this.#queue.push(frame);
		this.#drain();
	}

	/**
	 * The connection is gone. An open asked ahead on it is for it alone, so nobody takes it now.
	 * What arrived on it goes to the listeners before they hear of the loss; unless they have not
	 * been released to yet, in which case nobody has heard anything from it and it goes with it,
	 * but for a deletion it said, which is returned.
	 */
	#ended(): { by?: string } | undefined {
		this.#early = undefined;
		if (!this.#held) {
			this.#drain();
			return undefined;
		}
		let deleted = this.#queue.find(frame => frame.kind === "session:deleted");
		this.#queue.length = 0;
		if (!deleted) return undefined;
		let by = (deleted as Partial<Session.Deleted>).by;
		return typeof by === "string" ? { by } : {};
	}

	/** Hand queued frames to the listeners, in order, up to whatever still holds them. */
	#drain(): void {
		if (this.#draining) return;
		this.#draining = true;
		let next = 0;
		try {
			while (!this.#held && next < this.#queue.length) {
				let frame = this.#queue[next]!;
				if (frame === this.#early?.arrived) break;
				next++;
				this.#dispatch(frame);
			}
		} finally {
			this.#queue.splice(0, next);
			this.#draining = false;
		}
	}

	/** Settle the request a frame answers, if one is waiting. */
	#answer(frame: Frame): void {
		if (!frame.rid) return;
		let waiting = this.#pending.get(frame.rid);
		if (!waiting) return;
		this.#pending.delete(frame.rid);
		if (frame.kind === "session:error") {
			let failure = frame as Partial<Session.Failure>;
			waiting.reject(new WireRefusal(String(failure.message), failure.code, failure.reason));
		} else {
			waiting.resolve(frame as never);
		}
	}

	#dispatch(frame: Frame): void {
		this.#answer(frame);

		/*
		 * One listener at a time.
		 *
		 * Frames are fanned out in a loop, so without this the first handler to
		 * throw silences every handler registered after it for that kind — the
		 * same failure Lexical's update listeners have, and just as quiet. A
		 * broken sidecar must not stop the transcript from arriving.
		 */
		for (let listener of this.#listeners.get(frame.kind) ?? []) {
			try {
				listener(frame as never);
			} catch (err) {
				console.error("[wire] %s listener failed:", frame.kind, err);
			}
		}
		if (frame.kind === "session:deleted") {
			let by = (frame as Partial<Session.Deleted>).by;
			this.#deleted(typeof by === "string" ? by : undefined);
		}
	}

	#deleted(by?: string): void {
		if (this.#disposed || this.#terminal) return;
		this.#terminal = true;
		this.#unlisten();
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = undefined;
		clearTimeout(this.#quietTimer);
		this.#quietTimer = undefined;
		this.#clearHandover();
		let socket = this.#socket;
		this.#socket = undefined;
		this.#serverOffset = undefined;
		this.#early = undefined;
		this.#queue.length = 0;
		this.#abandon("document deleted");
		this.#set("deleted", "document deleted");
		socket?.close();
		this.#options.onDeleted?.(by);
	}

	/** Reject everything still waiting; a reply cannot survive its connection. */
	#abandon(reason: string, restarting = false): void {
		for (let waiting of this.#pending.values()) waiting.reject(new WireLost(reason, restarting));
		this.#pending.clear();
	}

	on<T>(kind: string, listener: (frame: T) => void): Unsubscribe {
		let set = this.#listeners.get(kind);
		if (!set) this.#listeners.set(kind, set = new Set());
		set.add(listener as Listener);
		return () => set.delete(listener as Listener);
	}

	send(kind: string, payload: Record<string, unknown> = {}): void {
		if (this.#socket?.readyState !== WebSocket.OPEN) return;
		this.#socket.send(JSON.stringify({
			...payload,
			kind,
			ts: Math.floor(Date.now() / 1000),
			rid: typeof payload.rid === "string" ? payload.rid : rid(),
		}));
	}

	ask<T>(kind: string, payload: Record<string, unknown> = {}): Promise<T> {
		return this.#request<T>(kind, payload)?.reply
			?? Promise.reject(new Error("not connected"));
	}

	#request<T>(
		kind: string,
		payload: Record<string, unknown>,
	): { rid: string; reply: Promise<T> } | undefined {
		if (this.#socket?.readyState !== WebSocket.OPEN) return undefined;
		let id = rid();
		let task = Promise.withResolvers<T>();
		this.#pending.set(id, task as unknown as Pending);
		this.#socket.send(JSON.stringify({
			...payload,
			kind,
			ts: Math.floor(Date.now() / 1000),
			rid: id,
		}));
		return { rid: id, reply: task.promise };
	}

	dispose(): void {
		this.#disposed = true;
		this.#unlisten();
		if (this.#timer) clearTimeout(this.#timer);
		clearTimeout(this.#quietTimer);
		this.#quietTimer = undefined;
		this.#early = undefined;
		this.#queue.length = 0;
		this.#abandon("disposed");
		this.#clearHandover();
		this.#socket?.close();
		this.#socket = undefined;
		this.#serverOffset = undefined;
		if (!this.#terminal) this.#set("closed");
	}
}
