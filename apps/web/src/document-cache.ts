/**
 * The documents a reader opened, kept in this browser's IndexedDB so that opening one again starts
 * from it rather than waiting for the server.
 *
 * Each copy is one person's (`user`) of one document (`channel`). Another account signed in to this
 * browser never reads it: the first document that account opens deletes every copy of anyone else's.
 * Signing out, or a visit that finds nobody signed in, deletes every copy, and a document the server
 * refuses or deletes takes its copy with it, and is kept by no tab until the server finds it again. What a copy holds is the editor's to decide
 * (`PlanProvider` keeps only what the server acknowledged); this keeps it, bounds it and lets it go.
 *
 * A browser that won't keep site data, a private window that keeps it in memory only, a full disk
 * or a damaged profile all read here as nothing kept: every request is guarded, nothing here throws,
 * and the document opens from the server as it always did. Nothing is said to the person.
 */

import { capture, hide } from "./first-screen";

import type { CachedDocument, DocumentCache } from "@chopin/editor";
import type { FirstScreen } from "./first-screen";

const NAME = "chopin-documents";
/**
 * What is kept changes shape when this does. Opening a database of an older version drops every
 * store in it rather than reading it, and a newer one (a deploy rolled back) is not opened at all.
 */
const SCHEMA = 1;
/**
 * The Yjs state of each document, and the first screen drawn from it when it was kept:
 * `{ user, channel, epoch, state, screen? }`.
 */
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
 * Under `META` too, a mark for each document the server refused this reader, by id and by address:
 * another tab still showing it may keep it again before its own room hears of the refusal, and the
 * next visit would show that copy's first screen before its lookup refused it in turn. While marked,
 * nothing of the document is kept, read or shown; the server finding it for the reader again clears
 * the mark (`confirmDocument`), but only an answer to a lookup asked after it was made: a mark holds
 * the time it was made, as an answer that was already on its way says nothing of the refusal since.
 */
function refusal(user: string, kind: "channel" | "path", value: string): IDBValidKey {
	return ["refused", user, kind, kind === "path" ? place(value) : value];
}

/**
 * Under `META` as well, which document each address this reader reached it by named: each the server
 * found it at (`confirmDocument`) and each its room showed it at (`at`), recorded as soon as it is,
 * so that an address it later refuses (an old slug of a renamed document included) finds the copy to
 * delete, and a visit to it finds the first screen to show.
 */
function address(user: string, path: string): IDBValidKey {
	return ["at", user, place(path)];
}

/** The document `path` names for `user`, as the server last found it or as its copy was kept at. */
async function named(
	meta: IDBObjectStore,
	entries: IDBObjectStore,
	user: string,
	path: string,
): Promise<string | undefined> {
	let [found, entry] = await Promise.all([
		result(meta.get(address(user, path))),
		result(entries.index("path").get([user, place(path)]) as IDBRequest<Entry | undefined>),
	]);
	return typeof found === "string" ? found : entry?.channel;
}

