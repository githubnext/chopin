/**
 * The documents a reader opened, kept in this browser's IndexedDB so that opening one again starts
 * from it rather than waiting for the server.
 *
 * Each copy is one person's (`user`) of one document (`channel`). Another account signed in to this
 * browser never reads it: the first document that account opens deletes every copy of anyone else's.
 * Signing out, or a visit that finds nobody signed in, deletes every copy, and a document the server
 * refuses or deletes takes its copy with it. What a copy holds is the editor's to decide
 * (`PlanProvider` keeps only what the server acknowledged); this keeps it, bounds it and lets it go.
 *
 * A browser that won't keep site data, a private window that keeps it in memory only, a full disk
 * or a damaged profile all read here as nothing kept: every request is guarded, nothing here throws,
 * and the document opens from the server as it always did. Nothing is said to the person.
 */

import type { CachedDocument, DocumentCache } from "@chopin/editor";

const NAME = "chopin-documents";
/**
 * What is kept changes shape when this does. Opening a database of an older version drops every
 * store in it rather than reading it, and a newer one (a deploy rolled back) is not opened at all.
 */
const SCHEMA = 1;
/** The Yjs state of each document: `{ user, channel, epoch, state }`. */
const STATES = "states";
/**
 * What eviction reads without loading a state, and where the document was opened from:
 * `{ user, channel, path, bytes, usedAt }`.
 */
const ENTRIES = "entries";
/**
 * Whose documents are kept, under `OWNER`. Every copy is written in one transaction with a check of
 * it, and signing out deletes it with every copy, so a write still on its way when someone signs out,
 * from this tab or another still showing a document, finds nobody and keeps nothing.
 */
const META = "meta";
const OWNER = "owner";
/**
 * Under `META` too, when every copy was last deleted as nobody was signed in. A page that started
 * before then belonged to a session that has ended, here or in another tab, and claims nothing
 * again: a room of its that opens afterwards, its lookup answered just before the session ended,
 * would otherwise keep that account's documents after its sign-out.
 */
const CLEARED = "cleared";

/**
 * A state past the size at which the server compacts the document's history is not kept, as one
 * document would then take much of what every document may.
 */
export const MAX_STATE = 4 * 1024 * 1024;
/** Past either, the copies opened least recently go first. */
export const MAX_TOTAL = 64 * 1024 * 1024;
export const MAX_DOCUMENTS = 100;
/**
 * How long an open waits for its copy to be read before going to the server without it. Reading
 * started when the document's room did, so it is usually done long before.
 */
const TAKE_MS = 300;
/** How long signing out waits for every copy to be deleted. */
const CLEAR_MS = 1_000;

type Key = [user: string, channel: string];

/**
 * A document's address as kept: its owner and repository in lower case, as GitHub and Chopin read
 * them whatever their case, and no trailing slash, so every way of writing the address finds it.
 */
export function place(path: string): string {
	return path.replace(/\/+$/, "").split("/").map((part, index) =>
		index === 2 || index === 3 ? part.toLowerCase() : part
	).join("/");
}
type State = { user: string; channel: string; epoch: string; state: Uint8Array };
type Entry = { user: string; channel: string; path: string; bytes: number; usedAt: number };

let opening: Promise<IDBDatabase | undefined> | undefined;
/** The account this page has claimed the kept documents for, once it has read one. */
let claimed: string | undefined;

/** The database, or nothing where this browser won't open one. */
function database(): Promise<IDBDatabase | undefined> {
	return opening ??= new Promise(resolve => {
		let request: IDBOpenDBRequest;
		try {
			request = indexedDB.open(NAME, SCHEMA);
		} catch {
			// No IndexedDB, or site data is blocked and the getter throws.
			resolve(undefined);
			return;
		}
		request.addEventListener("upgradeneeded", () => {
			let db = request.result;
			for (let name of Array.from(db.objectStoreNames)) db.deleteObjectStore(name);
			db.createObjectStore(STATES, { keyPath: ["user", "channel"] });
			let entries = db.createObjectStore(ENTRIES, { keyPath: ["user", "channel"] });
			entries.createIndex("path", ["user", "path"]);
			db.createObjectStore(META);
		});
		request.addEventListener("success", () => {
			let db = request.result;
			// Another tab's newer schema waits for this one to let go, so it does.
			db.addEventListener("versionchange", () => {
				db.close();
				opening = undefined;
			});
			db.addEventListener("close", () => {
				opening = undefined;
			});
			resolve(db);
		});
		request.addEventListener("error", () => resolve(undefined));
	});
}

