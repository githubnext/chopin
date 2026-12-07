/**
 * A person's tab, without the page: a signed-in socket to one document that types into a
 * paragraph of its own, keeps what the server has not acknowledged and sends it again when it is
 * back, and comes back after a loss on the ladder a tab uses (`ladder.ts`). It is the wire
 * (`apps/web/src/wire.ts`) and the document provider (`packages/editor/src/provider.ts`) as far as
 * a restart can tell them apart, which is what a deploy under load is about.
 */
import { typingPeer, Y } from "../../apps/server/src/testing/typing-peer";
import { lossOf, next } from "./ladder";

import type { TypingPeer } from "../../apps/server/src/testing/typing-peer";
import type { Request, RequestKind } from "./analysis";

/** A tab says nothing for this long after a loss. */
export const GRACE_MS = 1_500;
/** An update not acknowledged in this long is sent again, as the provider does. */
const RESEND_MS = 2_000;
/**
 * The most one frame carries when the outbox is sent again, as the provider merges it
 * (`MERGE_BYTES` in packages/editor/src/provider.ts): a backlog goes in a few large frames, not one
 * frame a word, which the server's intake would refuse by closing the socket.
 */
const MERGE_BYTES = 64 * 1024;
/**
 * How much is unacknowledged at once, typed or a backlog sent again after a reconnect, and how fast
 * a backlog goes, as the provider sends it (`WINDOW_FRAMES`, `WINDOW_BYTES` and `REPLAY_MS` in
 * packages/editor/src/provider.ts): the server holds a socket's frames until the document has
 * opened, and closes a socket with more than 256 frames or 16 MiB of them waiting.
 */
const WINDOW_FRAMES = 64;
const WINDOW_BYTES = 4 * 1024 * 1024;
const REPLAY_MS = 16;
/** How long after the old socket closes to wait on a pending `/ws/handover` before falling back to `/ws`. */
const HANDOVER_FALLBACK_MS = 1_200;

export type Attempt = {
	/** When the attempt started, after the loss. */
	offsetMs: number;
	/** How long the upgrade took, if the socket opened. */
	upgradeMs?: number;
	opened: boolean;
	/** The status of the probe that preceded it, if there was one. */
	probe?: number;
};

export type Loss = {
	code: number;
	/** Whether the server said it is restarting, by the close code or by `session:restarting`. */
	announced: boolean;
	/** What its `session:restarting` said to spread the first attempt over, if it said anything. */
	reconnectSpreadMs?: unknown;
	lostAt: number;
	/** When the socket that got the document back opened. */
	socketOpenedAt?: number;
	/** When the document was open again: the socket open and its state exchanged. */
	reopenedAt?: number;
	attempts: Attempt[];
};

type Frame = { kind: string; rid?: string; [key: string]: unknown };

class Lost extends Error {}

export type ClientOptions = {
	origin: string;
	cookie: string;
	document: string;
	/** The marker of the paragraph this client types into, which is also its name. */
	marker: string;
	/** How long between words. */
	typeMs: number;
	/** The spread of a tab's first attempt after a restart it was told of; the tab's own if absent. */
	jitterMs?: number;
};

/** Bun's WebSocket takes the headers of the handshake, which the DOM's type does not know. */
const HeadedWebSocket = WebSocket as unknown as new(
	url: string,
	options: { headers: Record<string, string> },
) => WebSocket;

const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const decode = (text: string) => new Uint8Array(Buffer.from(text, "base64"));

export class EditorClient {
	readonly marker: string;
	/** Every word typed, in order. */
	readonly tokens: string[] = [];
	readonly losses: Loss[] = [];
	/** What the server said about the document being replaced under this client, and when. */
	readonly resets: Array<{ at: number; reason: string }> = [];
	acknowledged = 0;
	/**
	 * How long each update took from being made to being acknowledged, as the person typing waits:
	 * the time it waited for room in the window counts.
	 */
	readonly ackMs: number[] = [];
	/** The same, with when each was acknowledged. */
	readonly acks: Array<{ at: number; ms: number }> = [];
	maxOutbox = 0;
	revision = 0;
	/** The threads the server told this client about, for finding a note it may already have saved. */
	threads: Array<{ notes: Array<{ text: string }> }> = [];

