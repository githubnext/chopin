import type { DocumentTarget } from "../plan/service";
import type { StorageAdapter } from "../storage/port";

/** Edits closer together than this read as one session in Activity. */
export const VERSION_IDLE_MS = 10 * 60_000;
/** A session spans at most this long, so a document edited without a pause still has points to go back to. */
export const VERSION_SPAN_MS = 10 * 60_000;
/** While edits go on, a document's history is written at most this often. */
export const VERSION_WRITE_MS = 30_000;

type Options = {
	/** How long writes of one document's history wait for each other (`VERSION_WRITE_MS`). */
	writeMs?: number;
	/** Runs `action` after `ms`, returning what cancels it. */
	after?: (ms: number, action: () => void) => () => void;
};

/** Changes of one document not yet written: the latest, and everyone whose they were. */
type Pending = {
	target: DocumentTarget;
	authors: string[];
	startedAt: Date;
	at: Date;
	written: PromiseWithResolvers<void>;
};

/** The time after a document's write in which its next changes wait, and what has waited. */
type Window = { cancel: () => void; pending?: Pending };

/** A person's change, or Chopin's own: the two never share a session. */
function people(target: DocumentTarget): boolean {
	return target.author !== undefined;
}

/**
 * Records persisted document changes as editing sessions: a session for each burst of editing,
 * people's edits together whoever made them, and Chopin's apart.
 *
 * Each record writes the whole document, so a document's changes are written together: the first
 * at once, those after it at most every `VERSION_WRITE_MS`. A change of kind (people's or Chopin's)
 * first writes what came before, and a restore is written at once as a session of its own. Storage
 * decides which session a write extends.
 *
 * History is derived from commits that already happened, so a failure here is logged and never
 * blocks or rolls back an edit. One document's writes run in order.
 */
export class DocumentHistory {
	#queues = new Map<string, Promise<void>>();
	#windows = new Map<string, Window>();
	#writeMs: number;
	#after: (ms: number, action: () => void) => () => void;

	constructor(
		private storage: StorageAdapter,
		private clock: () => Date = () => new Date(),
		options: Options = {},
	) {
		this.#writeMs = options.writeMs ?? VERSION_WRITE_MS;
		this.#after = options.after ?? ((ms, action) => {
			let timer = setTimeout(action, ms);
			return () => clearTimeout(timer);
		});
	}

	/** Resolves once the change is written, or could not be. */
	record(target: DocumentTarget): Promise<void> {
		let id = target.channelId;
		let now = this.clock();
		let window = this.#windows.get(id);
		let pending = window?.pending;
		if (window && pending && (target.newSession || people(pending.target) !== people(target))) {
			window.pending = undefined;
			this.#enqueue(id, pending);
			pending = undefined;
		}
		let authors = target.author === undefined ? [] : [target.author];
		if (pending) {
			pending.target = target;
			pending.at = now;
			for (let author of authors) {
				if (!pending.authors.includes(author)) pending.authors.push(author);
			}
			return pending.written.promise;
		}
		let change: Pending = {
			target,
			authors,
			startedAt: now,
			at: now,
			written: Promise.withResolvers(),
		};
		if (window && !target.newSession) {
			window.pending = change;
		} else {
			// The first change after a quiet spell is written at once; so is a restore, a session of its own.
			this.#enqueue(id, change);
			this.#open(id);
		}
		return change.written.promise;
	}

	/** Writes every change not yet written and settles every write, for shutdown. */
	async flush(): Promise<void> {
		for (let [id, window] of this.#windows) {
			window.cancel();
			this.#windows.delete(id);
			if (window.pending) this.#enqueue(id, window.pending);
		}
		await Promise.all(this.#queues.values());
	}

	/** Holds the document's next changes for `writeMs`, then writes them and holds again. */
	#open(id: string): void {
		this.#windows.get(id)?.cancel();
		let window: Window = { cancel: () => {} };
		window.cancel = this.#after(this.#writeMs, () => {
			if (this.#windows.get(id) !== window) return;
			this.#windows.delete(id);
			if (!window.pending) return;
			this.#enqueue(id, window.pending);
			this.#open(id);
		});
		this.#windows.set(id, window);
	}

	#enqueue(id: string, pending: Pending): void {
		let target = pending.target;
		let previous = this.#queues.get(id) ?? Promise.resolve();
		let next = previous.then(async () => {
			try {
				await this.storage.versions.record({
					channelId: id,
					...(pending.authors.length > 0
						? { authorId: pending.authors[0]!, authorIds: pending.authors }
						: {}),
					revision: target.revision,
					source: target.source,
					sourceHash: target.sourceHash,
					startedAt: pending.startedAt,
					now: pending.at,
					idleMs: VERSION_IDLE_MS,
					spanMs: VERSION_SPAN_MS,
					...(target.newSession ? { newSession: true } : {}),
				});
			} catch (err) {
				console.warn(`[history] could not record a version of ${id}:`, err);
			}
		});
		this.#queues.set(id, next);
		void next.then(() => {
			pending.written.resolve();
			if (this.#queues.get(id) === next) this.#queues.delete(id);
		});
	}
}