function result<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.addEventListener("success", () => resolve(request.result));
		request.addEventListener("error", () => reject(request.error));
	});
}

function done(transaction: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		transaction.addEventListener("complete", () => resolve());
		transaction.addEventListener(
			"abort",
			() => reject(transaction.error ?? new DOMException("aborted", "AbortError")),
		);
	});
}

type Stores = { states: IDBObjectStore; entries: IDBObjectStore; meta: IDBObjectStore };

/**
 * Run `change` in one transaction over every store, and wait for it to commit.
 *
 * `change` may await only this transaction's own requests (`result`): their answers continue it while
 * the transaction is still active, so a read and the write it decides commit together. Awaiting
 * anything else lets the transaction commit in between, and the owner check before a write would no
 * longer hold.
 */
async function change(change: (stores: Stores) => void | Promise<void>): Promise<void> {
	let db = await database();
	if (!db) return;
	let transaction = db.transaction([STATES, ENTRIES, META], "readwrite");
	await change({
		states: transaction.objectStore(STATES),
		entries: transaction.objectStore(ENTRIES),
		meta: transaction.objectStore(META),
	});
	await done(transaction);
}

/** Delete, under a cursor over `entries`, every copy `gone` picks, state and entry together. */
function sweep(
	stores: Stores,
	cursor: IDBRequest<IDBCursorWithValue | null>,
	gone: (entry: Entry) => boolean,
): void {
	cursor.addEventListener("success", () => {
		let at = cursor.result;
		if (!at) return;
		let entry = at.value as Entry;
		if (gone(entry)) {
			stores.states.delete([entry.user, entry.channel]);
			at.delete();
		}
		at.continue();
	});
}

function stored(value: unknown, user: string, channel: string): CachedDocument | undefined {
	if (!value || typeof value !== "object") return undefined;
	let { epoch, state, user: owner, channel: id } = value as Partial<State>;
	if (owner !== user || id !== channel) return undefined;
	if (typeof epoch !== "string" || !epoch || !(state instanceof Uint8Array)) return undefined;
	return { epoch, state };
}

async function read(user: string, channel: string): Promise<CachedDocument | undefined> {
	let copy: CachedDocument | undefined;
	let key: Key = [user, channel];
	await change(async ({ states, entries, meta }) => {
		let [owner, value, entry] = await Promise.all([
			result(meta.get(OWNER)),
			result(states.get(key)),
			result(entries.get(key) as IDBRequest<Entry | undefined>),
		]);
		if (owner !== user) return;
		copy = stored(value, user, channel);
		if (copy && entry) entries.put({ ...entry, usedAt: Date.now() } satisfies Entry);
	});
	return copy;
}

async function write(
	user: string,
	channel: string,
	path: string,
	copy: CachedDocument,
): Promise<void> {
	if (copy.state.byteLength > MAX_STATE) return remove(user, channel);
	// Only while this account still holds the kept documents: a write that comes after signing out,
	// or after another account claimed them, finds someone else or nobody, and keeps nothing.
	let put = () =>
		change(async ({ states, entries, meta }) => {
			if (await result(meta.get(OWNER)) !== user) return;
			states.put({ user, channel, epoch: copy.epoch, state: copy.state } satisfies State);
			entries.put(
				{
					user,
					channel,
					path: place(path),
					bytes: copy.state.byteLength,
					usedAt: Date.now(),
				} satisfies Entry,
			);
		});
	try {
		await put();
	} catch (error) {
		if (!(error instanceof DOMException) || error.name !== "QuotaExceededError") throw error;
		// The browser's room for this site is spent: this copy matters more than the others.
		await evict([user, channel]);
		await put();
	}
	await evict();
}

function remove(user: string, channel: string): Promise<void> {
	let key: Key = [user, channel];
	return change(({ states, entries }) => {
		states.delete(key);
		entries.delete(key);
	});
}

/**
 * The copies to let go: those opened least recently, from the first that would take the total past
 * `MAX_TOTAL` or the count past `MAX_DOCUMENTS`.
 */
export function evicted<T extends Pick<Entry, "bytes" | "usedAt">>(entries: T[]): T[] {
	let total = 0;
	return [...entries].sort((a, b) => b.usedAt - a.usedAt).filter((entry, index) => {
		total += entry.bytes;
		return index >= MAX_DOCUMENTS || total > MAX_TOTAL;
	});
}