	readonly #options: ClientOptions;
	readonly #peer: TypingPeer = typingPeer();
	readonly #pending = new Map<
		string,
		{ resolve: (frame: Frame) => void; reject: (error: Error) => void }
	>();
	readonly #outbox = new Map<string, Uint8Array>();
	/** When each outbox entry's first edit was made, as a count, as the provider keeps it. */
	readonly #made = new Map<string, number>();
	/** The words each merged outbox entry carries, by its id: an entry not here carries one. */
	readonly #carries = new Map<string, string[]>();
	readonly #sentAt = new Map<string, number>();
	readonly #madeAt = new Map<string, number>();
	/**
	 * Outbox entries not sent since the last open, in the order they were made, waiting for room in
	 * the window: the backlog the open queued, and what was typed behind it.
	 */
	#queue: string[] = [];
	#pumping: ReturnType<typeof setTimeout> | undefined;
	/** Updates sent since the last open, in order, that may still wait in the server's intake. */
	#intake: Array<{ id: string; bytes: number }> = [];
	#socket: WebSocket | undefined;
	/** Pre-connected make-before-break socket waiting on `/ws/handover` while `#socket` keeps serving. */
	#handover: WebSocket | undefined;
	#handoverLoss: Loss | undefined;
	#handoverTimer: ReturnType<typeof setTimeout> | undefined;
	#handoverWithinMs: number | undefined;
	#epoch: string | undefined;
	#synced = false;
	#stopped = false;
	#announced = false;
	/** What the open socket's `session:restarting` said to spread the first attempt over. */
	#spread: unknown;
	#counter = 0;
	#timers: Array<ReturnType<typeof setInterval>> = [];
	#waiting: Array<() => void> = [];
	#typing = false;

