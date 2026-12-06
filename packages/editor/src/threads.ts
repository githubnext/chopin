/**
 * Which comment threads the plan holds, and where they point.
 *
 * Two sources feed this and they arrive separately on purpose. What a thread
 * says comes over `comment:*`; where it points comes over `plan:anchors`, with
 * every other relationship in the plan, because a passage moves whenever the
 * document does. Joining them by id here is what keeps the server from having
 * to send the same fact twice on two schedules.
 *
 * An external store rather than React state because resolution has to re-run
 * on every editor update, and that update arrives from a Lexical listener which
 * knows nothing about rendering.
 */

import { useCallback, useSyncExternalStore } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { useEffect } from "react";

import { resolve } from "./anchors";
import { clear as unpaint, holds, paintComments, pin, unpin } from "./marks";
import { $blockPoints, $recover, $whole, locate } from "./passage";
import { blockElement, scrollToKey } from "./scroll";

import type { Binding } from "@lexical/yjs";
import type { LexicalEditor } from "lexical";
import type { Comment, Plan } from "@chopin/protocol";
import type { Marked as Selected, Points } from "./passage";
import type { Transport } from "./transport";

/** A thread being written but not yet sent. It has no id until the server gives it one. */
export type Draft = Selected & {
	/** The selection it was drafted from, kept washed while the composer is open. */
	points?: Points;
	/** Local card position; the server verifies prose, not client pixels. */
	placement?: {
		top: number;
		right: number;
		bottom: number;
		left: number;
		width: number;
		height: number;
	};
};

export type ThreadView = {
	thread: Comment.Thread;
	/**
	 * Where it points, once the anchors snapshot has caught up.
	 *
	 * The phrase it marks while it is live; the prose its acceptance produced
	 * once the agent has said what that was, which may be several blocks.
	 */
	places: Points[];
	/** Fallback block for an open thread whose exact phrase no longer resolves. */
	targetKey?: string;
	/** Its exact phrase no longer resolves, though a block of it is still here. */
	drifted: boolean;
	/**
	 * The agent has said what an accepted thread produced.
	 *
	 * Derived from the result anchor rather than tracked: `pending` already
	 * means "nobody has reviewed this since the last change", which is exactly
	 * the question the card is asking.
	 */
	applied: boolean;
	/** The prose it marks, as it currently reads. Frozen once resolved. */
	quote: string;
	/** Position in the document, for ordering the pane. Undefined if unresolved. */
	at?: number;
	/**
	 * Chopin's turn on this thread: running or queued, or why the last one
	 * ended without finishing. Absent once it finished, or if it never started.
	 */
	planner?: "working" | "stopped" | "failed" | "off";
	/**
	 * The light on its reply's edge while the document's machine starts for a note this person sent
	 * to Chopin on it (`ThreadStore.lightReply`), or `ready`, the ring that settles once it is ready.
	 */
	light?: "waiting" | "starting" | "connecting" | "ready";
};

/**
 * A resolved thread whose turn edited the document, beside the prose it wrote.
 *
 * Only these leave a trace once resolved: a thread resolved without edits has
 * nothing in the document to stand beside.
 */
export type ResolvedView = {
	thread: Comment.Thread;
	/** The blocks its turn wrote, in document order of the result anchors. */
	keys: string[];
	places: Points[];
};

export type ThreadState = {
	threads: ThreadView[];
	resolved: ResolvedView[];
	draft?: Draft;
	/** Who is writing a reply, by thread. */
	writing: { [thread: string]: string[] };
	focused?: string;
	/** Why the last attempt to mark a passage was refused. */
	error?: string;
};

const EMPTY: ThreadState = { threads: [], resolved: [], writing: {} };

/** Whether a note was taken, and if not, why, in words the composer can show. */
export type Sent = { ok: true } | { ok: false; message: string };

const UNSENT: Sent = { ok: false, message: "Not connected. Try again in a moment." };

function failed(err: unknown): Sent {
	return {
		ok: false,
		message: err instanceof Error && err.message ? err.message : "Couldn't send. Try again.",
	};
}

export class ThreadStore {
	/** The document these threads belong to, so a request can name it. */
	readonly channel: string | undefined;
	constructor(channel?: string) {
		this.channel = channel;
	}