async function refused(
	meta: IDBObjectStore,
	user: string,
	channel: string | undefined,
	path: string | undefined,
): Promise<boolean> {
	let marks = await Promise.all([
		channel === undefined ? undefined : result(meta.get(refusal(user, "channel", channel))),
		path === undefined ? undefined : result(meta.get(refusal(user, "path", path))),
	]);
	return marks.some(Boolean);
}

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
type State = {
	user: string;
	channel: string;
	epoch: string;
	state: Uint8Array;
	screen?: FirstScreen;
};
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
		if (owner !== user || await refused(meta, user, channel, undefined)) return;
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
	screen: FirstScreen | undefined,
): Promise<void> {
	if (copy.state.byteLength > MAX_STATE) return remove(user, channel);
	// Only while this account still holds the kept documents: a write that comes after signing out,
	// or after another account claimed them, finds someone else or nobody, and keeps nothing; nor
	// after the server refused this reader the document.
	let put = () =>
		change(async ({ states, entries, meta }) => {
			if (await result(meta.get(OWNER)) !== user) return;
			if (await refused(meta, user, channel, path)) return;
			states.put(
				{
					user,
					channel,
					epoch: copy.epoch,
					state: copy.state,
					...(screen ? { screen } : {}),
				} satisfies State,
			);
			entries.put(
				{
					user,
					channel,
					path: place(path),
					// The picture counts too, at the two bytes each character of its text takes.
					bytes: copy.state.byteLength
						+ (screen ? (screen.html.length + screen.css.length) * 2 : 0),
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

/** Hold the kept documents for `user`, deleting any other account's, and its marks. */
function claim(user: string): Promise<void> {
	return change(async stores => {
		if (await result(stores.meta.get(OWNER)) === user) return;
		if (await claimable(stores.meta)) hold(stores, user);
	}).catch(() => {});
}

/** In this transaction, give the kept documents to `user`, deleting any other account's. */
function hold(stores: Stores, user: string): void {
	sweep(stores, stores.entries.openCursor(), entry => entry.user !== user);
	let marks = stores.meta.openCursor();
	marks.addEventListener("success", () => {
		let at = marks.result;
		if (!at) return;
		if (Array.isArray(at.key) && at.key[1] !== user) at.delete();
		at.continue();
	});
	stores.meta.put(user, OWNER);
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
	/** The room shows the document at `path`, which names it from now on. */
	at(path: string): void;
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
	let gone = false;
	// Writes and deletions of this copy land in the order they were asked for. Each one's transaction
	// is made only once the one before it has committed, so a sign-out or a refusal asked for in
	// between, here or in another tab, comes first and the write finds it and keeps nothing.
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
			if (gone) return;
			let at = path();
			// Drawn in the same task as the copy was taken, so it shows nothing the copy lacks.
			let screen = capture(channel);
			then(() => write(user, channel, at, copy, screen));
		},
		forget() {
			reading = undefined;
			then(() => remove(user, channel));
		},
		refuse() {
			gone = true;
			reading = undefined;
			hide(channel);
			let at = path();
			then(() =>
				change(async ({ states, entries, meta }) => {
					states.delete([user, channel]);
					entries.delete([user, channel]);
					// Marked only while this account holds the store: after signing out nothing is.
					if (await result(meta.get(OWNER)) !== user) return;
					meta.put(Date.now(), refusal(user, "channel", channel));
					meta.put(Date.now(), refusal(user, "path", at));
				})
			);
		},
		at(path) {
			// At once, not with the next copy kept, which may never come: an address this page goes
			// on to leave unkept is still one a refusal may arrive on.
			then(() =>
				change(async ({ meta }) => {
					if (await result(meta.get(OWNER)) === user) meta.put(channel, address(user, path));
				})
			);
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
	hide();
	return change(async ({ states, entries, meta }) => {
		if (await result(meta.get(OWNER)) !== user) return;
		for (let path of paths) {
			meta.put(Date.now(), refusal(user, "path", path));
			let channel = await named(meta, entries, user, path);
			if (channel === undefined) continue;
			states.delete([user, channel]);
			entries.delete([user, channel]);
			meta.put(Date.now(), refusal(user, "channel", channel));
		}
	}).catch(() => {});
}

/** Delete this reader's copy of the document `channel`, which the server just refused them. */
export function forgetDocument(user: string, channel: string): Promise<void> {
	hide(channel);
	return change(async ({ states, entries, meta }) => {
		if (await result(meta.get(OWNER)) !== user) return;
		states.delete([user, channel]);
		entries.delete([user, channel]);
		meta.put(Date.now(), refusal(user, "channel", channel));
	}).catch(() => {});
}

/**
 * The server found the document `channel`, asked for at `paths` at the time `asked`, for this reader:
 * a refusal marked before that time no longer holds, and each of those addresses names it from now
 * on. The first document an account opens may be found before its room has claimed the kept
 * documents, so this claims them too, once a page as the room would (`claim`): an address recorded
 * only with a copy kept later would be lost with a page that keeps none. Where they are not this
 * account's and may not be claimed, nothing is written.
 */
export function confirmDocument(
	user: string,
	channel: string,
	paths: string[],
	asked: number,
): Promise<void> {
	// One account's documents are kept at a time, and a page claims them once, as its rooms do.
	let first = claimed !== user;
	claimed = user;
	return change(async stores => {
		let { meta } = stores;
		if (await result(meta.get(OWNER)) !== user) {
			// Not again by a page that claimed them before, as they are someone else's since; nor by a
			// page of a session that has ended since it started, which would keep that account's
			// documents again after its sign-out, or delete the next account's.
			if (!first || !await claimable(meta)) return;
			hold(stores, user);
		}
		for (let path of paths) meta.put(channel, address(user, path));
		let marks = [
			refusal(user, "channel", channel),
			...paths.map(path => refusal(user, "path", path)),
		];
		let made = await Promise.all(marks.map(mark => result(meta.get(mark))));
		for (let [index, mark] of marks.entries()) {
			let at = made[index];
			if (typeof at !== "number" || at < asked) meta.delete(mark);
		}
	}).catch(() => {});
}

/**
 * The first screen kept of the document at `path`, with whose copy it is and of which document, read
 * before anyone is known to be signed in: `owner` must be the session's account before it is shown.
 */
export async function firstScreenAt(
	path: string,
): Promise<{ owner: string; channel: string; screen: FirstScreen } | undefined> {
	let found: { owner: string; channel: string; screen: FirstScreen } | undefined;
	await change(async ({ states, entries, meta }) => {
		let owner = await result(meta.get(OWNER));
		if (typeof owner !== "string") return;
		let channel = await named(meta, entries, owner, path);
		if (channel === undefined || await refused(meta, owner, channel, path)) return;
		let value = await result(states.get([owner, channel]) as IDBRequest<State | undefined>);
		if (value?.user === owner && value.screen) found = { owner, channel, screen: value.screen };
	}).catch(() => {});
	return found;
}