	constructor(options: ClientOptions) {
		this.#options = options;
		this.marker = options.marker;
		this.#peer.onLocal(update => {
			let made = this.#counter++;
			let id = `${this.marker}-${made}`;
			this.#made.set(id, made);
			this.#madeAt.set(id, performance.now());
			this.#outbox.set(id, update);
			this.maxOutbox = Math.max(this.maxOutbox, this.#outbox.size);
			this.#release(id);
		});
	}

	get synced(): boolean {
		return this.#synced;
	}

	/** Words typed that the server has not acknowledged. */
	get unacknowledged(): number {
		let words = 0;
		for (let id of this.#outbox.keys()) words += this.#carries.get(id)?.length ?? 1;
		return words;
	}

	/** The document's current revision, as the page reads it from the implementation snapshot. */
	async planRevision(): Promise<number> {
		let response = await fetch(
			`${this.#options.origin}/api/channels/${this.#options.document}/implementation`,
			{ headers: { cookie: this.#options.cookie }, signal: AbortSignal.timeout(20_000) },
		);
		return Number(((await response.json()) as { planRevision?: number }).planRevision);
	}

	/** Opens the socket and the document; resolves once the document is open the first time. */
	async start(): Promise<void> {
		this.#connect(undefined);
		await this.whenSynced();
		this.#timers.push(setInterval(() => this.#resend(), 500));
	}

	/** Types a word every `typeMs`, as a person does, until stopped. */
	typeContinuously(): void {
		let loop = async () => {
			while (!this.#stopped && this.#typing) {
				let token = `${this.marker.replace("ed", "e")}n${this.tokens.length}`;
				this.tokens.push(token);
				this.#peer.type(this.marker, token);
				await Bun.sleep(this.#options.typeMs * (0.5 + Math.random()));
			}
		};
		this.#typing = true;
		void loop();
	}

	/** Pastes a block of `bytes` characters into this client's paragraph and deletes it again. */
	pasteAndDelete(bytes: number): void {
		let letter = String.fromCharCode(97 + (this.#counter % 26));
		this.#peer.pasteAndDelete(this.marker, ` ${letter.repeat(bytes)}`);
	}

	stopTyping(): void {
		this.#typing = false;
	}

	/** Resolves when every word typed has been acknowledged, or after `ms`. */
	async drain(ms: number): Promise<boolean> {
		let deadline = performance.now() + ms;
		while (performance.now() < deadline) {
			if (this.#outbox.size === 0 && this.#synced) return true;
			await Bun.sleep(25);
		}
		return false;
	}

	async whenSynced(ms = 30_000): Promise<void> {
		if (this.#synced) return;
		await new Promise<void>((resolve, reject) => {
			let timer = setTimeout(
				() => reject(new Error(`${this.marker} was not synced in ${ms} ms`)),
				ms,
			);
			this.#waiting.push(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	stop(): void {
		this.#stopped = true;
		this.#typing = false;
		for (let timer of this.#timers) clearInterval(timer);
		clearTimeout(this.#pumping);
		for (let waiting of this.#pending.values()) waiting.reject(new Lost("stopped"));
		this.#pending.clear();
		clearTimeout(this.#handoverTimer);
		this.#handoverTimer = undefined;
		this.#handover?.close(1000);
		this.#handover = undefined;
		this.#handoverLoss = undefined;
		this.#socket?.close(1000);
		this.#socket = undefined;
		this.#peer.destroy();
	}

	/** One request answered by one frame, which the connection's loss ends with `Lost`. */
	ask(kind: string, payload: Record<string, unknown> = {}, ms = 20_000): Promise<Frame> {
		let socket = this.#socket;
		if (!socket || socket.readyState !== WebSocket.OPEN || !this.#synced) {
			return Promise.reject(new Lost("not connected"));
		}
		let rid = crypto.randomUUID().slice(0, 8);
		return new Promise<Frame>((resolve, reject) => {
			let timer = setTimeout(() => {
				this.#pending.delete(rid);
				reject(new Lost("no answer"));
			}, ms);
			this.#pending.set(rid, {
				resolve: frame => {
					clearTimeout(timer);
					resolve(frame);
				},
				reject: error => {
					clearTimeout(timer);
					reject(error);
				},
			});
			socket.send(JSON.stringify({ ...payload, kind, ts: Math.floor(Date.now() / 1000), rid }));
		});
	}

	/**
	 * A Planner request, sent again with the same identity while the connection is lost and until it
	 * is acknowledged, as a tab's outbox does. `send` makes the frame and says whether a note it
	 * may already have saved is among the threads the server last told this client about.
	 */
	async request(
		kind: RequestKind,
		tag: string | undefined,
		document: string,
		send: () => Promise<{ frame: string; payload: Record<string, unknown>; saved?: () => boolean }>,
	): Promise<Request> {
		let record: Request = {
			kind,
			document,
			tag,
			acknowledged: false,
			retries: 0,
			sentAt: performance.now(),
		};
		let deadline = performance.now() + 60_000;
		let first = true;
		while (!this.#stopped && performance.now() < deadline) {
			await this.whenSynced(60_000).catch(() => {});
			let { frame, payload, saved } = await send();
			if (!first && saved?.()) {
				record.acknowledged = true;
				record.ackedAt = performance.now();
				return record;
			}
			first = false;
			try {
				let answer = await this.ask(frame, payload);
				if (answer.kind === "session:error") {
					record.refusal = String(answer.code ?? answer.message);
					// The document moved on between reading its revision and asking: read it again.
					if (/revision/.test(String(answer.message)) && record.retries < 5) {
						record.retries++;
						record.refusal = undefined;
						continue;
					}
					return record;
				}
				if (answer.ok === false) {
					record.refusal = String(answer.code ?? answer.reason);
					return record;
				}
				record.acknowledged = true;
				record.ackedAt = performance.now();
				return record;
			} catch (error) {
				if (!(error instanceof Lost)) throw error;
				record.retries++;
				await Bun.sleep(100);
			}
		}
		record.refusal ??= "no answer";
		return record;
	}

	#endpoint(path: "/ws" | "/ws/handover" = "/ws"): string {
		let url = new URL(path, this.#options.origin);
		url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
		url.searchParams.set("channel", this.#options.document);
		return url.href;
	}

	async #probe(): Promise<number | undefined> {
		try {
			let response = await fetch(this.#endpoint().replace(/^ws/, "http"), {
				headers: { "x-chopin-socket-probe": "1", cookie: this.#options.cookie },
				signal: AbortSignal.timeout(4_000),
			});
			return response.status;
		} catch {
			return undefined;
		}
	}

	#attachSocket(
		socket: WebSocket,
		loss: Loss | undefined,
		attempt: Attempt | undefined,
		startedAt: number,
		alreadyOpen: boolean,
	): void {
		if (!alreadyOpen) {
			socket.addEventListener("open", () => {
				if (this.#socket !== socket) return;
				if (attempt) {
					attempt.opened = true;
					attempt.upgradeMs = Math.round(performance.now() - startedAt);
				}
				if (loss) loss.socketOpenedAt = performance.now();
				void this.#open(socket, loss);
			});
		}
		socket.addEventListener("message", event => {
			if (this.#socket === socket && typeof event.data === "string") this.#receive(event.data);
		});
		socket.addEventListener("close", event => {
			if (this.#socket !== socket) return;
			this.#socket = undefined;
			this.#synced = false;
			for (let waiting of this.#pending.values()) waiting.reject(new Lost("connection lost"));
			this.#pending.clear();
			if (this.#stopped) return;
			let announced = this.#announced;
			let kind = lossOf(event.code, announced);
			let current: Loss;
			if (loss && loss.reopenedAt === undefined) {
				current = loss;
				current.announced ||= kind === "restart";
			} else {
				current = {
					code: event.code,
					announced: kind === "restart",
					...(this.#spread === undefined ? {} : { reconnectSpreadMs: this.#spread }),
					lostAt: performance.now(),
					attempts: [],
				};
				this.losses.push(current);
			}
			if (kind === "restart" && this.#handover) {
				this.#handoverLoss = current;
				clearTimeout(this.#handoverTimer);
				let told = this.#handoverWithinMs;
				let boundMs = typeof told === "number" && Number.isFinite(told) && told > 0
					? Math.min(HANDOVER_FALLBACK_MS, told)
					: HANDOVER_FALLBACK_MS;
				this.#handoverTimer = setTimeout(() => {
					this.#handoverTimer = undefined;
					if (this.#stopped || this.#socket || !this.#handover) return;
					let pending = this.#handover;
					let pendingLoss = this.#handoverLoss;
					this.#handover = undefined;
					this.#handoverLoss = undefined;
					this.#handoverWithinMs = undefined;
					pending.close(1000);
					if (pendingLoss) void this.#retry(pendingLoss);
				}, boundMs);
				return;
			}
			void this.#retry(current);
		});
	}

	/** Starts a make-before-break pre-connect on the literal same-origin `/ws/handover` path. */
	#preConnect(): void {
		if (this.#stopped || this.#handover) return;
		let next = new HeadedWebSocket(this.#endpoint("/ws/handover"), {
			headers: { cookie: this.#options.cookie, origin: this.#options.origin },
		});
		this.#handover = next;
		next.addEventListener("open", () => {
			if (this.#stopped || this.#handover !== next) {
				next.close(1000);
				return;
			}
			clearTimeout(this.#handoverTimer);
			this.#handoverTimer = undefined;
			this.#handover = undefined;
			let openedAt = performance.now();
			let previous = this.#socket;
			let loss = this.#handoverLoss;
			this.#handoverLoss = undefined;
			if (!loss) {
				loss = {
					code: 1012,
					announced: true,
					...(this.#spread === undefined ? {} : { reconnectSpreadMs: this.#spread }),
					lostAt: openedAt,
					attempts: [],
				};
				this.losses.push(loss);
			}
			let attempt: Attempt = {
				offsetMs: 0,
				opened: true,
				upgradeMs: Math.max(0, Math.round(openedAt - loss.lostAt)),
			};
			loss.attempts.push(attempt);
			loss.socketOpenedAt = openedAt;
			this.#socket = next;
			this.#synced = false;
			this.#announced = false;
			this.#spread = undefined;
			if (previous) {
				for (let waiting of this.#pending.values()) {
					waiting.reject(new Lost("connection restarted"));
				}
				this.#pending.clear();
				previous.close(1000);
			}
			this.#attachSocket(next, loss, attempt, openedAt, true);
			void this.#open(next, loss);
		});
		next.addEventListener("close", () => {
			if (this.#handover !== next) return;
			clearTimeout(this.#handoverTimer);
			this.#handoverTimer = undefined;
			this.#handover = undefined;
			let pendingLoss = this.#handoverLoss;
			this.#handoverLoss = undefined;
			if (!this.#stopped && !this.#socket && pendingLoss) {
				void this.#retry(pendingLoss);
			}
		});
	}

	/** Starts one attempt; `loss` is the outage it belongs to, with its attempts so far. */
	#connect(loss: Loss | undefined): void {
		if (this.#stopped) return;
		clearTimeout(this.#handoverTimer);
		this.#handoverTimer = undefined;
		this.#handover?.close(1000);
		this.#handover = undefined;
		this.#handoverLoss = undefined;
		let startedAt = performance.now();
		let attempt: Attempt | undefined = loss
			? { offsetMs: Math.round(startedAt - loss.lostAt), opened: false }
			: undefined;
		if (loss && attempt) loss.attempts.push(attempt);
		let socket = new HeadedWebSocket(this.#endpoint(), {
			headers: { cookie: this.#options.cookie, origin: this.#options.origin },
		});
		this.#socket = socket;
		this.#announced = false;
		this.#spread = undefined;
		this.#attachSocket(socket, loss, attempt, startedAt, false);
	}

	async #retry(loss: Loss): Promise<void> {
		let plan = next({
			restarting: loss.announced,
			attempts: loss.attempts.length,
			lostAt: loss.lostAt,
			now: performance.now(),
			random: Math.random,
			said: loss.reconnectSpreadMs,
			jitterMs: this.#options.jitterMs,
		});
		if (plan.probe) {
			let status = await this.#probe();
			let last = loss.attempts.at(-1);
			if (last) last.probe = status;
		}
		await Bun.sleep(plan.delayMs);
		this.#connect(loss);
	}

	async #open(socket: WebSocket, loss: Loss | undefined): Promise<void> {
		let resume = this.#epoch
			? { epoch: this.#epoch, vector: encode(Y.encodeStateVector(this.#peer.doc)) }
			: {};
		let reply: Frame;
		try {
			let rid = crypto.randomUUID().slice(0, 8);
			reply = await new Promise<Frame>((resolve, reject) => {
				this.#pending.set(rid, { resolve, reject });
				socket.send(
					JSON.stringify({ ...resume, kind: "plan:open", ts: Math.floor(Date.now() / 1000), rid }),
				);
			});
		} catch {
			return;
		}
		if (this.#socket !== socket) return;
		if (reply.kind === "session:error") {
			this.resets.push({ at: performance.now(), reason: `open refused: ${String(reply.message)}` });
			return;
		}
		let epoch = String(reply.epoch);
		if (this.#epoch !== undefined && this.#epoch !== epoch) {
			this.resets.push({ at: performance.now(), reason: "replaced" });
			this.#outbox.clear();
			this.#made.clear();
			this.#carries.clear();
		}
		this.#epoch = epoch;
		this.revision = Number(reply.revision ?? 0);
		await this.#peer.receive(decode(String(reply.update)));
		this.#synced = true;
		if (loss) loss.reopenedAt = performance.now();
		this.#intake = [];
		this.#queue = this.#merge(this.#inOrder(this.#outbox.keys()));
		this.#pump();
		for (let release of this.#waiting.splice(0)) release();
	}

	#send(id: string): void {
		let update = this.#outbox.get(id);
		let socket = this.#socket;
		if (!update || !this.#epoch || !socket || socket.readyState !== WebSocket.OPEN) return;
		this.#intake.push({ id, bytes: update.byteLength });
		socket.send(JSON.stringify({
			kind: "plan:update",
			ts: Math.floor(Date.now() / 1000),
			rid: crypto.randomUUID().slice(0, 8),
			epoch: this.#epoch,
			id,
			update: encode(update),
		}));
		this.#sentAt.set(id, performance.now());
	}

	/**
	 * Sends a new update when nothing waits before it and the window has room, and otherwise holds it
	 * at the end of the queue, merged into the last one held while they stay under `MERGE_BYTES`, as
	 * the provider's `#release` does. Until the document is open again, every update is held: the
	 * open sends the outbox in the order it was made.
	 */
	#release(id: string): void {
		let bytes = this.#outbox.get(id)!.byteLength;
		if (this.#synced && this.#queue.length === 0 && this.#room(bytes)) return this.#send(id);
		let last = this.#queue.at(-1);
		if (last !== undefined && this.#outbox.get(last)!.byteLength + bytes <= MERGE_BYTES) {
			this.#queue[this.#queue.length - 1] = this.#combine([last, id]);
		} else {
			this.#queue.push(id);
		}
		if (!this.#pumping) this.#pump();
	}

	#resend(): void {
		if (!this.#synced) return;
		let queued = new Set(this.#queue);
		let overdue = this.#inOrder(this.#outbox.keys()).filter(id =>
			!queued.has(id) && performance.now() - (this.#sentAt.get(id) ?? 0) > RESEND_MS
		);
		for (let group of this.#group(overdue)) {
			// Checked before merging, so what isn't sent keeps its ids and is settled by their
			// acknowledgements, as the provider does.
			let bytes = group.reduce((sum, id) => sum + this.#outbox.get(id)!.byteLength, 0);
			if (this.#room(bytes)) this.#send(this.#combine(group));
		}
	}

	/**
	 * Sends the queue's next entry if the window has room, and comes back for the one after it, at
	 * most one per `REPLAY_MS`, as the provider's `#pump` does.
	 */
	#pump(): void {
		clearTimeout(this.#pumping);
		this.#pumping = undefined;
		let next = this.#queue[0];
		if (next === undefined || !this.#synced) return;
		if (!this.#room(this.#outbox.get(next)!.byteLength)) return;
		this.#queue.shift();
		if (this.#queue.length > 0) this.#pumping = setTimeout(() => this.#pump(), REPLAY_MS);
		this.#send(next);
	}

	/**
	 * Whether an update, sent for the first time or again, stays within the window with what may
	 * still wait in the intake, every copy counted, as the provider's `#room` does.
	 */
	#room(bytes: number): boolean {
		let held = 0;
		for (let sent of this.#intake) held += sent.bytes;
		return this.#intake.length === 0
			|| (this.#intake.length < WINDOW_FRAMES && held + bytes <= WINDOW_BYTES);
	}

	/**
	 * Replaces the outbox entries `ids` with as few merged ones as stay under `MERGE_BYTES`, as the
	 * provider does, and returns the ids that now hold them. A merged entry has a new id, so a late
	 * acknowledgement of one it replaced settles nothing; its own settles every word it carries.
	 */
	#merge(ids: string[]): string[] {
		return this.#group(ids).map(group => this.#combine(group));
	}

	/** Splits `ids` into runs that stay under `MERGE_BYTES` together, changing nothing yet. */
	#group(ids: string[]): string[][] {
		let groups: string[][] = [];
		let size = 0;
		for (let id of ids) {
			let bytes = this.#outbox.get(id)?.byteLength;
			if (bytes === undefined) continue;
			let group = groups.at(-1);
			if (!group || size + bytes > MERGE_BYTES) {
				groups.push([id]);
				size = bytes;
			} else {
				group.push(id);
				size += bytes;
			}
		}
		return groups;
	}

	/**
	 * Replaces the outbox entries `group` with one merged entry, as old as its first part, as the
	 * provider does, and returns the id that holds it.
	 */
	#combine(group: string[]): string {
		if (group.length === 1) return group[0]!;
		let id = `${this.marker}-merged-${this.#counter++}`;
		this.#outbox.set(id, Y.mergeUpdates(group.map(part => this.#outbox.get(part)!)));
		this.#made.set(id, Math.min(...group.map(part => this.#made.get(part)!)));
		this.#carries.set(id, group.flatMap(part => this.#carries.get(part) ?? [part]));
		for (let part of group) {
			this.#outbox.delete(part);
			this.#made.delete(part);
			this.#carries.delete(part);
			this.#sentAt.delete(part);
		}
		return id;
	}

	/** `ids` in the order their edits were made, which is the order an open sends them in. */
	#inOrder(ids: Iterable<string>): string[] {
		return [...ids].sort((a, b) => this.#made.get(a)! - this.#made.get(b)!);
	}

	#receive(raw: string): void {
		let frame: Frame;
		try {
			frame = JSON.parse(raw) as Frame;
		} catch {
			return;
		}
		if (frame.rid) {
			let waiting = this.#pending.get(frame.rid);
			if (waiting) {
				this.#pending.delete(frame.rid);
				waiting.resolve(frame);
				return;
			}
		}
		switch (frame.kind) {
			case "plan:ack": {
				let id = String(frame.id);
				// Let in, and so was every update sent before it: the intake takes them in order.
				let letIn = this.#intake.findIndex(sent => sent.id === id);
				if (letIn >= 0) this.#intake.splice(0, letIn + 1);
				let queued = this.#queue.indexOf(id);
				if (queued >= 0) this.#queue.splice(queued, 1);
				this.#made.delete(id);
				if (this.#outbox.delete(id)) {
					let words = this.#carries.get(id) ?? [id];
					this.#carries.delete(id);
					this.#sentAt.delete(id);
					// Each word's own wait, from when it was made.
					for (let word of words) {
						this.acknowledged++;
						let made = this.#madeAt.get(word);
						if (made !== undefined) {
							let ms = performance.now() - made;
							this.ackMs.push(ms);
							this.acks.push({ at: performance.now(), ms });
						}
						this.#madeAt.delete(word);
					}
				}
				// The window has room for more of the backlog.
				if (!this.#pumping) this.#pump();
				break;
			}
			case "plan:update":
				if (frame.epoch === this.#epoch) void this.#peer.receive(decode(String(frame.update)));
				break;
			case "plan:reset":
				if (frame.epoch !== this.#epoch) {
					this.resets.push({ at: performance.now(), reason: String(frame.reason) });
				}
				break;
			case "session:restarting":
				this.#announced = true;
				this.#spread = frame.reconnectSpreadMs;
				if (frame.early === true && frame.nextPath === "/ws/handover") {
					let within = frame.reconnectWithinMs;
					this.#handoverWithinMs =
						typeof within === "number" && Number.isFinite(within) && within > 0
							? within
							: undefined;
					this.#preConnect();
				}
				break;
			case "comment:sync":
				this.threads = frame.threads as typeof this.threads;
				break;
			case "comment:opened":
				this.threads.push(frame.thread as (typeof this.threads)[number]);
				break;
		}
	}
}