/** Let the copies opened least recently go, past the limits, or all but `only` when it is given. */
async function evict(only?: Key): Promise<void> {
	await change(async stores => {
		let all = (await result(stores.entries.getAll())) as Entry[];
		let gone = only
			? all.filter(entry => entry.user !== only[0] || entry.channel !== only[1])
			: evicted(all);
		for (let entry of gone) {
			stores.states.delete([entry.user, entry.channel]);
			stores.entries.delete([entry.user, entry.channel]);
		}
	});
}

/**
 * Whether this page may claim the kept documents: none have been cleared since it started. The
 * clear's time is in whole milliseconds, so one in the millisecond the page started counts as after.
 */
async function claimable(meta: IDBObjectStore): Promise<boolean> {
	let cleared = await result(meta.get(CLEARED));
	return typeof cleared !== "number" || cleared < Math.floor(performance.timeOrigin);
}

/** Hold the kept documents for `user`, deleting any other account's. */
function claim(user: string): Promise<void> {
	return change(async stores => {
		if (await result(stores.meta.get(OWNER)) === user) return;
		if (!await claimable(stores.meta)) return;
		sweep(stores, stores.entries.openCursor(), entry => entry.user !== user);
		stores.meta.put(user, OWNER);
	}).catch(() => {});
}

function within<T>(promise: Promise<T>, ms: number, otherwise: T): Promise<T> {
	return Promise.race([
		promise,
		new Promise<T>(resolve => setTimeout(() => resolve(otherwise), ms)),
	]);
}

/** This reader's copy of one document: the editor's `DocumentCache`, and what the room tells it. */
export type KeptDocument = DocumentCache & {
	/**
	 * The server refused the document (deleted, or no longer this reader's): its copy goes, and
	 * nothing more of it is kept from this page.
	 */
	refuse(): void;
};

/**
 * This reader's copy of one document, opened at `path` (read as each copy is kept, so a renamed
 * document's copy follows it). Reading it starts at once, so that it is ready by the time the editor
 * asks; the copy is handed over once, to the first open, and a document rebuilt after a reset opens
 * from the server alone.
 */
export function documentCache(user: string, channel: string, path: () => string): KeptDocument {
	// One account's documents are kept at a time: the first this account opens claims them.
	if (claimed !== user) {
		claimed = user;
		void claim(user);
	}
	let reading: Promise<CachedDocument | undefined> | undefined = read(user, channel).catch(() =>
		undefined
	);
	let refused = false;
	// Writes and deletions of this copy land in the order they were asked for.
	let queue = Promise.resolve();
	let then = (run: () => Promise<void>) => {
		queue = queue.then(run).catch(() => {});
	};
	return {
		take() {
			let pending = reading;
			reading = undefined;
			return pending ? within(pending, TAKE_MS, undefined) : Promise.resolve(undefined);
		},
		keep(copy) {
			if (refused) return;
			let at = path();
			then(() => write(user, channel, at, copy));
		},
		forget() {
			reading = undefined;
			then(() => remove(user, channel));
		},
		refuse() {
			refused = true;
			this.forget();
		},
	};
}

/**
 * This reader's copy of the document `channel`, for the open a page asks as it starts
 * (`early-room.ts`), before any room has claimed the kept documents: nothing unless `user` holds
 * them. Like an editor's `take`, it waits `TAKE_MS` at most.
 */
export function keptCopy(user: string, channel: string): Promise<CachedDocument | undefined> {
	return within(read(user, channel).catch(() => undefined), TAKE_MS, undefined);
}

/**
 * Delete every copy kept in this browser, and whose they were, as nobody is signed in, and when
 * (`CLEARED`). Never throws, and gives up after a second rather than hold up a browser that doesn't
 * answer.
 */
export function clearDocumentCache(): Promise<void> {
	claimed = undefined;
	let clearing = change(({ states, entries, meta }) => {
		states.clear();
		entries.clear();
		meta.clear();
		meta.put(Date.now(), CLEARED);
	}).catch(() => {});
	return within(clearing, CLEAR_MS, undefined);
}

/**
 * Delete this reader's copy of the document at each of `paths`, which the server just refused them:
 * deleted, or no longer theirs to read.
 */
export function forgetDocumentAt(user: string, paths: string[]): Promise<void> {
	return change(stores => {
		for (let path of paths) {
			sweep(
				stores,
				stores.entries.index("path").openCursor(IDBKeyRange.only([user, place(path)])),
				() => true,
			);
		}
	}).catch(() => {});
}

/** Delete this reader's copy of the document `channel`, which the server just refused them. */
export function forgetDocument(user: string, channel: string): Promise<void> {
	return remove(user, channel).catch(() => {});
}
