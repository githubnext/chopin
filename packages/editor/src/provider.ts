/**
 * A Yjs provider over the room's connection.
 *
 * Lexical's collaboration plugin expects a provider that owns a transport. The
 * room already has one, so this adapts it rather than opening a second socket:
 * one connection, one gate, one reconnect policy.
 *
 * The server is authoritative. This never bootstraps a document — it syncs to
 * what the server already has, which is what stops two clients opening an
 * empty plan from both seeding it.
 */

import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";

import { trackPendingWork } from "@chopin/protocol/pending-work";
import type { Plan } from "@chopin/protocol";
import type { Provider } from "@lexical/yjs";
import type { EarlyOpen, Transport } from "./transport";

type Listener<T> = (value: T) => void;

type Events = {
	sync: boolean;
	/** The document now shows the copy kept from an earlier visit, until the server answers. */
	restored: true;
	unsaved: boolean;
	status: { status: string; message?: string };
	update: unknown;
	reload: Y.Doc;
};

/** Yjs updates are binary; the wire speaks JSON. */
function encode(value: Uint8Array): string {
	let binary = "";
	for (let byte of value) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function decode(value: string): Uint8Array {
	let binary = atob(value);
	let out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

/** A copy of the document this browser kept from an earlier visit: the server's state, and its epoch. */
export type CachedDocument = { epoch: string; state: Uint8Array };

/** Where the reader's copy of this document is kept between visits. */
export type DocumentCache = {
	/** The copy kept from an earlier visit, if there is one. */
	take(): Promise<CachedDocument | undefined>;
	/** Keep this copy in place of the last. */
	keep(copy: CachedDocument): void;
	/** The kept copy can't be used again. */
	forget(): void;
};

export type PlanProviderOptions = {
	wire: Transport;
	doc: Y.Doc;
	/**
	 * This reader's copy of the document from an earlier visit, which the document starts from
	 * before the server answers, and which is kept again as the document changes.
	 */
	cache?: DocumentCache;
	/**
	 * Told when the server rotates the epoch and local state must be discarded.
	 *
	 * `lost` is true when edits the server never acknowledged went with it, so
	 * the person can be told rather than finding out later.
	 */
	onReset?: (reason: Plan.Reset["reason"], lost: boolean) => void;
	/**
	 * Authoritative snapshot of which prose each decision and comment names.
	 *
	 * The whole snapshot: these relationships arrive together because
	 * they describe the same document at the same moment, and splitting them
	 * into separate callbacks would let a consumer act on one while holding a
	 * stale copy of another.
	 */
	onAnchors?: (
		snapshot: {
			widgets: Plan.WidgetAnchors[];
			threads: Plan.ThreadAnchors[];
			prose: Plan.ProseAnchors[];
		},
	) => void;
	/**
	 * What the agent just did, to be marked in the prose.
	 *
	 * Unlike the anchors, this is not part of opening a document: it says what
	 * changed a moment ago, which is only true for a moment. Somebody arriving
	 * afterwards is reading the plan, not watching it being written.
	 */
	onChanges?: (changes: Plan.Change[]) => void;
	/** Called just before a peer's update is applied, with whether an agent wrote it. */
	onRemoteUpdate?: (agent: boolean) => void;
};

/**
 * Bounds the unacknowledged outbox.
 *
 * Past either of these the connection has been down long enough that holding
 * every keystroke separately is wasteful. Yjs updates merge losslessly, so the
 * backlog is collapsed into one rather than trimmed: nothing is dropped, and
 * what is eventually replayed is the same document either way.
 */
const MAX_OUTBOX_BYTES = 2 * 1024 * 1024;
const MAX_OUTBOX_ITEMS = 1_000;

/**
 * Pacing for outgoing updates.
 *
 * The server takes at most 200 updates a second from one socket and drops the
 * rest without replying. Typing faster than that (a script, a held key with a
 * fast repeat) lost the excess, and Yjs then held back every later update from
 * this client until the missing one arrived, so the rest of the session never
 * reached anyone. Updates made within one interval go out merged, which keeps
 * this client well under the limit, and anything still unacknowledged after a
 * while is sent again in case it was dropped anyway.
 */
const SEND_MS = 10;
/**
 * Resends back off from this, doubling up to `MAX_RESEND_MS`, so a server that
 * is slow to commit is not also asked to take every backlog again.
 */
const RESEND_MS = 2_000;
const MAX_RESEND_MS = 30_000;
/**
 * An update sent this many times without an acknowledgement is left for the
 * next open to replay. Something other than a dropped frame is refusing it.
 */
const MAX_SENDS = 5;
/** Merged updates stay far below the server's per-update limit. */
const MERGE_BYTES = 64 * 1024;
/**
 * How much of a backlog is unacknowledged at once when the document opens again.
 *
 * The server lets a socket's frames in only once the document has finished opening, and closes a
 * socket with more than 256 frames or 16 MiB of them waiting (4429, frames too fast). A backlog
 * from a long outage can be larger than that, and sent all at once it was refused, sent again on
 * the next connection and refused again. What is typed counts too: a person pasting while the
 * document is slow to save, on a connection that stays up, filled the intake the same way. A
 * quarter of the server's limit, as a frame is a third larger than its update, leaves room for the
 * copies `#resend` may add, which stay within the same again (`#room`); the rest goes out as
 * acknowledgements come back.
 */
const WINDOW_FRAMES = 64;
const WINDOW_BYTES = 4 * 1024 * 1024;
/**
 * One frame of a backlog goes out per interval at most, so a backlog that is acknowledged at once
 * still arrives well under the server's 200 updates a second, beside what is typed.
 */
const REPLAY_MS = 16;
/**
 * How long the document stays quiet before it is kept for the next visit. Encoding a long
 * document takes a few milliseconds, so it is kept once a burst of typing or of the Planner's
 * edits has settled, not after each.
 */
const CACHE_MS = 2_000;

export class PlanProvider implements Provider {
	/**
	 * y-protocols' `Awareness` is structurally what Lexical wants, but its state
	 * is typed as an open record while Lexical narrows it to its own cursor
	 * shape. The runtime contract is identical.
	 */
	readonly awareness: Awareness & Provider["awareness"];

	readonly #wire: Transport;
	readonly #doc: Y.Doc;
	readonly #options: PlanProviderOptions;
	readonly #listeners = new Map<keyof Events, Set<Listener<never>>>();
	readonly #offs: Array<() => void> = [];

	/** Updates sent but not yet acknowledged, replayed after a reconnect. */
	readonly #outbox = new Map<string, Uint8Array>();
	#outboxBytes = 0;
	/** Outbox entries waiting for the current send interval to end. */
	readonly #unsent = new Set<string>();
	/** Outbox entries already outstanding when the resend timer last fired. */
	#overdue = new Set<string>();
	/** How often each outbox entry has been sent since the last open. */
	readonly #sends = new Map<string, number>();
	#resendDelay = RESEND_MS;
	#pacing: ReturnType<typeof setTimeout> | undefined;
	#resending: ReturnType<typeof setTimeout> | undefined;
	/**
	 * Entries not sent since the last open, in the order they were made, waiting for room in the
	 * window: the backlog the open queued, and what was typed behind it.
	 */
	#queue: string[] = [];
	#pumping: ReturnType<typeof setTimeout> | undefined;
	/**
	 * Updates sent since the last open, in order, that may still wait in the server's intake. The
	 * intake lets a socket's frames in in the order they came, so an acknowledgement says that update
	 * was let in, and so was every one sent before it.
	 */
	#waiting: Array<{ id: string; bytes: number }> = [];
	/**
	 * The connection (`Transport.generation`) the outbox was last sent again on (`#replay`). On a newer
	 * one nothing goes until its open sends the outbox again, first, so the server never gets an edit
	 * before the ones it builds on.
	 */
	#replayedOn: number | undefined;

	#epoch: string | undefined;
	/** The copy kept from an earlier visit, taken but not yet applied. */
	#copy: CachedDocument | undefined;
	/** The epoch of the kept copy the document started from, until the server has answered. */
	#cachedEpoch: string | undefined;
	/** The document changed since it was last kept. */
	#uncached = false;
	#caching: ReturnType<typeof setTimeout> | undefined;
	#synced = false;
	#connected = false;
	/**
	 * The open in flight, so a second `resume` would ask for it twice; each clears only its own, as a
	 * reconnection may have started another.
	 */
	#opening: object | undefined;
	#counter = 0;
	#generation = 0;

	constructor(options: PlanProviderOptions) {
		this.#options = options;
		this.#wire = options.wire;
		this.#doc = options.doc;
		this.awareness = new Awareness(options.doc) as PlanProvider["awareness"];
		trackPendingWork(this);
	}

	/** Whether an update has not been acknowledged yet, which a reload would lose. */
	get unsaved(): boolean {
		return this.#outbox.size > 0;
	}

	get epoch(): string | undefined {
		return this.#epoch;
	}

	/**
	 * True while the backlog has grown past the point of holding it item by item. What waits to be
	 * sent again after an open is merged already, so it doesn't count.
	 */
	get saturated(): boolean {
		let queued = 0;
		for (let id of this.#queue) queued += this.#outbox.get(id)?.byteLength ?? 0;
		return this.#outboxBytes - queued >= MAX_OUTBOX_BYTES
			|| this.#outbox.size - this.#queue.length >= MAX_OUTBOX_ITEMS;
	}

	/**
	 * Collapse the backlog into a single update.
	 *
	 * Only while the connection is down: nothing is acknowledged then, and the
	 * next open sends it all again. The merged update carries a fresh id: the
	 * ones it replaces will never be acknowledged, because they were never
	 * received. What waits to be sent again after an open is merged already
	 * and keeps its place, and what this interval made is left to `#flush`:
	 * it comes after what waits, so merged with anything before that it
	 * would go ahead of it.
	 */
	#coalesce(): void {
		let queued = new Set(this.#queue);
		this.#merge([...this.#outbox.keys()].filter(id => !queued.has(id) && !this.#unsent.has(id)));
	}

	/**
	 * Replace outbox entries with as few merged ones as stay under
	 * `MERGE_BYTES`, and return the ids that now hold them.
	 *
	 * A merged entry carries a fresh id: acknowledgements for the ones it
	 * replaces may still arrive and are ignored, and the merged one is only
	 * settled by its own.
	 */
	#merge(ids: string[]): string[] {
		return this.#group(ids).map(group => this.#combine(group));
	}

	/** Split `ids` into runs that stay under `MERGE_BYTES` together, changing nothing yet. */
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
	 * Replace the outbox entries `group` with one merged entry, and return the id that holds it.
	 *
	 * The merged entry takes its first part's place, so the outbox stays in the order the edits
	 * were made, which is the order an open sends it in (`#replay`): an edit sent before the one it
	 * builds on waits at the server, unseen by anyone, until that one comes.
	 */
	#combine(group: string[]): string {
		if (group.length === 1) return group[0]!;
		let merged = Y.mergeUpdates(group.map(id => this.#outbox.get(id)!));
		let id = `merged-${this.#counter++}`;
		let unsent = false;
		let sends = 0;
		for (let part of group) {
			this.#outboxBytes -= this.#outbox.get(part)!.byteLength;
			if (this.#unsent.delete(part)) unsent = true;
			this.#overdue.delete(part);
			sends = Math.max(sends, this.#sends.get(part) ?? 0);
			this.#sends.delete(part);
		}
		let parts = new Set(group);
		let entries = [...this.#outbox];
		this.#outbox.clear();
		for (let [key, update] of entries) {
			if (key === group[0]) this.#outbox.set(id, merged);
			else if (!parts.has(key)) this.#outbox.set(key, update);
		}
		this.#outboxBytes += merged.byteLength;
		if (unsent) this.#unsent.add(id);
		if (sends > 0) this.#sends.set(id, sends);
		return id;
	}

	// -- provider surface ----------------------------------------------------

	on<K extends keyof Events>(type: K, cb: Listener<Events[K]>): void {
		let set = this.#listeners.get(type) ?? new Set();
		set.add(cb as Listener<never>);
		this.#listeners.set(type, set);
	}

	off<K extends keyof Events>(type: K, cb: Listener<Events[K]>): void {
		this.#listeners.get(type)?.delete(cb as Listener<never>);
	}

	#emit<K extends keyof Events>(type: K, value: Events[K]): void {
		for (let listener of this.#listeners.get(type) ?? []) {
			(listener as Listener<Events[K]>)(value);
		}
	}

	/**
	 * Open the document, or bring it back up to date.
	 *
	 * Safe to call whenever the transport says it can carry a request: on the
	 * first connection, and again after every reconnect.
	 *
	 * The provider used to open exactly once, when the editor mounted, and a
	 * transport comes up on its own schedule — so if the socket had not
	 * finished its handshake by then the plan never opened at all, and nothing
	 * tried again. The same gap swallowed a reconnect: `#open` is the only
	 * thing that asks for the updates missed while the connection was down and
	 * the only thing that replays the outbox, so without it the editor came
	 * back unlocked and quietly short of everybody else's edits.
	 *
	 * `#open` handles both cases already. It sends the epoch and state vector,
	 * so a resume fetches only the difference rather than the whole document.
	 */
	async resume(): Promise<void> {
		// Not attached yet, already opening, or the transport cannot carry it —
		// in the last case it will say when it can, and this runs again.
		if (!this.#connected || this.#opening) return;
		if (this.#wire.connected === false) return;

		let opening = {};
		this.#opening = opening;
		try {
			await this.#open(this.#generation);
		} finally {
			if (this.#opening === opening) this.#opening = undefined;
		}
	}

	async connect(): Promise<void> {
		if (this.#connected) return;
		this.#connected = true;
		this.#generation++;

		// Subscribe before opening: an update published between the reply being
		// built and this handler being attached would otherwise be lost.
		this.#offs.push(
			this.#wire.on<Plan.Update>("plan:update", event => this.#remote(event)),
			this.#wire.on<Plan.Ack>("plan:ack", event => {
				this.#letIn(event.id);
				this.#settle(event.id);
			}),
			this.#wire.on<Plan.Awareness>("plan:awareness", event => this.#presence(event)),
			this.#wire.on<Plan.Reset>("plan:reset", event => this.#reset(event)),
			// Refused outright rather than dropped: repeating it changes nothing.
			this.#wire.on<{ message?: string }>("session:error", event => {
				if (event.message === "implementation is active") this.#park();
			}),
			this.#wire.on<Plan.Changes>("plan:changes", event => {
				if (event.epoch === this.#epoch) this.#options.onChanges?.(event.changes);
			}),
			this.#wire.on<Plan.Anchors>("plan:anchors", event => {
				if (event.epoch === this.#epoch) {
					this.#anchors({
						widgets: event.widgets,
						threads: event.threads,
						prose: event.prose ?? [],
					});
				}
			}),
		);

		this.#doc.on("update", this.#local);
		this.#doc.on("update", this.#changed);
		this.awareness.on("update", this.#announce);

		// Held as an open in flight, so a `resume` the connection asks for meanwhile waits for the
		// kept copy rather than opening without it.
		let generation = this.#generation;
		let opening = {};
		this.#opening = opening;
		let copy: CachedDocument | undefined;
		try {
			let early = this.#wire.takeOpen<Plan.Open.Reply>?.();
			if (early) {
				// The copy this room read for its first open is spent unread: the document starts from
				// the one the early open was asked with, and one rebuilt later opens from the server
				// alone, as it would have.
				void this.#options.cache?.take();
				return await this.#openEarly(generation, early);
			}
			copy = await this.#options.cache?.take();
		} finally {
			if (this.#opening === opening) this.#opening = undefined;
		}
		if (!this.#connected || generation !== this.#generation) return;
		this.#copy = copy;
		// A connection that can't carry the open yet shows the copy now; otherwise `#open` asks first
		// and shows it while the server answers.
		if (this.#wire.connected === false && !this.#restore()) return;
		await this.resume();
	}

	/**
	 * Start from the copy of the document this browser kept on an earlier visit, so the reader sees
	 * it before the server answers.
	 *
	 * Applied as the provider, as the server's state is, because it is the server's state from that
	 * visit: under any other origin `#local` would send it all back as one edit. The copy holds
	 * only what the server acknowledged (`#cache`), so the open's state vector asks for exactly what
	 * it lacks. Its epoch goes with the open, and `#open` drops it if the server has another.
	 *
	 * False when the copy would not apply, which leaves the document in no state to keep: it is
	 * rebuilt without the copy, as a reset rebuilds it.
	 */
	#restore(): boolean {
		let copy = this.#copy;
		this.#copy = undefined;
		if (!copy) return true;
		try {
			Y.applyUpdate(this.#doc, copy.state, this);
		} catch {
			this.#unusable();
			return false;
		}
		this.#cachedEpoch = copy.epoch;
		// The document is the copy kept, so there is nothing new to keep until something changes.
		this.#uncached = false;
		this.#emit("restored", true);
		return true;
	}

	/** The kept copy is of another history, or unreadable: it goes, and the document is rebuilt. */
	#unusable(): void {
		this.#options.cache?.forget();
		// Nothing of the reader's goes with it: the document takes no edits before its first open.
		this.#discard("replaced", false);
	}

	/**
	 * Say the document could not be opened.
	 *
	 * Called by whoever started the connection, because it is the only place
	 * the rejection can be seen: `connect` is fired and forgotten, so a throw
	 * on the way in otherwise leaves the editor locked and the chrome claiming
	 * it is still loading.
	 */
	fail(message: string): void {
		this.#emit("status", { status: "failed", message });
	}

	disconnect(): void {
		// Leaving the document keeps what it has come to, while it is still synced.
		this.#cache();
		this.#connected = false;
		this.#generation++;
		this.#synced = false;

		for (let off of this.#offs) off();
		this.#offs.length = 0;

		this.#doc.off("update", this.#local);
		this.#doc.off("update", this.#changed);
		this.awareness.off("update", this.#announce);
		this.awareness.destroy();
		this.#stopTimers();

		this.#wire.send("plan:close", {});
		this.#emit("status", { status: "disconnected" });
		this.#emit("sync", false);
	}

	// -- synchronisation -----------------------------------------------------

	/**
	 * Join the document.
	 *
	 * Resuming the same epoch sends a state vector so the server replies with
	 * only the difference; a rotated epoch means local state is meaningless and
	 * the whole document is fetched instead.
	 */
	async #open(generation: number): Promise<void> {
		// A kept copy not yet shown is asked for by its own state vector, which is the document's
		// once it is applied, and applied while the server answers.
		let copy = this.#copy;
		let epoch = this.#epoch ?? this.#cachedEpoch ?? copy?.epoch;
		let vector: Uint8Array | undefined;
		try {
			vector = copy
				? Y.encodeStateVectorFromUpdate(copy.state)
				: epoch
				? Y.encodeStateVector(this.#doc)
				: undefined;
		} catch {
			return this.#unusable();
		}
		let resume = epoch && vector ? { epoch, vector: encode(vector) } : {};

		let asking = this.#wire.ask<Plan.Open.Reply>("plan:open", { ...resume });
		if (copy && !this.#restore()) return void asking.catch(() => {});
		let reply = await asking;
		if (!this.#connected || generation !== this.#generation) return;

		/*
		 * The epoch rotated while this client was away, so it never heard the
		 * reset. Its document and outbox describe a history that no longer
		 * exists: merging the new state into it keeps edits nobody else has,
		 * and every later edit is acknowledged but never applies, because it
		 * builds on them. Rebuild from the server instead, as a reset would.
		 *
		 * The same holds for a kept copy of another epoch, which goes for good.
		 */
		if (epoch !== undefined && epoch !== reply.epoch) {
			if (this.#epoch === undefined) this.#unusable();
			else this.#discard("replaced");
			return;
		}
		this.#join(reply);
	}

	/**
	 * Open the document with the open the page asked as it started, before this provider existed.
	 *
	 * That open sent the epoch and state vector of the copy the page read then (`early.copy`), so its
	 * reply is what that copy lacks, and the document starts from that copy and no other: another
	 * tab may have kept a newer one since, which the reply would not fit.
	 *
	 * A reply of another epoch is the whole document of another history. In hand already, it is seen
	 * before anything is applied, and the document is built from it alone. Arriving while the copy is
	 * shown, it can't be applied over that copy: it is offered to the next provider on this
	 * connection (`again`) before the document is rebuilt, so that the rebuilt document takes it,
	 * without a copy, rather than asking a second time.
	 *
	 * A copy that will not apply leaves a reply that may be what that copy lacked, which nothing else
	 * can use: it is given up, and the rebuilt document asks for itself.
	 *
	 * Nothing is applied while the editor is still mounting, as `connect` is called from its effect:
	 * the editor would draw a document applied then only after everything its mounting set off had
	 * rendered, which is later than a reply that arrives a moment after.
	 */
	async #openEarly(generation: number, early: EarlyOpen<Plan.Open.Reply>): Promise<void> {
		let offered = false;
		try {
			let copy = early.copy;
			if (copy && early.arrived && early.arrived.epoch !== copy.epoch) {
				this.#options.cache?.forget();
				copy = undefined;
			}
			await Promise.resolve();
			if (!this.#connected || generation !== this.#generation) return;
			this.#copy = copy;
			if (!this.#restore()) return;
			let reply = early.arrived ?? await early.reply;
			if (!this.#connected || generation !== this.#generation) return;
			if (copy && copy.epoch !== reply.epoch) {
				early.again();
				offered = true;
				this.#unusable();
				return;
			}
			this.#join(reply);
		} finally {
			if (!offered) early.done();
		}
	}

	/** Apply the server's answer to an open, which makes the document the server's. */
	#join(reply: Plan.Open.Reply): void {
		this.#epoch = reply.epoch;
		this.#cachedEpoch = undefined;

		// Server state never originates locally, so it must not be echoed back.
		Y.applyUpdate(this.#doc, decode(reply.update), this);

		if (reply.awareness) {
			applyAwarenessUpdate(this.awareness, decode(reply.awareness), this);
		}

		this.#replay();

		this.#synced = true;
		this.#emit("status", { status: "connected" });
		this.#emit("sync", true);
		this.#holdCache();

		// After the document is open, never before it.
		//
		// Anchors decorate the prose; they are not a precondition for having
		// it. Resolving them here used to sit between applying the update and
		// declaring the document synced, so anything that threw while working
		// out where a decision pointed skipped the emit — and the editor stayed
		// locked for the rest of the session, with the rejection swallowed by
		// the `void connect()` that started it.
		this.#anchors({ widgets: reply.anchors, threads: reply.threads, prose: reply.prose ?? [] });
	}

	/**
	 * Hand the relationship snapshot on, whatever it does with it.
	 *
	 * Guarded because the alternative is a highlight failing to paint and
	 * taking the document with it. A reader losing an outline is a nuisance; a
	 * room that cannot be edited is not.
	 */
	#anchors(snapshot: {
		widgets: Plan.WidgetAnchors[];
		threads: Plan.ThreadAnchors[];
		prose: Plan.ProseAnchors[];
	}): void {
		try {
			this.#options.onAnchors?.(snapshot);
		} catch (err) {
			console.error("[plan] could not resolve where decisions point:", err);
		}
	}

	/**
	 * Resend updates whose acknowledgement never arrived.
	 *
	 * Yjs updates are idempotent, so a duplicate is harmless — losing one is
	 * not, which is why the outbox survives a reconnect on the same epoch.
	 * Merged first, then sent a window at a time (`#pump`), so a long backlog
	 * does not arrive faster than the server accepts it. Only what is still
	 * unacknowledged goes again, in the order it was made (`#combine`).
	 */
	#replay(): void {
		this.#replayedOn = this.#wire.generation;
		this.#unsent.clear();
		this.#sends.clear();
		this.#resendDelay = RESEND_MS;
		this.#waiting = [];
		this.#queue = this.#merge([...this.#outbox.keys()]);
		this.#pump();
	}

	/**
	 * Send the queue's next entry if the window has room, and come back for the one after it.
	 *
	 * Called by `#replay`, by `#release`, by its own timer and by each acknowledgement, which makes
	 * room. At most one entry goes per `REPLAY_MS`: each send sets the timer, and an acknowledgement
	 * sends only while no timer is waiting. A connection that is down, or new and not yet opened on
	 * (`#behind`), stops it, and the next open replays.
	 */
	#pump(): void {
		clearTimeout(this.#pumping);
		this.#pumping = undefined;
		let next = this.#queue[0];
		if (next === undefined || !this.#epoch || this.#behind()) return;
		if (!this.#fits(this.#outbox.get(next)!.byteLength)) return;
		this.#queue.shift();
		this.#overdue.delete(next);
		// Set before sending, so an acknowledgement that comes back at once doesn't send the next one.
		if (this.#queue.length > 0) this.#pumping = setTimeout(() => this.#pump(), REPLAY_MS);
		this.#send(next);
	}

	/** Whether the connection is down, or the outbox has yet to be sent again on it (`#replayedOn`). */
	#behind(): boolean {
		return this.#wire.connected === false || this.#wire.generation !== this.#replayedOn;
	}

	/**
	 * Whether an entry of `bytes` may be sent now: what has been sent since the open and is not yet
	 * acknowledged stays within `WINDOW_FRAMES` and `WINDOW_BYTES`. One entry larger than the window
	 * goes on its own.
	 */
	#fits(bytes: number): boolean {
		let queued = new Set(this.#queue);
		let frames = 0;
		let held = 0;
		for (let [id, update] of this.#outbox) {
			if (queued.has(id) || this.#unsent.has(id)) continue;
			frames++;
			held += update.byteLength;
		}
		return frames === 0 || (frames < WINDOW_FRAMES && held + bytes <= WINDOW_BYTES);
	}

	/**
	 * Whether an update of `bytes` sent again may join what may still wait in the server's intake
	 * (`#waiting`) within `WINDOW_FRAMES` and `WINDOW_BYTES`. The intake counts every copy, and while
	 * the document is still opening nothing leaves it, so a resend then only adds to it.
	 */
	#room(bytes: number): boolean {
		let held = 0;
		for (let sent of this.#waiting) held += sent.bytes;
		return this.#waiting.length === 0
			|| (this.#waiting.length < WINDOW_FRAMES && held + bytes <= WINDOW_BYTES);
	}

	/**
	 * The server let the update `id` in, and every one sent before it. Its earliest copy still
	 * waiting: a later one, sent again, may still wait behind it.
	 */
	#letIn(id: string): void {
		let first = this.#waiting.findIndex(sent => sent.id === id);
		if (first >= 0) this.#waiting.splice(0, first + 1);
	}

	#local = (update: Uint8Array, origin: unknown): void => {
		// Anything the server or the sync layer applied is already shared.
		if (origin === this || !this.#connected) return;

		let wasSaved = !this.unsaved;
		let id = `${Date.now().toString(36)}-${this.#counter++}`;
		this.#outbox.set(id, update);
		this.#outboxBytes += update.byteLength;
		this.#unsent.add(id);
		// Collapsed only while the connection is down. On a live one the rest is on its way, and a
		// keystroke merged into it would carry it all again, up to 64 KiB a keystroke.
		if (this.saturated && this.#wire.connected !== true) this.#coalesce();
		if (wasSaved) this.#emit("unsaved", true);

		if (!this.#pacing) this.#flush();
	};

	/** Send what this interval produced, and hold anything newer until it ends. */
	#flush(): void {
		if (!this.#epoch || this.#unsent.size === 0) return;
		for (let id of this.#merge([...this.#unsent])) this.#release(id);
		this.#unsent.clear();
		this.#pacing = setTimeout(() => {
			this.#pacing = undefined;
			this.#flush();
		}, SEND_MS);
	}

	/**
	 * Send what this interval produced, or hold it in the queue behind what waits there.
	 *
	 * The window holds every update, typed or sent again after an open: what has been sent and is
	 * not acknowledged stays within `WINDOW_FRAMES` and `WINDOW_BYTES`, so a person pasting through
	 * an outage, which the connection outlives, fills the server's intake no more than a backlog
	 * does. While acknowledgements come back the window has room and the update goes at once, as it
	 * always has. A held one waits behind what is queued already, in the order it was made, and goes
	 * as acknowledgements make room (`#pump`); held ones are merged as they come, so a long stall
	 * holds few. While the outbox has yet to be sent again on this connection (`#behind`), every
	 * update is held: the open sends the outbox in the order it was made, this one last.
	 */
	#release(id: string): void {
		let bytes = this.#outbox.get(id)!.byteLength;
		// Asked while it is still unsent, so it isn't counted as one of the window's.
		let room = !this.#behind() && this.#queue.length === 0 && this.#fits(bytes);
		this.#unsent.delete(id);
		if (room) return this.#send(id);
		let last = this.#queue.at(-1);
		if (last !== undefined && this.#outbox.get(last)!.byteLength + bytes <= MERGE_BYTES) {
			this.#queue[this.#queue.length - 1] = this.#combine([last, id]);
		} else {
			this.#queue.push(id);
		}
		if (!this.#pumping) this.#pump();
	}

	/**
	 * Send again whatever has gone a whole interval without an acknowledgement.
	 *
	 * Yjs updates are idempotent, so resending one that was merely slow costs
	 * a duplicate; not resending one that was dropped costs everything after it.
	 */
	#resend(): void {
		this.#resending = undefined;
		if (!this.#connected || !this.#synced || !this.#epoch || this.#behind()) {
			// The next open replays the whole outbox.
			this.#overdue.clear();
			return;
		}
		let queued = new Set(this.#queue);
		let overdue = [...this.#outbox.keys()].filter(id =>
			this.#overdue.has(id) && !this.#unsent.has(id) && !queued.has(id)
			&& (this.#sends.get(id) ?? 0) < MAX_SENDS
		);
		let sent = false;
		for (let group of this.#group(overdue)) {
			// Not while the intake may be full of what it copies: the next interval asks again. Checked
			// before merging, so what isn't sent keeps its ids and is settled by their acknowledgements.
			let bytes = group.reduce((sum, id) => sum + this.#outbox.get(id)!.byteLength, 0);
			if (!this.#room(bytes)) continue;
			this.#send(this.#combine(group));
			sent = true;
		}
		if (sent) {
			// Backs off: the next interval is the doubled one, not the one the sends above armed.
			this.#resendDelay = Math.min(this.#resendDelay * 2, MAX_RESEND_MS);
			clearTimeout(this.#resending);
			this.#resending = undefined;
		}
		this.#overdue = new Set(this.#outbox.keys());
		let waiting = [...this.#outbox.keys()].some(id => (this.#sends.get(id) ?? 0) < MAX_SENDS);
		if (waiting) this.#armResend();
	}

	#armResend(): void {
		this.#resending ??= setTimeout(() => this.#resend(), this.#resendDelay);
	}

	/**
	 * Stop resending what is outstanding now, and send no more of the backlog. The next open still
	 * replays it.
	 */
	#park(): void {
		for (let id of this.#outbox.keys()) {
			if (!this.#unsent.has(id)) this.#sends.set(id, MAX_SENDS);
		}
		this.#queue = [];
	}

	#stopTimers(): void {
		clearTimeout(this.#pacing);
		clearTimeout(this.#resending);
		clearTimeout(this.#caching);
		clearTimeout(this.#pumping);
		this.#pacing = undefined;
		this.#resending = undefined;
		this.#caching = undefined;
		this.#pumping = undefined;
		this.#queue = [];
		this.#waiting = [];
		this.#unsent.clear();
		this.#overdue.clear();
		this.#sends.clear();
		this.#resendDelay = RESEND_MS;
	}

	/**
	 * Send one update.
	 *
	 * Fire-and-forget rather than a correlated request: acknowledgements arrive
	 * as `plan:ack` and are matched by `id`, so a keystroke does not cost a
	 * pending promise, and an update whose ack never arrives stays in the
	 * outbox until `#resend` or the next open sends it again.
	 */
	#send(id: string): void {
		let update = this.#outbox.get(id);
		if (!this.#epoch || !update) return;
		// Before sending, as its acknowledgement may come back before `send` does.
		this.#waiting.push({ id, bytes: update.byteLength });
		this.#wire.send("plan:update", { epoch: this.#epoch, id, update: encode(update) });
		this.#sends.set(id, (this.#sends.get(id) ?? 0) + 1);
		this.#armResend();
	}

	#settle(id: string): void {
		let update = this.#outbox.get(id);
		if (!update) return;
		this.#outbox.delete(id);
		this.#outboxBytes -= update.byteLength;
		this.#overdue.delete(id);
		this.#sends.delete(id);
		// Sent before an open queued it again, and acknowledged since.
		let queued = this.#queue.indexOf(id);
		if (queued >= 0) this.#queue.splice(queued, 1);
		// The server is accepting again, so the next resend need not wait long.
		this.#resendDelay = RESEND_MS;
		// And the window has room for more of the backlog.
		if (!this.#pumping) this.#pump();
		if (!this.unsaved) {
			this.#emit("unsaved", false);
			this.#holdCache();
		}
	}

	// -- the kept copy -------------------------------------------------------

	#changed = (): void => {
		if (!this.#options.cache) return;
		this.#uncached = true;
		this.#holdCache();
	};

	/** Keep the document once it has been quiet for a moment. */
	#holdCache(): void {
		if (!this.#options.cache || !this.#connected) return;
		clearTimeout(this.#caching);
		this.#caching = setTimeout(() => this.#cache(), CACHE_MS);
	}

	/**
	 * Keep the document for the next visit, only while the server has acknowledged every edit
	 * made here.
	 *
	 * The outbox lives in memory and goes with the page. A copy that held an edit still in it
	 * would bring that edit back on the next visit as state this client already has, so the open's
	 * state vector would never ask for it and nothing would ever send it: the reader would see it
	 * and nobody else ever would. Synced, on the epoch the server answered, with an empty outbox,
	 * the document holds only what the server has, and the copy is encoded in the same task. An
	 * acknowledgement that empties the outbox, or the next change, asks again.
	 */
	#cache(): void {
		clearTimeout(this.#caching);
		this.#caching = undefined;
		let cache = this.#options.cache;
		if (!cache || !this.#uncached) return;
		if (!this.#connected || !this.#synced || !this.#epoch || this.#outbox.size > 0) return;
		this.#uncached = false;
		cache.keep({ epoch: this.#epoch, state: Y.encodeStateAsUpdate(this.#doc) });
	}

	#remote(event: Plan.Update): void {
		if (event.epoch !== this.#epoch) return;
		this.#options.onRemoteUpdate?.(event.agent === true);
		Y.applyUpdate(this.#doc, decode(event.update), this);
	}

	// -- presence ------------------------------------------------------------

	#announce = (
		{ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
		origin: unknown,
	): void => {
		if (origin === this || !this.#connected || !this.#epoch) return;

		let changed = [...added, ...updated, ...removed];
		if (changed.length === 0) return;

		this.#wire.send("plan:awareness", {
			epoch: this.#epoch,
			update: encode(encodeAwarenessUpdate(this.awareness, changed)),
		});
	};

	#presence(event: Plan.Awareness): void {
		if (event.epoch !== this.#epoch) return;
		applyAwarenessUpdate(this.awareness, decode(event.update), this);
	}

	// -- epoch rotation ------------------------------------------------------

	/**
	 * The server replaced the document.
	 *
	 * Local state describes a history that no longer exists, so it is discarded
	 * rather than merged. Undo and cursors are lost by design — this is the
	 * boundary where continuity ends.
	 */
	#reset(event: Plan.Reset): void {
		// The same epoch is the server refusing an oversized update while
		// keeping the document. Sending it again would be refused again.
		if (event.epoch === this.#epoch) return this.#park();
		this.#discard(event.reason);
	}

	#discard(reason: Plan.Reset["reason"], lost = this.#outbox.size > 0): void {
		this.#outbox.clear();
		this.#stopTimers();
		this.#generation++;
		this.#outboxBytes = 0;
		this.#epoch = undefined;
		this.#copy = undefined;
		this.#cachedEpoch = undefined;
		this.#synced = false;

		this.#emit("sync", false);
		this.#options.onReset?.(reason, lost);
		if (lost) this.#emit("unsaved", false);
	}

	get synced(): boolean {
		return this.#synced;
	}
}