	#state: ThreadState = EMPTY;
	#listeners = new Set<() => void>();

	#threads = new Map<string, Comment.Thread>();
	#anchors = new Map<string, Plan.ThreadAnchors>();
	#writing = new Map<string, Map<string, string>>();
	/** Chopin's turn per thread, from `comment:working` and the replies to addressed notes. */
	#planner = new Map<string, NonNullable<ThreadView["planner"]>>();
	#draft: Draft | undefined;
	#focused: string | undefined;
	/** Threads pointed at together, through a margin chip that stands for several. */
	#group: string[] = [];
	/** Threads whose card, or whose block's list, is open. */
	#opened: string[] = [];
	#error: string | undefined;
	/** The thread whose reply draws the machine's light, and what it draws. */
	#light: { thread: string; drawn: NonNullable<ThreadView["light"]> } | undefined;
	/** Who hears that this person sent a note to Chopin that Chopin will take up. */
	#asks = new Set<(thread: string) => void>();
	/**
	 * Which card the reader last asked to be taken to, and how far along it.
	 *
	 * Never cleared. Whether it is still live is the pin's answer, not this
	 * one's, and a second copy of that rule is a second thing to get wrong.
	 */
	#walk: { thread: string; index: number } | undefined;

	#binding: Binding | undefined;
	#editor: LexicalEditor | undefined;
	#wire: Transport | undefined;

	subscribe = (listener: () => void): () => void => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	snapshot = (): ThreadState => this.#state;

	/** Calls `listener` with the thread each time this person sends Chopin a note it will take up. */
	onAsk(listener: (thread: string) => void): () => void {
		this.#asks.add(listener);
		return () => this.#asks.delete(listener);
	}

	/** Draws the machine's light on `thread`'s reply, or on none. */
	lightReply(thread: string | undefined, drawn: ThreadView["light"]): void {
		let next = thread && drawn ? { thread, drawn } : undefined;
		if (next?.thread === this.#light?.thread && next?.drawn === this.#light?.drawn) return;
		this.#light = next;
		this.refresh();
	}

	attach(editor: LexicalEditor | undefined): void {
		if (this.#editor && this.#editor !== editor) unpaint(this.#editor);
		this.#editor = editor;
	}

	bind(binding: Binding | undefined): void {
		this.#binding = binding;
	}

	/**
	 * Take the room's socket, and listen on it.
	 *
	 * Returns the disposer rather than owning the lifetime: the host knows when
	 * the connection goes away, and a store that unsubscribed itself would have
	 * to guess.
	 */
	listen(wire: Transport | undefined): () => void {
		this.#wire = wire;
		if (!wire) {
			this.#threads.clear();
			this.refresh();
			return () => {};
		}

		let off = [
			wire.on<Comment.Sync>("comment:sync", frame => this.sync(frame.threads)),
			wire.on<Comment.Opened>("comment:opened", frame => this.opened(frame.thread)),
			wire.on<Comment.Said>("comment:said", frame => this.said(frame.id, frame.note)),
			wire.on<Comment.Resolved>("comment:resolved", frame => this.resolved(frame)),
			wire.on<Comment.Reopened>("comment:reopened", frame => this.reopened(frame.thread)),
			wire.on<Comment.Typing.Output>("comment:typing", frame => this.typing(frame)),
			wire.on<Comment.Working>("comment:working", frame => this.working(frame)),
		];

		return () => {
			for (let stop of off) stop();
			this.#wire = undefined;
		};
	}

	// -- acting ----------------------------------------------------------------

	/**
	 * Send the drafted comment. The thread arrives back as `comment:opened`.
	 *
	 * A refusal keeps the draft open and settles with the server's reason, so
	 * the composer can put the text back and say why rather than losing both.
	 */
	start(text: string, to?: "planner"): Promise<Sent> {
		let draft = this.#draft;
		if (!draft || !this.#wire) return Promise.resolve(UNSENT);

		let { blocks, length, offset, quote } = draft;
		return this.#wire
			.ask<Comment.Start.Reply>("comment:start", {
				blocks,
				quote,
				offset,
				length,
				text,
				...(to ? { to } : {}),
			})
			.then((frame): Sent => {
				if (!frame.ok) return { ok: false, message: frame.message };
				this.#sent(frame.thread.id, frame.planner);
				this.opened(frame.thread);
				return { ok: true };
			})
			.catch(failed);
	}

	/** Add to a thread; settles with the server's reason when it is refused. */
	reply(id: string, text: string, to?: "planner"): Promise<Sent> {
		if (!this.#wire) return Promise.resolve(UNSENT);
		return this.#wire
			.ask<Comment.Reply.Reply>("comment:reply", { id, text, ...(to ? { to } : {}) })
			.then((frame): Sent => {
				if (!frame.ok) {
					return {
						ok: false,
						message: frame.reason === "resolved"
							? "This comment was resolved."
							: frame.message,
					};
				}
				this.#sent(id, frame.planner);
				this.said(id, frame.note);
				return { ok: true };
			})
			.catch(failed);
	}

	/**
	 * Send the last note sent to Chopin on a thread whose turn failed to Chopin again; settles with
	 * the server's reason when it is refused.
	 */
	retry(id: string): Promise<Sent> {
		if (!this.#wire) return Promise.resolve(UNSENT);
		return this.#wire
			.ask<Comment.Retry.Reply>("comment:retry", { id })
			.then((frame): Sent => {
				if (!frame.ok) return { ok: false, message: frame.message };
				this.#sent(id, frame.planner);
				this.refresh();
				return { ok: true };
			})
			.catch(failed);
	}

	/** A thread's status, including one that is hidden because it was resolved. */
	status(id: string): Comment.Status | undefined {
		return this.#threads.get(id)?.status;
	}

	/**
	 * What the sender of an addressed note learns at once.
	 *
	 * The room hears the same from `comment:working`; this only spares the
	 * sender a beat of nothing, and says when no Planner will come at all.
	 */
	#sent(id: string, planner: Comment.Planner | undefined): void {
		if (!planner) return;
		this.#planner.set(id, planner === "off" ? "off" : "working");
		if (planner !== "off") { for (let ask of this.#asks) ask(id); }
	}

	/** Chopin started, finished or stopped working on a thread. */
	working(event: Comment.Working): void {
		if (event.working) this.#planner.set(event.id, "working");
		else if (event.reason) this.#planner.set(event.id, event.reason);
		else this.#planner.delete(event.id);
		this.refresh();
	}

	/**
	 * Close a thread, hiding it at once.
	 *
	 * Optimistic because a resolve changes nothing anybody else is relying on,
	 * and a card that lingers after its check was pressed reads as a miss. A
	 * refusal other than "somebody already did" puts it back, and settles false.
	 */
	resolve(id: string): Promise<boolean> {
		let thread = this.#threads.get(id);
		if (!thread || thread.status !== "open" || !this.#wire) return Promise.resolve(false);
		this.#threads.set(id, { ...thread, status: "resolved" });
		this.refresh();

		let restore = () => {
			let current = this.#threads.get(id);
			if (current?.status !== "resolved" || current.resolver) return false;
			this.#threads.set(id, { ...current, status: "open" });
			this.refresh();
			return false;
		};
		return this.#wire
			.ask<Comment.Resolve.Reply>("comment:resolve", { id })
			.then(frame => frame.ok || frame.reason === "resolved" || restore())
			.catch(restore);
	}

	/**
	 * Open a resolved thread again.
	 *
	 * Settles with the server's refusal rather than throwing, so whoever asked
	 * can say why: a document at its ceiling of open threads refuses.
	 */
	reopen(id: string): Promise<{ ok: true } | { ok: false; reason?: string }> {
		if (!this.#wire) return Promise.resolve({ ok: false });
		return this.#wire
			.ask<Comment.Reopen.Reply>("comment:reopen", { id })
			.then(frame => {
				if (!frame.ok) return { ok: false as const, reason: frame.reason };
				this.reopened(frame.thread);
				return { ok: true as const };
			})
			.catch(() => ({ ok: false as const }));
	}

	announce(id: string, writing: boolean): void {
		this.#wire?.send("comment:typing", { id, writing });
	}

	// -- what threads say ------------------------------------------------------

	/** Replace everything, from `comment:sync`. */
	sync(threads: Comment.Thread[]): void {
		this.#threads = new Map(threads.map(thread => [thread.id, thread]));
		// A turn that failed after its note was accepted is kept on the thread, so it shows to
		// whoever opens it later, with Retry.
		this.#planner = new Map(
			threads.flatMap((thread): Array<[string, "working" | "failed"]> =>
				thread.working
					? [[thread.id, "working"]]
					: thread.failed
					? [[thread.id, "failed"]]
					: []
			),
		);
		this.refresh();
	}

	opened(thread: Comment.Thread): void {
		this.#threads.set(thread.id, thread);
		// The card that was being drafted is now a real thread.
		this.#draft = undefined;
		this.refresh();
	}

	/** Unlike `opened`, leaves any draft alone: somebody else's undo is not a reply to it. */
	reopened(thread: Comment.Thread): void {
		this.#threads.set(thread.id, thread);
		if (thread.failed) this.#planner.set(thread.id, "failed");
		this.refresh();
	}

	said(id: string, note: Comment.Note): void {
		let thread = this.#threads.get(id);
		if (!thread) return;
		// A note the sender already added, arriving as a broadcast, must not
		// appear twice.
		if (thread.notes.some(existing => existing.id === note.id)) return;
		this.#threads.set(id, { ...thread, notes: [...thread.notes, note] });
		this.refresh();
	}

	resolved(event: Comment.Resolved): void {
		let thread = this.#threads.get(event.id);
		if (!thread) return;
		this.#threads.set(event.id, {
			...thread,
			status: event.status,
			resolver: event.resolver,
			at: event.at,
			quote: event.quote,
		});
		this.#writing.delete(event.id);
		this.refresh();
	}

	typing(event: Comment.Typing.Output): void {
		let entry = this.#writing.get(event.id);
		if (event.writing) {
			if (!entry) this.#writing.set(event.id, entry = new Map());
			entry.set(event.client, event.handle);
		} else {
			entry?.delete(event.client);
		}
		this.refresh();
	}

	// -- where they point ------------------------------------------------------

	/** Take a new snapshot from the server. */
	anchors(threads: Plan.ThreadAnchors[]): void {
		this.#anchors = new Map(threads.map(entry => [entry.thread, entry]));
		this.refresh();
	}

	// -- drafting --------------------------------------------------------------

	/**
	 * Start a comment on what is selected.
	 *
	 * The passage is captured now, not held as a live selection: clicking into
	 * the composer destroys the selection that summoned it, and a draft that
	 * forgot what it was about the moment you started typing would be useless.
	 */
	draft(value: Draft | undefined): void {
		this.#draft = value;
		this.#error = undefined;
		this.refresh();
	}

	focus(id: string | undefined): void {
		if (this.#focused === id) return;
		this.#focused = id;
		this.refresh();
	}

	/** Strengthen several passages at once, for a chip that stands for all of them. */
	light(ids: string[]): void {
		if (same(this.#group, ids)) return;
		this.#group = ids;
		this.refresh();
	}

	/** Underline the passages whose card is open. */
	open(ids: string[]): void {
		if (same(this.#opened, ids)) return;
		this.#opened = ids;
		this.refresh();
	}

	/**
	 * Take the reader to the prose a thread points at.
	 *
	 * A decision can have produced several blocks, so clicking again walks to
	 * the next one and round. The step is part of the pin rather than a fact
	 * about the card: a pin that has lapsed means the reader has moved on, and
	 * starting a minute later at the third place would be a jump with nothing
	 * on screen to explain it.
	 *
	 * Marked as well as scrolled. Arriving is not the same as being shown
	 * which block was meant, and the hover that lit it is over by the time the
	 * click has landed.
	 */
	reveal(id: string): void {
		let editor = this.#editor;
		let places = this.#state.threads.find(view => view.thread.id === id)?.places ?? [];
		if (!editor || places.length === 0) return;

		let walk = this.#walk;
		let index = holds("comments", editor) && walk !== undefined && walk.thread === id
			? (walk.index + 1) % places.length
			: 0;

		let place = places[index];
		if (!place) return;

		this.#walk = { thread: id, index };
		pin(editor, "comments", [place]);
		scrollToKey(editor, place.anchorKey);
	}

	/** Stop pointing at anything. The pane is going away. */
	release(): void {
		unpin(this.#editor, "comments");
		this.focus(undefined);
	}

	/**
	 * Re-resolve and repaint.
	 *
	 * Called on every editor update as well as on new data, because a passage
	 * is expressed against the document and any edit can move it.
	 *
	 * Guarded as a whole, on top of the per-thread guard inside. This runs as a
	 * Lexical update listener, and Lexical runs those in one loop with no
	 * isolation: the first to throw skips every listener after it, including
	 * the one that syncs the document. A comment failing to paint must not cost
	 * the room its collaboration.
	 */
	refresh = (): void => {
		try {
			this.#rebuild();
		} catch (err) {
			console.error("[plan] could not refresh the comment sidecar:", err);
		}
	};

	#rebuild(): void {
		let editor = this.#editor;
		let binding = this.#binding;

		let views: ThreadView[] = [];
		let resolved: ResolvedView[] = [];
		let tones: { rest: Points[]; hover: Points[]; open: Points[] } = {
			rest: [],
			hover: [],
			open: [],
		};
		let toneOf = (id: string) =>
			this.#opened.includes(id)
				? "open"
				: this.#focused === id || this.#group.includes(id)
				? "hover"
				: "rest";

		// Resolved and dismissed threads are not shown at all, so they are
		// dropped once here rather than in each branch below, where one copy of
		// the rule could outlive the other.
		let live = [...this.#threads.values()].filter(thread =>
			thread.status !== "dismissed" && thread.status !== "resolved"
		);

		let build = () => {
			if (editor && binding) {
				for (let thread of this.#threads.values()) {
					if (thread.status !== "resolved") continue;
					try {
						let anchors = this.#anchors.get(thread.id);
						let keys = anchors ? produced(binding, anchors) : [];
						let places = keys.map($blockPoints).filter((points): points is Points => !!points);
						if (places.length > 0) resolved.push({ thread, keys, places });
					} catch (err) {
						console.error(`[plan] could not place resolved comment ${thread.id}:`, err);
					}
				}
			}
			for (let thread of live) {
				/*
				 * One thread at a time, and the whole of it.
				 *
				 * A thread whose relationship cannot be read is a highlight
				 * nobody gets, not a sidecar nobody gets — and certainly not a
				 * document nobody gets. The card still renders with its quote
				 * and its notes, which is the durable part of a comment; the
				 * anchor was only ever a convenience for finding it again.
				 *
				 * The guard covers reading the snapshot as well as resolving
				 * it, because a malformed entry is as likely as an unresolvable
				 * one and would otherwise cost every other card too.
				 */
				try {
					let anchors = this.#anchors.get(thread.id);
					// Nothing resolves before the editor exists; the card still
					// renders, with the quote and no highlight.
					let placement = editor && binding && anchors
						? this.#places(binding, anchors, thread.status === "open")
						: { places: [] };
					let { places } = placement;
					let targetKey = thread.status === "open" ? placement.targetKey : undefined;
					let first = places[0];
					// Every word it marks is gone and nothing it produced is here: the thread
					// leaves with its text, and the server resolves it.
					if (thread.status === "open" && editor && anchors && places.length === 0 && !targetKey) {
						continue;
					}

					views.push({
						thread,
						places,
						// A thread whose subject was rewritten but whose result
						// resolves has not lost its place; it has moved to the
						// prose it produced, which is the whole point of accepting it.
						drifted: !!editor && !!anchors && places.length === 0,
						...(targetKey ? { targetKey } : {}),
						applied: !!anchors && !anchors.result.pending,
						quote: thread.quote ?? anchors?.subject.quote ?? "",
						...(first && editor ? { at: order(editor, first.anchorKey) } : {}),
						...(this.#planner.has(thread.id) ? { planner: this.#planner.get(thread.id) } : {}),
						...(this.#light?.thread === thread.id ? { light: this.#light.drawn } : {}),
					});

					// Accepted threads render through their inline Decision instead.
					if (thread.status === "open") tones[toneOf(thread.id)].push(...places);
				} catch (err) {
					console.error(`[plan] could not place comment ${thread.id}:`, err);
					// Unplaceable, but still worth reading.
					views.push({
						thread,
						places: [],
						drifted: true,
						applied: false,
						quote: thread.quote ?? "",
					});
				}
			}
		};

		if (editor && binding) editor.getEditorState().read(build);
		else build();
		if (this.#draft?.points) tones.hover.push(this.#draft.points);

		views.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
		if (editor) paintComments(editor, tones);

		let writing: { [thread: string]: string[] } = {};
		for (let [id, entry] of this.#writing) {
			if (entry.size > 0) writing[id] = [...new Set(entry.values())];
		}

		let next: ThreadState = {
			threads: views,
			resolved,
			writing,
			...(this.#draft ? { draft: this.#draft } : {}),
			...(this.#focused ? { focused: this.#focused } : {}),
			...(this.#error ? { error: this.#error } : {}),
		};

		// Every keystroke in the plan produces an update and almost none of
		// them move a thread. Comparing before publishing is what keeps the
		// pane from re-rendering on every character typed in the prose.
		if (JSON.stringify(next) === JSON.stringify(this.#state)) return;
		this.#state = next;
		for (let listener of this.#listeners) listener();
	}

	/** Positions first; reading is what covers the gap before the next rebase. */
	/**
	 * Where a thread points, now.
	 *
	 * The result first, when the agent has said what the decision produced.
	 * The prose a thread was about is usually the prose it asked to have
	 * rewritten, so after the turn the subject is gone by design — treating
	 * that as the thread having lost its place gets it exactly backwards. What
	 * was discussed is kept as a frozen quote; what it produced is where the
	 * decision now lives.
	 *
	 * Block-wide, because after a rewrite there is no phrase to point at,
	 * only a passage of new prose.
	 */
	#places(
		binding: Binding,
		anchors: Plan.ThreadAnchors,
		open: boolean,
	): { places: Points[]; targetKey?: string } {
		let { subject } = anchors;

		let written = () =>
			produced(binding, anchors).map($blockPoints).filter((points): points is Points => !!points);

		// An open thread is still about the phrase somebody marked, even after
		// Chopin has written something for it; only once that phrase is gone
		// does it follow what was written.
		if (!open) {
			let places = written();
			if (places.length > 0) return { places };
		}

		let located = locate(binding, subject) ?? this.#recover(binding, subject);
		let found = located && (this.#whole(binding, subject, located) ?? located);
		// Positions into deleted text all resolve to where it was cut from: no words are left.
		if (found && empty(found)) {
			let places = open ? written() : [];
			return { places };
		}
		let targetKey = subject.blocks
			.map(block => resolve(binding, block))
			.find((key): key is string => !!key);
		if (!found && open) {
			let places = written();
			if (places.length > 0) return { places };
		}
		return {
			places: found ? [found] : [],
			...(targetKey ? { targetKey } : {}),
		};
	}

	/** The phrase, read out of the prose, when its positions cannot be resolved. */
	#recover(binding: Binding, subject: Plan.Passage): Points | undefined {
		let keys = this.#keys(binding, subject);
		return keys && $recover(subject, keys);
	}

	/** The phrase whole, when a format or a link left its positions short of it. */
	#whole(binding: Binding, subject: Plan.Passage, points: Points): Points | undefined {
		let keys = this.#keys(binding, subject);
		return keys && $whole(subject, keys, points);
	}

	/** The keys of a passage's blocks here, if every one of them resolves. */
	#keys(binding: Binding, subject: Plan.Passage): string[] | undefined {
		let keys = subject.blocks
			.map(block => resolve(binding, block))
			.filter((key): key is string => !!key);
		return keys.length === subject.blocks.length ? keys : undefined;
	}
}

/**
 * The blocks a thread's turn wrote, as they are now.
 *
 * Pending means nobody has checked this since the plan moved, so it is not
 * somewhere worth sending a reader. Call inside a read.
 */
function produced(binding: Binding, anchors: Plan.ThreadAnchors): string[] {
	let { result } = anchors;
	if (result.anchors.length === 0 || result.pending) return [];
	let keys: string[] = [];
	for (let anchor of result.anchors) {
		let key = resolve(binding, anchor);
		if (key && !keys.includes(key)) keys.push(key);
	}
	return keys;
}

/** A range that covers no text. */
function empty(points: Points): boolean {
	return points.anchorKey === points.focusKey && points.anchorOffset === points.focusOffset;
}

function same(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Where a node sits among the document's blocks, for ordering the pane.
 *
 * Guarded on its own rather than left to the caller's: this reaches for the
 * DOM, and an editor without one throws rather than returning nothing. Sort
 * order is cosmetic, and losing it must not cost the thread its place.
 */
function order(editor: LexicalEditor, key: string): number | undefined {
	try {
		let block = blockElement(editor, key);
		if (!block) return undefined;

		let root = editor.getRootElement();
		if (!root) return undefined;

		let index = [...root.children].indexOf(block);
		return index === -1 ? undefined : index;
	} catch {
		return undefined;
	}
}

/** The event that asks the open document to show a comment thread. */
export const OPEN_COMMENT = "chopin:open-comment";

/** A thread id, or one whose card should take focus and whose document is named. */
export type OpenComment = string | { thread: string; focus?: true; channel?: string };

export type OpenRequest = { thread: string; focus: boolean; channel?: string };

/** Read an open request from an event's detail, or nothing when it is not one. */
export function openRequest(detail: unknown): OpenRequest | undefined {
	if (typeof detail === "string") return { thread: detail, focus: false };
	if (!detail || typeof detail !== "object" || !("thread" in detail)) return undefined;
	if (typeof detail.thread !== "string") return undefined;
	return {
		thread: detail.thread,
		focus: "focus" in detail && detail.focus === true,
		...("channel" in detail && typeof detail.channel === "string"
			? { channel: detail.channel }
			: {}),
	};
}

/**
 * Whether a comment layer answers a request. A request naming a document belongs to that
 * document alone: a root's editor stays mounted under an open child and must not claim the
 * child's thread. A request naming none, or a layer with no identity, is answered by all.
 */
export function handlesOpenComment(layer: string | undefined, target: string | undefined): boolean {
	return target === undefined || layer === undefined || layer === target;
}

/** What a layer does with a request for a thread: open it, wait for it to arrive, or say why not. */
export function openOutcome(
	view: { drifted?: boolean } | undefined,
	status: Comment.Status | undefined,
	waited: boolean,
): { open: true } | { wait: true } | { gone: string } {
	if (status === "resolved") return { gone: "This comment was resolved" };
	// Thread state arrives after the document does, and a thread whose words were just removed
	// is resolved a moment later; a request waits for either.
	if (status === undefined || (status === "open" && !view)) {
		return waited ? { gone: "This comment is no longer here" } : { wait: true };
	}
	if (status !== "open") return { gone: "This comment is no longer here" };
	if (view?.drifted) return { gone: "This comment's passage has changed" };
	return { open: true };
}

/**
 * Ask the open document to show a comment thread, from anywhere.
 *
 * An event rather than the fragment a copied link uses: following a fragment
 * is navigation, and Chat pointing at a thread should not add history or wake
 * the router. Name `channel` to reach one document when several are mounted.
 */
export function openCommentThread(
	thread: string,
	options: { focus?: boolean; channel?: string } = {},
): void {
	dispatchEvent(
		new CustomEvent<OpenComment>(OPEN_COMMENT, {
			detail: options.focus || options.channel
				? {
					thread,
					...(options.focus ? { focus: true as const } : {}),
					...(options.channel ? { channel: options.channel } : {}),
				}
				: thread,
		}),
	);
}

/** The event that asks the open document to list all of its open threads. */
export const OPEN_COMMENTS = "chopin:open-comments";

/** Ask a document's phone comment sheet to list its open threads; `channel` names the document. */
export function openCommentList(channel?: string): void {
	dispatchEvent(new CustomEvent<{ channel?: string }>(OPEN_COMMENTS, { detail: { channel } }));
}

/** Mounted inside the editor, so resolution re-runs as the document changes. */
export function ThreadObserver({ store }: { store: ThreadStore }) {
	let [editor] = useLexicalComposerContext();

	useEffect(() => {
		store.attach(editor);
		store.refresh();
		let off = editor.registerUpdateListener(store.refresh);
		return () => {
			off();
			store.attach(undefined);
		};
	}, [editor, store]);

	return null;
}

export function useThreads(store: ThreadStore): ThreadState {
	let subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
	return useSyncExternalStore(subscribe, store.snapshot, store.snapshot);
}
