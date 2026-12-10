import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
	type AcceptedManifest,
	parseV4Manifest,
	readAcceptedManifest,
	readCheckpointHead,
	type SnapshotObjectReader,
	type StoreCheckpointHead,
} from "./checkpoint-head";
import { ENVELOPE_BYTES, objectKeys, openObject, storedName } from "./encrypted-objects";
import type { ObjectKeys } from "./encrypted-objects";
import { type DelegationKey, prefixSas, SAS_VERSION, sasTime } from "./sas";
import type { CollectionItem, DocumentCollection, Lease } from "../storage/model";
import type { MachineStore } from "../storage/port";

/** Where Chopin keeps its Planners' saved files: an Azure Blob Storage container. */
export type SnapshotStoreConfig = {
	/** `https://<account>.blob.<suffix>/<container>`. */
	url: string;
	account: string;
	container: string;
	/** The user-assigned managed identity to sign in as; the VM's own where unset. */
	clientId?: string;
};

const ACCOUNT = /^[a-z0-9]{3,24}$/;
/** Azure's public Blob Storage endpoint, after the account name. */
const BLOB_SUFFIX = ".blob.core.windows.net";
const CONTAINER = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,62}$/;

/**
 * Why `SNAPSHOT_STORE_URL` can't be used: the part to change, never the value, which may hold a
 * secret.
 */
function refuse(fix: string): Error {
	return new Error(
		`SNAPSHOT_STORE_URL must be https://ACCOUNT.blob.core.windows.net/CONTAINER: ${fix}`,
	);
}

export function snapshotStoreConfig(
	env: Record<string, string | undefined>,
): SnapshotStoreConfig | undefined {
	let raw = env.SNAPSHOT_STORE_URL?.trim();
	let clientId = env.SNAPSHOT_STORE_CLIENT_ID?.trim();
	if (!raw) {
		if (clientId) throw new Error("SNAPSHOT_STORE_CLIENT_ID needs SNAPSHOT_STORE_URL");
		return undefined;
	}
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw refuse("the value isn't a URL");
	}
	if (url.username || url.password || url.search || url.hash) {
		throw refuse(
			"remove the credential, query or fragment, as Chopin signs in with its managed identity",
		);
	}
	if (url.protocol !== "https:") throw refuse("start it with https://");
	// Chopin sends its identity's token there, so only Azure's own Blob endpoint, on its usual port.
	if (url.port !== "") throw refuse("remove the port");
	if (!url.hostname.endsWith(BLOB_SUFFIX)) {
		throw refuse(
			"the host must be the storage account's Blob endpoint, ending in .blob.core.windows.net",
		);
	}
	let account = url.hostname.slice(0, -BLOB_SUFFIX.length);
	if (!ACCOUNT.test(account)) {
		throw refuse("the storage account's name is 3 to 24 lowercase letters and digits");
	}
	let container = url.pathname.replace(/^\/|\/$/g, "");
	if (!container) throw refuse("add the container's name after the host");
	if (container.includes("/")) throw refuse("name the container only, with no path after it");
	if (!CONTAINER.test(container)) {
		throw refuse(
			"the container's name is 3 to 63 lowercase letters, digits and hyphens, starting and ending with a letter or digit, with no two hyphens in a row",
		);
	}
	// Chopin's log names the client ID, so it must be one: a GUID, never a pasted secret.
	if (clientId && !GUID.test(clientId.toLowerCase())) {
		throw new Error(
			"SNAPSHOT_STORE_CLIENT_ID must be a managed identity's client ID, a GUID such as 00000000-0000-0000-0000-000000000000",
		);
	}
	return {
		url: `https://${url.hostname}/${container}`,
		account,
		container,
		...clientId ? { clientId } : {},
	};
}

/** One prefix's credential, as a Planner's Atomic reads it from its file. */
export type SnapshotCredential = { type: "azure-sas"; sas: string; expiresAt: string };

/** What a launch is handed to keep its document's saved files. */
export type SnapshotGrant = { url: string; host: string; credential: SnapshotCredential };

/** How long a user delegation key Chopin asks for lasts, and how much of it must be left to sign. */
const KEY_MS = 24 * 60 * 60_000;
const KEY_MARGIN_MS = 60 * 60_000;
/** How long before now a key or a SAS starts, for clocks a little behind Azure's. */
const SKEW_MS = 5 * 60_000;
/** The longest a SAS lasts, whatever the credential it is tied to. */
export const SNAPSHOT_SAS_MS = 15 * 60_000;

const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
/** What Azure takes as a SAS's correlation ID (`scid`). */
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** How often the store is swept for saved files nothing needs, and old probes. */
export const SNAPSHOT_SWEEP_MS = 60 * 60_000;
/** How soon a sweep that left a collection unfinished is tried again. */
const UNFINISHED_RETRY_MS = 60_000;
/** How old a machine's probe is before it goes. */
const PROBE_KEPT_MS = 24 * 60 * 60_000;
/** The folder under a repository's prefix that holds its bases, one folder per base id. */
const BASES = "_bases";
/** A base's id, the name of its folder. */
const BASE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * The names the snapshot engine writes in a document's prefix, which a collection may delete: chain
 * heads, manifests, and data objects named by their SHA-256 or by a keyed name. Anything else stays.
 */
const ENGINE_NAME =
	/^(?:heads\/[A-Za-z0-9._-]{1,128}\.json|manifests\/[A-Za-z0-9._-]{1,128}\.json|data\/(?:sha256|keyed)\/([0-9a-f]{2})\/\1[0-9a-f]{62})$/;
/**
 * A memory image's object as the engine writes it, with the image's id: its manifest, written last, or
 * one of its chunks. A collection judges only these under `memory/`, by the id Chopin issued.
 */
const MEMORY_NAME = /^memory\/(mem-[0-9a-f]{32})\/(?:manifest\.json|chunks\/[0-9]{6})$/;
/** The longest head and manifest a collection reads, as Chopin reads them elsewhere. */
const HEAD_BYTES = 4 * 1024;
const MANIFEST_BYTES = 16 * 1024 * 1024;
/** A blob that is there, but longer than a read of it may take: never taken for one that isn't. */
const TOO_LARGE = Symbol("too large");
/** How many times a planned delete is asked before a sweep leaves its collection for the next. */
const DELETE_TRIES = 3;
/** How many deletes a collection has in flight at once. */
const DELETES_AT_ONCE = 8;
/**
 * The most blobs one collection deletes, so the writes it holds back wait for one short carry-out;
 * the rest go at the next sweep.
 */
export const COLLECTION_PLAN_CAP = 1_000;

/** What a sweep asks storage: to begin, plan and end collections, and keep what each found. */
export type SnapshotCollections = Pick<
	MachineStore,
	| "beginDocumentCollection"
	| "beginBasesCollection"
	| "planCollection"
	| "endCollection"
	| "unfinishedCollections"
	| "recordSnapshotUsage"
	| "memoryImages"
>;

/**
 * A listing: the next level's prefixes, or the blobs with what each was when listed. `sound` is false
 * when a blob came back without a name, a time or an ETag Chopin can read, or named outside the
 * prefix asked for: a sweep then deletes nothing there.
 */
type Listed = {
	prefixes: string[];
	/** Each blob, and on an account with a hierarchical namespace each directory under the prefix. */
	blobs: Array<{ name: string; modified: number; etag: string; directory: boolean; size: number }>;
	/** A listed entry said the account has a hierarchical namespace: its folders are real. */
	hierarchical: boolean;
	sound: boolean;
};

type Fetch = (input: string, init?: BunFetchRequestInit) => Promise<Response>;

/** An answer, its body read whole, or only its first `cap` bytes and more (`whole: false`) when asked. */
/** Documents a sweep kept every file of, as it couldn't read their manifests, by ID. */
export type UnreadableDocuments = { keyUnavailable: string[]; unopened: string[] };

/** A document's data key that couldn't be had now: its collection keeps everything. */
const NO_KEY = Symbol("no data key");

type Answer = {
	status: number;
	statusText: string;
	headers: Headers;
	text: string;
	/** The body's bytes, as `text` decodes them. */
	bytes: Uint8Array;
	whole: boolean;
};

/** The scratch prefix probes write under, one folder per pool machine. */
const PROBE = "_probe";
/** The folder under `PROBE` that Chopin's own check at startup writes in; a machine's ID is a UUID. */
const SERVER_PROBE = "_chopin";
/** Azure's Instance Metadata Service, which gives this VM's managed identity's tokens. */
const IMDS = "169.254.169.254";
/** The role Chopin's identity needs on the account to sign credentials, and on the container to use them. */
const DELEGATOR = "Storage Blob Delegator";
const DATA = "Storage Blob Data Contributor";

/** How long after a probe of one name starts before that name may be probed again. */
export const SNAPSHOT_PROBE_EVERY_MS = 10_000;
/** How many probes this server runs at once, whoever asks. */
const PROBES_AT_ONCE = 4;

/**
 * Why Chopin can't hand out a snapshot credential, saying what to change. Its message never holds a
 * URL, a SAS or a token.
 */
export class SnapshotStoreError extends Error {
	override name = "SnapshotStoreError";
	/**
	 * What is wrong, apart from the request that met it, so the same misconfiguration met by two
	 * requests is told once.
	 */
	readonly trouble: string;

	constructor(message: string, trouble = message) {
		super(message);
		this.trouble = trouble;
	}
}

/** The misconfiguration `error` reports, as `SnapshotStoreError.trouble`, or its text. */
function troubleOf(error: unknown): string {
	return error instanceof SnapshotStoreError
		? error.trouble
		: error instanceof Error
		? error.message
		: String(error);
}

/**
 * Azure refused a collection's delete outright, as without a role that deletes: the collection
 * ended, and the next sweep, an hour later, tries again.
 */
class SnapshotDeleteRefused extends SnapshotStoreError {
	override name = "SnapshotDeleteRefused";
}

/** A probe asked for too soon after the last of its name, or while this server runs its most. */
export class SnapshotProbeBusy extends Error {
	override name = "SnapshotProbeBusy";
	constructor(readonly retryAfterMs: number) {
		super("Chopin is already checking the snapshot store, or checked it moments ago.");
	}
}

/**
 * Mints prefix-scoped credentials to the snapshot store: user delegation SASes, read, create and
 * write only, for one document's prefix, signed with a user delegation key Chopin's own identity
 * asks Azure for once a day. A SAS can't be revoked on its own, so each lasts no longer than the
 * launch credential it is minted for, and never more than `SNAPSHOT_SAS_MS`.
 */
export class SnapshotStore {
	#key: DelegationKey | undefined;
	#nextSweep = 0;
	/** The misconfiguration last logged, until the store works again: each is logged once. */
	#logged: string | undefined;
	#keyEnds = 0;
	#asking: Promise<DelegationKey> | undefined;
	/** The documents this sweep couldn't read under their data keys, until it ends. */
	#unreadable: UnreadableDocuments = { keyUnavailable: [], unopened: [] };
	/** What the last sweep that read documents' manifests couldn't read, and when it ended. */
	#lastUnreadable: (UnreadableDocuments & { measuredAt: number }) | undefined;
	/**
	 * The documents this sweep kept whole because their kept saves name data the store doesn't hold, or
	 * their current head names a manifest it doesn't hold.
	 */
	#unmatched: string[] = [];
	/** When each name was last probed, for `SNAPSHOT_PROBE_EVERY_MS`, and the names being probed. */
	#probed = new Map<string, number>();
	#probing = new Set<string>();

	constructor(
		readonly config: SnapshotStoreConfig,
		private readonly options: {
			fetch?: Fetch;
			now?: () => number;
			/**
			 * With snapshot encryption on: a document's disk data key, which its manifests are sealed
			 * under, opened for the one read or collection that asks for it and never kept.
			 */
			documentKey?: (document: string) => Promise<Uint8Array>;
		} = {},
	) {}

	get host(): string {
		return new URL(this.config.url).hostname;
	}

	/**
	 * A credential for `segments` (a repository's node id, then a document's id), ending by `endsAt`,
	 * that storage's logs name by `correlationId` (see `snapshotCorrelation`): to read, create and
	 * write (`rcw`), or with `r` to read alone.
	 */
	async grant(
		segments: string[],
		endsAt: number,
		correlationId?: string,
		permissions: "r" | "rcw" = "rcw",
	): Promise<SnapshotGrant> {
		if (!segments.length || !segments.every(segment => SEGMENT.test(segment))) {
			throw new SnapshotStoreError("A snapshot prefix is made of plain ids only.");
		}
		if (correlationId !== undefined && !GUID.test(correlationId)) {
			throw new SnapshotStoreError("A snapshot credential's correlation ID is a GUID.");
		}
		let now = this.#now();
		let expiry = Math.min(endsAt, now + SNAPSHOT_SAS_MS);
		if (expiry <= now) throw new SnapshotStoreError("The credential it is for has ended.");
		let key = await this.#delegationKey(expiry);
		let prefix = segments.join("/");
		let sas = prefixSas({
			account: this.config.account,
			container: this.config.container,
			prefix,
			permissions,
			start: new Date(now - SKEW_MS),
			expiry: new Date(expiry),
			key,
			...correlationId ? { correlationId } : {},
		});
		return {
			url: `${this.config.url}/${prefix}`,
			host: this.host,
			credential: { type: "azure-sas", sas, expiresAt: sasTime(new Date(expiry)) },
		};
	}

	async checkpointHead(
		repository: string,
		document: string,
		chain: string,
		expected: Parameters<typeof readCheckpointHead>[1],
	): Promise<StoreCheckpointHead> {
		if (!SEGMENT.test(chain)) return { kind: "skipped" };
		let get = await this.documentReader(repository, document);
		return get ? await readCheckpointHead(chain, expected, get) : { kind: "unreachable" };
	}

	async acceptedManifest(
		repository: string,
		document: string,
		chain: string,
		expected: Parameters<typeof readAcceptedManifest>[1],
	): Promise<AcceptedManifest> {
		if (!SEGMENT.test(chain)) return { kind: "skipped" };
		let get = await this.documentReader(repository, document);
		return get ? await readAcceptedManifest(chain, expected, get) : { kind: "unreachable" };
	}

	async documentReader(
		repository: string,
		document: string,
	): Promise<SnapshotObjectReader | undefined> {
		let grant: SnapshotGrant;
		try {
			grant = await this.grant([repository, document], this.#now() + 60_000, undefined, "r");
		} catch {
			return undefined;
		}
		let fetch = this.options.fetch ?? globalThis.fetch;
		let read: SnapshotObjectReader = (key, cap) =>
			fetch(`${grant.url}/${key}?${grant.credential.sas}`, {
				headers: { range: `bytes=0-${cap}`, "x-ms-version": SAS_VERSION },
				redirect: "error",
				signal: AbortSignal.timeout(3_000),
			});
		let documentKey = this.options.documentKey;
		if (!documentKey) return read;
		// A manifest is sealed under the document's data key: what reads it reads what it holds, or, where
		// it isn't sealed by that key for its own name, nothing. Heads aren't sealed.
		let keys: ObjectKeys | undefined;
		return async (key, cap) => {
			if (!key.startsWith("manifests/")) return await read(key, cap);
			keys ??= objectKeys(await documentKey(document));
			let sealed = await read(key, cap + ENVELOPE_BYTES);
			if (!sealed.ok) return sealed;
			// Read no further than a sealed manifest can be, whatever the store sends: one longer opens to
			// nothing, as one sealed otherwise does.
			let { bytes, whole } = await capped(sealed, cap + ENVELOPE_BYTES);
			let opened = whole ? openObject(key, bytes, keys) : undefined;
			return new Response(opened ? new Uint8Array(opened) : null, { status: 200 });
		};
	}

	/**
	 * A 15-minute credential for the scratch prefix `_probe/<name>/`, where `name` is a pool machine's
	 * ID. Chopin hands it out only after it wrote a blob there with that credential and read the same
	 * bytes back with it, from its own network. Once it wrote one, it tries to delete it with its own
	 * identity, whatever the read found; one it couldn't delete goes with the sweep a day later. A name
	 * is probed at most once every `SNAPSHOT_PROBE_EVERY_MS`, one probe at a time, and the server runs
	 * `PROBES_AT_ONCE` at most: one asked beyond that is `SnapshotProbeBusy` before Azure is asked
	 * anything. Rejects with a `SnapshotStoreError` naming what to change.
	 */
	async probe(name: string, correlationId?: string): Promise<SnapshotGrant> {
		let now = this.#now();
		for (let [probed, at] of this.#probed) {
			if (now - at >= SNAPSHOT_PROBE_EVERY_MS) this.#probed.delete(probed);
		}
		let last = this.#probed.get(name);
		if (this.#probing.has(name) || last !== undefined) {
			throw new SnapshotProbeBusy(
				last === undefined ? SNAPSHOT_PROBE_EVERY_MS : last + SNAPSHOT_PROBE_EVERY_MS - now,
			);
		}
		if (this.#probing.size >= PROBES_AT_ONCE) throw new SnapshotProbeBusy(5_000);
		this.#probed.set(name, now);
		this.#probing.add(name);
		try {
			return await this.#probe(name, correlationId);
		} finally {
			this.#probing.delete(name);
		}
	}

	async #probe(name: string, correlationId?: string): Promise<SnapshotGrant> {
		let grant = await this.grant([PROBE, name], this.#now() + SNAPSHOT_SAS_MS, correlationId);
		let blob = `chopin-check-${randomUUID()}`;
		let signed = `${grant.url}/${blob}?${grant.credential.sas}`;
		let written = randomBytes(16).toString("hex");
		let put = await this.#ask(signed, {
			method: "PUT",
			headers: {
				"x-ms-version": SAS_VERSION,
				"x-ms-blob-type": "BlockBlob",
				"content-type": "text/plain",
			},
			body: written,
		});
		if (put.status !== 201) {
			throw this.#refused("a write with a credential Chopin signed", put, DATA);
		}
		try {
			let read = await this.#ask(signed, { headers: { "x-ms-version": SAS_VERSION } });
			if (read.status !== 200) {
				throw this.#refused("a read with a credential Chopin signed", read, DATA);
			}
			if (read.text !== written) {
				throw new SnapshotStoreError(
					`${this.host} answered a read under ${PROBE}/${name}/ with other bytes than Chopin wrote there.`,
				);
			}
		} finally {
			// Only as written: a blob written there since stays (412).
			let etag = put.headers.get("etag");
			if (etag) {
				await managedIdentityToken(this.#fetch(), this.config.clientId)
					.then(token => this.#delete(token, { name: `${PROBE}/${name}/${blob}`, etag }))
					.catch(() => 0);
			}
		}
		return grant;
	}

	/**
	 * Checks once that Chopin can hand out credentials, as a probe does, in its own folder
	 * `_probe/_chopin/`. Resolves with whether it can and the one line to log: ready, or why not and
	 * what to change, unless a sweep that finished first already logged the same misconfiguration.
	 */
	async check(): Promise<{ ready: boolean; line?: string }> {
		try {
			await this.probe(SERVER_PROBE);
			this.#logged = undefined;
			return {
				ready: true,
				line:
					`chopin: snapshot store ready: Chopin signed a credential for ${this.config.url} and wrote and read a blob with it`,
			};
		} catch (error) {
			let trouble = troubleOf(error);
			let logged = trouble === this.#logged;
			this.#logged = trouble;
			return {
				ready: false,
				...logged ? {} : {
					line: `chopin: snapshot store can't hand out credentials: ${
						error instanceof Error ? error.message : String(error)
					}`,
				},
			};
		}
	}

	/**
	 * Deletes, once an hour at most, the saved files nothing needs, and machines' probes older than a
	 * day. First it finishes every collection a server process began and left unfinished. Then, for
	 * each document's prefix, a collection (`beginDocumentCollection`) that keeps what the document's
	 * current chain recorded and the head file that chain names; and, for each repository, a
	 * collection of its bases (`beginBasesCollection`) that keeps every base still current or needed.
	 * A collection deletes only names the snapshot engine writes, writes its plan (each blob with the
	 * ETag it was listed with) before it deletes anything, and deletes each blob only as it was listed.
	 * A prefix whose listing Chopin can't fully read, or a kept manifest it can't read, keeps
	 * everything. Resolves with how many blobs went.
	 */
	async sweep(collections: SnapshotCollections, lease: () => Lease): Promise<number> {
		let now = this.#now();
		if (now < this.#nextSweep) return 0;
		this.#nextSweep = now + SNAPSHOT_SWEEP_MS;
		let token = await managedIdentityToken(this.#fetch(), this.config.clientId);
		let deleted = 0;
		// A collection left unfinished holds back its scope's writes, so it is finished first: its plan to
		// the last blob, whichever process wrote it. An earlier pass may have left a delete unanswered,
		// which may still land, so even a refusal now keeps it, for the next sweep a minute later.
		for (let unfinished of await collections.unfinishedCollections()) {
			try {
				if (unfinished.plan) deleted += await this.#carryOut(token, unfinished.plan);
				await collections.endCollection(lease(), unfinished.epoch);
			} catch (error) {
				this.#nextSweep = now + UNFINISHED_RETRY_MS;
				throw error;
			}
		}
		let failed: unknown;
		this.#unreadable = { keyUnavailable: [], unopened: [] };
		this.#unmatched = [];
		for (let top of (await this.#list(token, "", "/")).prefixes) {
			if (top === `${PROBE}/`) {
				let { blobs, sound } = await this.#list(token, top);
				if (!sound) continue;
				deleted += await this.#deleteAll(
					token,
					// A probe's folders go only once as old as its files, so a check being written keeps its own.
					blobs.filter(blob => blob.modified < now - PROBE_KEPT_MS),
				);
				continue;
			}
			let repository = top.slice(0, -1);
			// A name starting with `_` is the store's own, never a repository's.
			if (!SEGMENT.test(repository) || repository.startsWith("_")) continue;
			let children = await this.#list(token, top, "/");
			let names = children.prefixes.flatMap(prefix => {
				let [, name, rest] = prefix.split("/");
				return name && rest === "" && SEGMENT.test(name) ? [name] : [];
			});
			// Every document first, then the repository's bases, so the bases are judged on what its
			// documents' chains hold after their own collections.
			for (let name of names.filter(name => !name.startsWith("_"))) {
				try {
					deleted += await this.#collectDocument(
						token,
						collections,
						lease,
						repository,
						name,
						children.hierarchical,
					);
				} catch (error) {
					failed ??= error;
				}
			}
			if (names.includes(BASES)) {
				try {
					deleted += await this.#collectBases(token, collections, lease, repository);
				} catch (error) {
					failed ??= error;
				}
			}
		}
		this.#tellUnreadable(now);
		this.#tellUnmatched();
		if (failed !== undefined) {
			// A collection left unfinished is finished a minute later; a refusal waits for the next hour.
			if (!(failed instanceof SnapshotDeleteRefused)) this.#nextSweep = now + UNFINISHED_RETRY_MS;
			throw failed;
		}
		this.#logged = undefined;
		return deleted;
	}

	/**
	 * With snapshot encryption on, the documents the last sweep kept every file of because it couldn't
	 * read their manifests: whose data key it couldn't have then, and whose manifest their key doesn't
	 * open. By document ID alone. None before the first sweep, or without encryption.
	 */
	unreadable(): (UnreadableDocuments & { measuredAt: number }) | undefined {
		return this.#lastUnreadable;
	}

	/** Keeps what this sweep couldn't read, and says it in one line of the server's log. */
	#tellUnreadable(now: number) {
		if (!this.options.documentKey) return;
		let { keyUnavailable, unopened } = this.#unreadable;
		this.#lastUnreadable = { keyUnavailable, unopened, measuredAt: now };
		if (!keyUnavailable.length && !unopened.length) return;
		let documents = (count: number) => `${count} document${count === 1 ? "" : "s"}`;
		let named = (ids: string[]) => ids.length ? ` (${ids.join(", ")})` : "";
		console.warn(
			`chopin: the snapshot store's cleanup kept every saved file of ${
				documents(keyUnavailable.length + unopened.length)
			} it couldn't read: ${documents(keyUnavailable.length)} whose data key it couldn't open now${
				named(keyUnavailable)
			}, ${documents(unopened.length)} with a manifest their data key doesn't open${
				named(unopened)
			}`,
		);
	}

	/** Says in one line of the server's log which documents this sweep kept whole for data it lacks. */
	#tellUnmatched() {
		if (!this.#unmatched.length) return;
		let count = this.#unmatched.length;
		console.warn(
			`chopin: the snapshot store's cleanup kept every saved file of ${count} document${
				count === 1 ? "" : "s"
			} whose kept saves name files the store doesn't hold (${this.#unmatched.join(", ")})`,
		);
	}

	/**
	 * Collects a document's prefix: deletes what the engine wrote there that its current chain's
	 * recorded generations, and the head file that chain names, don't need. A collection it couldn't
	 * carry out to the end after writing its plan stays unfinished, for the next sweep.
	 */
	async #collectDocument(
		token: string,
		collections: SnapshotCollections,
		lease: () => Lease,
		repository: string,
		document: string,
		hierarchical: boolean,
	): Promise<number> {
		let begun = await collections.beginDocumentCollection(lease(), repository, document);
		if (begun === "busy") return 0;
		let ended = true;
		try {
			let prefix = `${repository}/${document}/`;
			let keep = await this.#kept([repository, document], begun);
			// The memory images it can't resume, once no lease holds the document and the collection
			// fences its writer: none is recorded, resumed or issued meanwhile.
			let unresumable = await this.#unresumable(collections, document, begun);
			let listed = await this.#list(token, prefix);
			if (!keep || !listed.sound) return 0;
			let files = listed.blobs.filter(blob => !blob.directory);
			// A live document keeps what it holds that the engine doesn't write, and every memory image it
			// can still resume or that Chopin never issued; a deleted one keeps nothing no fork waits on.
			let gone = begun.chain === undefined;
			// Every data object a kept save names must be listed under the name it is kept by. One that
			// isn't means those names and the store's came apart, or a kept save is already broken: then
			// nothing here can be told unneeded, and everything is kept.
			if (!gone) {
				let held = new Set(files.map(blob => blob.name.slice(prefix.length)));
				if ([...keep].some(name => name.startsWith("data/") && !held.has(name))) {
					this.#unmatched.push(document);
					return 0;
				}
			}
			let doomed: Listed["blobs"] = files.filter(blob => {
				let name = blob.name.slice(prefix.length);
				// What a kept manifest names stays, whatever its name: nothing keeps an image's names and
				// a manifest's apart.
				if (keep.has(name)) return false;
				if (gone) return true;
				let image = MEMORY_NAME.exec(name)?.[1];
				if (image !== undefined) return unresumable.has(image);
				return ENGINE_NAME.test(name);
			});
			let deleted = 0;
			doomed = doomed.slice(0, COLLECTION_PLAN_CAP);
			if (doomed.length) {
				let plan = doomed.map(({ name, etag }) => ({ name, etag }));
				if (!await collections.planCollection(lease(), begun.epoch, plan)) return 0;
				ended = false;
				deleted = await this.#carryOut(token, plan, () => (ended = true));
				ended = true;
			}
			let left = files.filter(blob => !doomed.includes(blob));
			// A hierarchical account keeps folders: they go once empty, deepest first, and a deleted
			// document's own folder last.
			if (listed.hierarchical && (doomed.length || gone)) {
				let folders = listed.blobs.filter(blob => blob.directory)
					.sort((a, b) => b.name.split("/").length - a.name.split("/").length);
				for (let folder of folders) await this.#deleteFolder(token, folder.name);
			}
			if (gone && !left.length && (listed.hierarchical || hierarchical)) {
				await this.#deleteFolder(token, prefix.slice(0, -1));
			}
			if (!gone) {
				await collections.recordSnapshotUsage(lease(), begun.epoch, {
					document,
					repositoryId: repository,
					bytes: left.reduce((sum, blob) => sum + blob.size, 0),
					objects: left.length,
				});
			}
			return deleted;
		} finally {
			if (ended) await collections.endCollection(lease(), begun.epoch);
		}
	}

	/**
	 * The ids of a live document's memory images no wake can resume: every one Chopin issued but its
	 * current chain's head image, while that image's key is kept and no wake consumed it. Consumed, its
	 * key erased, or issued with no image recorded, all at once: the collection holds the document.
	 */
	async #unresumable(
		collections: SnapshotCollections,
		document: string,
		begun: DocumentCollection,
	) {
		if (begun.chain === undefined) return new Set<string>();
		return new Set(
			(await collections.memoryImages(document))
				.filter(image =>
					image.keyVersion !== begun.memoryKeyVersion || image.erased || image.consumed
					// Issued with no image recorded: gone only because no runner lease lives now, as
					// `beginDocumentCollection` refuses while one does; with one live, its upload could be under way.
					|| image.image === null
				)
				.map(image => image.snapshotId),
		);
	}

	/**
	 * What a document collection keeps, by name under the document's prefix: each kept generation's
	 * manifest and every object it names, and the current chain's head file, the manifest it names and
	 * that manifest's objects. None where a kept generation's manifest is missing or isn't the one
	 * recorded, or where the head's manifest is there but can't be read: then the collection keeps
	 * everything.
	 */
	async #kept(segments: string[], begun: DocumentCollection): Promise<Set<string> | undefined> {
		// What each recorded generation's own manifest names: a part of a generation saved under
		// another manifest needs its own record here before a collection may run beside it.
		let keep = new Set<string>();
		let manifest = this.#manifestReader(segments);
		for (let generation of begun.generations) {
			let key = `manifests/${generation.snapshotId}.json`;
			let text = await manifest.read(key);
			if (text === NO_KEY) {
				this.#unreadable.keyUnavailable.push(segments[1]!);
				return undefined;
			}
			if (text === undefined || text === TOO_LARGE) return undefined;
			if (!text.length && this.options.documentKey) {
				this.#unreadable.unopened.push(segments[1]!);
				return undefined;
			}
			let sha = createHash("sha256").update(text).digest("hex");
			let names = text.length && sha === generation.manifestSha256
				? manifestNames(text.toString("utf8"), {
					chain: generation.chain,
					generation: generation.generation,
					snapshotId: generation.snapshotId,
				})
				: undefined;
			if (!names) return undefined;
			keep.add(key);
			for (let name of names) keep.add(manifest.stored(name));
		}
		if (begun.chain === undefined) return keep;
		let headKey = `heads/${begun.chain}.json`;
		keep.add(headKey);
		// A head, or the manifest it names, that is there but can't be read whole or as one names
		// objects nobody can tell: everything is kept. Only a head that isn't there names nothing more.
		// The engine writes a manifest before the head that names it, so a head naming a manifest that
		// isn't there means the chain and the store disagree: everything is kept, and said.
		let head = await this.#readWhole(segments, headKey, HEAD_BYTES);
		if (head === undefined) return keep;
		let headRef = head === TOO_LARGE ? undefined : headManifest(head);
		if (headRef === undefined) return undefined;
		keep.add(headRef.manifestKey);
		let text = await manifest.read(headRef.manifestKey);
		if (text === NO_KEY) {
			this.#unreadable.keyUnavailable.push(segments[1]!);
			return undefined;
		}
		if (text === undefined) {
			this.#unmatched.push(segments[1]!);
			return undefined;
		}
		if (text === TOO_LARGE || !text.length) {
			if (this.options.documentKey) this.#unreadable.unopened.push(segments[1]!);
			return undefined;
		}
		let sha = createHash("sha256").update(text).digest("hex");
		if (headRef.manifestSha256 !== undefined && sha !== headRef.manifestSha256) {
			return undefined;
		}
		let expected = headRef.version === 1 && headRef.manifestSha256 !== undefined
				&& headRef.generation !== undefined && headRef.snapshotId !== undefined
			? {
				chain: begun.chain,
				generation: headRef.generation,
				snapshotId: headRef.snapshotId,
			}
			: undefined;
		let names = manifestNames(text.toString("utf8"), expected);
		if (!names) {
			if (this.options.documentKey) this.#unreadable.unopened.push(segments[1]!);
			return undefined;
		}
		for (let name of names) keep.add(manifest.stored(name));
		return keep;
	}

	/**
	 * How a collection reads the manifests under `segments` and names the objects they name: as stored,
	 * or, with snapshot encryption on, opened under the document's data key, asked for at the first
	 * manifest read, each data object by the keyed name it is stored under. A read is `NO_KEY` where
	 * that key can't be had now, and empty for a manifest the key didn't seal for its name.
	 */
	#manifestReader(segments: string[]): {
		read: (key: string) => Promise<Buffer | undefined | typeof NO_KEY | typeof TOO_LARGE>;
		stored: (name: string) => string;
	} {
		let documentKey = this.options.documentKey;
		if (!documentKey) {
			return {
				read: async key => {
					let bytes = await this.#readWholeBytes(segments, key, MANIFEST_BYTES);
					return bytes === undefined || bytes === TOO_LARGE ? bytes : Buffer.from(bytes);
				},
				stored: name => name,
			};
		}
		let keys: ObjectKeys | undefined;
		return {
			read: async key => {
				if (!keys) {
					try {
						keys = objectKeys(await documentKey(segments[1]!));
					} catch {
						return NO_KEY;
					}
				}
				let sealed = await this.#readWholeBytes(segments, key, MANIFEST_BYTES + ENVELOPE_BYTES);
				if (sealed === undefined || sealed === TOO_LARGE) return sealed;
				return openObject(key, sealed, keys) ?? Buffer.alloc(0);
			},
			// Names are mapped only after a manifest was read, so its key is there.
			stored: name => storedName(name, keys!),
		};
	}

	/**
	 * Collects a repository's bases: deletes each base folder that is no current base, that no chain
	 * is pinned to and no recorded generation of a current chain names, and no open builder writes.
	 */
	async #collectBases(
		token: string,
		collections: SnapshotCollections,
		lease: () => Lease,
		repository: string,
	): Promise<number> {
		let begun = await collections.beginBasesCollection(lease(), repository);
		if (begun === "busy") return 0;
		let ended = true;
		try {
			let keep = new Set(begun.bases);
			let listed = await this.#list(token, `${repository}/${BASES}/`, "/");
			if (!listed.sound) return 0;
			let doomed: Listed["blobs"] = [];
			let folders: Listed["blobs"] = [];
			for (let prefix of listed.prefixes) {
				let id = prefix.split("/")[2];
				if (!id || !BASE_ID.test(id) || keep.has(id)) continue;
				let base = await this.#list(token, prefix);
				if (!base.sound) return 0;
				doomed.push(...base.blobs.filter(blob => !blob.directory));
				folders.push(...base.blobs.filter(blob => blob.directory), {
					name: prefix.slice(0, -1),
					modified: 0,
					etag: "",
					directory: true,
					size: 0,
				});
			}
			if (!doomed.length && !folders.length) return 0;
			let plan = doomed.slice(0, COLLECTION_PLAN_CAP).map(({ name, etag }) => ({ name, etag }));
			if (plan.length) {
				if (!await collections.planCollection(lease(), begun.epoch, plan)) return 0;
				ended = false;
			}
			let deleted = await this.#carryOut(token, plan, () => (ended = true));
			ended = true;
			// Folders go only once all their blobs went, which a capped plan may leave for a later sweep.
			if (plan.length < doomed.length) return deleted;
			// Deepest first: a hierarchical account refuses a folder that still holds anything.
			folders.sort((a, b) => b.name.split("/").length - a.name.split("/").length);
			if (listed.hierarchical) {
				for (let folder of folders) await this.#deleteFolder(token, folder.name);
			}
			return deleted;
		} finally {
			if (ended) await collections.endCollection(lease(), begun.epoch);
		}
	}

	/**
	 * Deletes every blob of a written plan, each only as it was listed (its ETag), until Azure has
	 * answered for each: deleted, gone already, or written since (412, so it stays). The collection's
	 * marker holds the scope's writes back until then, and must: the engine names objects by their
	 * content and skips one that exists, so a save after the marker ended could name a planned blob
	 * without writing it again, keeping its ETag, and a delete of the plan landing after would take
	 * a blob a recorded generation needs. So a plan never runs after its marker ends.
	 *
	 * Where Azure refused a delete outright (any other 4xx, such as a role without delete), so that it
	 * never ran, `refused` is told once every delete in flight has stopped: a collection on its first
	 * pass, whose every ask this pass made, may end, as no delete of its plan can land after. A plan an
	 * earlier pass ran is finished without `refused`. Rejects with a `SnapshotStoreError` either way.
	 * Where a delete got no answer after `DELETE_TRIES` asks, it may still land, so the plan stays for
	 * the next sweep to finish. Resolves with how many blobs went.
	 */
	async #carryOut(token: string, plan: CollectionItem[], refused?: () => void): Promise<number> {
		let deleted = 0;
		let next = 0;
		let unanswered: unknown;
		let denied: SnapshotDeleteRefused | undefined;
		let worker = async () => {
			while (next < plan.length && unanswered === undefined && denied === undefined) {
				let item = plan[next++]!;
				// Whether an earlier ask of this blob may have run unanswered, and may still land.
				let uncertain = false;
				for (let tries = 1;; tries++) {
					let answer = await this.#deleteAs(token, item).catch((error: unknown) => error);
					if (answer === "deleted" || answer === "gone" || answer === "changed") {
						if (answer === "deleted") deleted++;
						break;
					}
					if (
						typeof answer === "number" && answer >= 400 && answer < 500 && answer !== 408
						&& answer !== 429 && !uncertain
					) {
						denied ??= new SnapshotDeleteRefused(
							`Azure refused to delete a blob on ${this.host} (${answer}). Give Chopin's managed identity the Storage Blob Data Contributor role on the container ${this.config.container}.`,
						);
						return;
					}
					uncertain = true;
					if (tries >= DELETE_TRIES) {
						unanswered ??= answer instanceof Error
							? answer
							: new SnapshotStoreError(`Azure didn't answer a delete on ${this.host} (${answer}).`);
						return;
					}
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(DELETES_AT_ONCE, plan.length) }, worker));
		if (unanswered !== undefined) throw unanswered;
		if (denied) {
			refused?.();
			throw denied;
		}
		return deleted;
	}

	/**
	 * The one line to log for a sweep that failed with `error`, or nothing when the startup check or
	 * the last sweep already logged the same misconfiguration and the store hasn't worked since.
	 */
	sweepFailed(error: unknown): string | undefined {
		let trouble = troubleOf(error);
		if (trouble === this.#logged) return undefined;
		this.#logged = trouble;
		return `chopin: could not sweep the snapshot store: ${
			error instanceof Error ? error.message : String(error)
		}`;
	}

	/**
	 * The blob `key` under `segments`, as Chopin's own identity reads it: its text, or undefined where
	 * there's no such blob or it is longer than `cap` bytes. Rejects with a `SnapshotStoreError` where
	 * the store can't be read.
	 */
	async read(segments: string[], key: string, cap: number): Promise<string | undefined> {
		let text = await this.#readWhole(segments, key, cap);
		return text === TOO_LARGE ? undefined : text;
	}

	/**
	 * The blob `key` under `segments`, as Chopin's own identity reads it, handed to `read` as it
	 * arrives, never whole in memory: what `read` makes of it, or undefined where there's no such blob.
	 * Rejects with a `SnapshotStoreError` where the store can't be read, isn't read within `ms`, or
	 * `signal` stops the read first, as the request it is for ending does.
	 */
	async readStreamed<T>(
		segments: string[],
		key: string,
		read: (body: ReadableStream<Uint8Array>) => Promise<T>,
		ms: number,
		signal?: AbortSignal,
	): Promise<T | undefined> {
		blobName(segments, key);
		// Its time runs from here: what asking for the identity's token takes comes out of it, and a read
		// with none left isn't started.
		let deadline = signal
			? AbortSignal.any([AbortSignal.timeout(ms), signal])
			: AbortSignal.timeout(ms);
		let fix =
			`Check the storage account's name in SNAPSHOT_STORE_URL, and that this VM can reach ${this.host}.`;
		let reach = (error: unknown) =>
			new SnapshotStoreError(
				`Chopin couldn't reach ${this.host} (${unreached(error, ms)}). ${fix}`,
			);
		let token = await managedIdentityToken(this.#fetch(), this.config.clientId);
		if (deadline.aborted) throw reach(deadline.reason);
		let response: Response;
		try {
			response = await this.#fetch()(`${this.config.url}/${segments.join("/")}/${key}`, {
				headers: { authorization: `Bearer ${token}`, "x-ms-version": SAS_VERSION },
				redirect: "manual",
				signal: deadline,
			});
		} catch (error) {
			throw reach(error);
		}
		if (response.status !== 200 || !response.body) {
			let { status, statusText, headers } = response;
			let { bytes, whole } = await capped(response, 64 * 1024).catch(() => ({
				bytes: new Uint8Array(0),
				whole: false,
			}));
			let answer = {
				status,
				statusText,
				headers,
				text: Buffer.from(bytes).toString("utf8"),
				bytes,
				whole,
			};
			if (status >= 300 && status < 400) {
				throw new SnapshotStoreError(
					`${this.host} answered with a redirect (${status}), which Chopin doesn't follow. ${fix}`,
				);
			}
			if (blobMissing(answer)) return undefined;
			throw this.#refused(`to read ${key}`, answer, DATA);
		}
		try {
			return await read(response.body);
		} catch (error) {
			throw reach(error);
		}
	}

	/** As `read`, the blob's bytes. */
	async readBytes(segments: string[], key: string, cap: number): Promise<Uint8Array | undefined> {
		let bytes = await this.#readWholeBytes(segments, key, cap);
		return bytes === TOO_LARGE ? undefined : bytes;
	}

	/** As `read`, but a blob that is there and longer than `cap` bytes is `TOO_LARGE`, never none. */
	async #readWhole(
		segments: string[],
		key: string,
		cap: number,
	): Promise<string | undefined | typeof TOO_LARGE> {
		let answer = await this.#blob("GET", segments, key, cap);
		if (blobMissing(answer)) return undefined;
		if (answer.status !== 200) throw this.#refused(`to read ${key}`, answer, DATA);
		return answer.whole ? answer.text : TOO_LARGE;
	}

	/** As `#readWhole`, the blob's bytes. */
	async #readWholeBytes(
		segments: string[],
		key: string,
		cap: number,
	): Promise<Uint8Array | undefined | typeof TOO_LARGE> {
		let answer = await this.#blob("GET", segments, key, cap);
		if (blobMissing(answer)) return undefined;
		if (answer.status !== 200) throw this.#refused(`to read ${key}`, answer, DATA);
		return answer.whole ? answer.bytes : TOO_LARGE;
	}

	/**
	 * The size in bytes of the blob `key` under `segments`, as Chopin's own identity reads it, or
	 * undefined where there's no such blob. Rejects with a `SnapshotStoreError` where the store can't be
	 * read.
	 */
	async size(segments: string[], key: string): Promise<number | undefined> {
		let answer = await this.#blob("HEAD", segments, key);
		if (blobMissing(answer)) return undefined;
		if (answer.status !== 200) throw this.#refused(`to read ${key}`, answer, DATA);
		let length = answer.headers.get("content-length");
		let size = length !== null && /^\d{1,15}$/.test(length) ? Number(length) : undefined;
		if (size === undefined) {
			throw new SnapshotStoreError(`${this.host} gave no size for ${key}.`);
		}
		return size;
	}

	/** Asks for the blob `key` under `segments`, reading at most `cap` bytes of it. */
	async #blob(method: "GET" | "HEAD", segments: string[], key: string, cap = 0): Promise<Answer> {
		blobName(segments, key);
		let token = await managedIdentityToken(this.#fetch(), this.config.clientId);
		return await this.#ask(
			`${this.config.url}/${segments.join("/")}/${key}`,
			{
				method,
				headers: { authorization: `Bearer ${token}`, "x-ms-version": SAS_VERSION },
			},
			30_000,
			cap,
		);
	}

	/** Every blob under `prefix`, or with `delimiter` the next level's prefixes, page by page. */
	async #list(token: string, prefix: string, delimiter?: string): Promise<Listed> {
		let listed: Listed = { prefixes: [], blobs: [], sound: true, hierarchical: false };
		let marker = "";
		do {
			let query = new URLSearchParams({
				restype: "container",
				comp: "list",
				prefix,
				...delimiter ? { delimiter } : {},
				...marker ? { marker } : {},
			});
			let answer = await this.#ask(`${this.config.url}?${query}`, {
				headers: { authorization: `Bearer ${token}`, "x-ms-version": SAS_VERSION },
			});
			let text = answer.text;
			if (answer.status !== 200) {
				throw this.#refused(`to list the container ${this.config.container}`, answer, DATA);
			}
			// An account with a hierarchical namespace gives each prefix its directory's properties.
			for (
				let [, name, properties] of text.matchAll(
					/<BlobPrefix><Name>([^<]*)<\/Name>(<Properties>[\s\S]*?<\/Properties>)?<\/BlobPrefix>/g,
				)
			) {
				listed.prefixes.push(unescapeXml(name!));
				if (properties?.includes("<ResourceType>directory</ResourceType>")) {
					listed.hierarchical = true;
				}
			}
			for (let [, blob] of text.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
				let name = /<Name>([^<]*)<\/Name>/.exec(blob!)?.[1];
				let modified = Date.parse(/<Last-Modified>([^<]*)<\/Last-Modified>/.exec(blob!)?.[1] ?? "");
				let etag = /<Etag>([^<]*)<\/Etag>/.exec(blob!)?.[1];
				let plain = name === undefined ? undefined : unescapeXml(name);
				if (
					plain === undefined || !etag || !Number.isFinite(modified) || !plain.startsWith(prefix)
					|| plain.split("/").some(part => part === "" || part === "." || part === "..")
				) {
					listed.sound = false;
					continue;
				}
				let directory = blob!.includes("<ResourceType>directory</ResourceType>");
				if (directory) listed.hierarchical = true;
				let length = /<Content-Length>(\d{1,15})<\/Content-Length>/.exec(blob!)?.[1];
				listed.blobs.push({
					name: plain,
					modified,
					etag: unescapeXml(etag),
					directory,
					size: length === undefined ? 0 : Number(length),
				});
			}
			marker = /<NextMarker>([^<]*)<\/NextMarker>/.exec(text)?.[1] ?? "";
		} while (marker);
		return listed;
	}

	/**
	 * Deletes listed blobs, then their folders deepest first, as a hierarchical account refuses a folder
	 * that still holds anything (409), which a folder something was written to since keeps.
	 */
	async #deleteAll(token: string, blobs: Listed["blobs"]): Promise<number> {
		let deleted = 0;
		for (let blob of blobs.filter(blob => !blob.directory)) {
			deleted += await this.#delete(token, blob);
		}
		let folders = blobs.filter(blob => blob.directory)
			.sort((a, b) => b.name.split("/").length - a.name.split("/").length);
		for (let folder of folders) await this.#deleteFolder(token, folder.name);
		return deleted;
	}

	/** Deletes an empty folder of a hierarchical account; one that holds anything stays (409). */
	async #deleteFolder(token: string, name: string): Promise<void> {
		let path = name.split("/").map(encodeURIComponent).join("/");
		await this.#ask(`${this.config.url}/${path}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${token}`, "x-ms-version": SAS_VERSION },
		});
	}

	/** Deletes `blob` only as it was listed: one written since keeps (412). */
	async #delete(token: string, blob: { name: string; etag: string }): Promise<number> {
		let path = blob.name.split("/").map(encodeURIComponent).join("/");
		let answer = await this.#ask(`${this.config.url}/${path}`, {
			method: "DELETE",
			headers: {
				authorization: `Bearer ${token}`,
				"x-ms-version": SAS_VERSION,
				"if-match": blob.etag,
			},
		});
		return answer.status >= 200 && answer.status < 300 ? 1 : 0;
	}

	/**
	 * Asks Azure to delete `blob` only as it was listed: `deleted`, `gone` (404, it already went), or
	 * `changed` (412, written since, so it stays); any other answer is its status, to ask again.
	 */
	async #deleteAs(
		token: string,
		blob: CollectionItem,
	): Promise<"deleted" | "gone" | "changed" | number> {
		let path = blob.name.split("/").map(encodeURIComponent).join("/");
		let answer = await this.#ask(`${this.config.url}/${path}`, {
			method: "DELETE",
			headers: {
				authorization: `Bearer ${token}`,
				"x-ms-version": SAS_VERSION,
				"if-match": blob.etag,
			},
		});
		if (answer.status >= 200 && answer.status < 300) return "deleted";
		if (answer.status === 404) return "gone";
		if (answer.status === 412) return "changed";
		return answer.status;
	}

	#now() {
		return (this.options.now ?? Date.now)();
	}

	#fetch(): Fetch {
		return this.options.fetch ?? globalThis.fetch;
	}

	/** Asks the store's host, which answers or is a `SnapshotStoreError` saying it couldn't be reached. */
	#ask(url: string, init: BunFetchRequestInit, ms = 30_000, cap?: number): Promise<Answer> {
		return ask(
			this.#fetch(),
			url,
			init,
			{ host: this.host, ms },
			`Check the storage account's name in SNAPSHOT_STORE_URL, and that this VM can reach ${this.host}.`,
			cap,
		);
	}

	/**
	 * Azure refusing `what`, with what to change for the refusals a setup gets wrong: a role the
	 * identity lacks, a network rule that leaves Chopin out, or a container that isn't there.
	 */
	#refused(what: string, answer: Answer, role: typeof DELEGATOR | typeof DATA): SnapshotStoreError {
		let code = errorCode(answer.text);
		let { account, container, clientId } = this.config;
		let identity = clientId ? `the managed identity ${clientId}` : "this VM's managed identity";
		// Azure checks a container-scoped role before the container itself, so a missing container
		// reads as a missing role.
		let fix = code === "AuthorizationPermissionMismatch"
			? role === DELEGATOR
				? `Give ${identity} the ${role} role on the storage account ${account}.`
				: `Give ${identity} the ${role} role on the container ${container}, and check that the container exists in the storage account ${account}.`
			: code === "AuthorizationFailure"
			? `Allow Chopin's subnet in the networking of the storage account ${account}: public network access enabled from selected virtual networks, not Disabled, and a virtual network rule for the subnet.`
			: code === "ContainerNotFound"
			? `Create the container ${container} in the storage account ${account}, or correct SNAPSHOT_STORE_URL.`
			: "";
		let why = code ?? (/^[A-Za-z ]{1,64}$/.test(answer.statusText) ? answer.statusText : "");
		let refused = `${answer.status}${why ? ` ${why}` : ""}`;
		return new SnapshotStoreError(
			`Azure refused ${what} on ${this.host} (${refused}).${fix ? ` ${fix}` : ""}`,
			// The same refusal and fix is the same misconfiguration, whichever request met it.
			`Azure refused Chopin on ${this.host} (${refused}).${fix ? ` ${fix}` : ""}`,
		);
	}

	async #delegationKey(until: number): Promise<DelegationKey> {
		if (this.#key && this.#keyEnds - KEY_MARGIN_MS >= until) return this.#key;
		this.#asking ??= this.#askKey().finally(() => {
			this.#asking = undefined;
		});
		return await this.#asking;
	}

	async #askKey(): Promise<DelegationKey> {
		let now = this.#now();
		let ends = now + KEY_MS;
		let token = await managedIdentityToken(this.#fetch(), this.config.clientId);
		let answer = await this.#ask(
			`https://${this.host}/?restype=service&comp=userdelegationkey`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"x-ms-version": SAS_VERSION,
					"content-type": "application/xml",
				},
				body: `<?xml version="1.0" encoding="utf-8"?><KeyInfo><Start>${
					sasTime(new Date(now - SKEW_MS))
				}</Start><Expiry>${sasTime(new Date(ends))}</Expiry></KeyInfo>`,
			},
			15_000,
		);
		let text = answer.text;
		if (answer.status !== 200) {
			throw this.#refused("Chopin a user delegation key", answer, DELEGATOR);
		}
		let field = (name: string) => {
			let found = new RegExp(`<${name}>([^<]*)</${name}>`).exec(text)?.[1];
			if (!found) throw new SnapshotStoreError(`Azure's user delegation key has no ${name}`);
			return found;
		};
		let key: DelegationKey = {
			signedOid: field("SignedOid"),
			signedTid: field("SignedTid"),
			signedStart: field("SignedStart"),
			signedExpiry: field("SignedExpiry"),
			signedService: field("SignedService"),
			signedVersion: field("SignedVersion"),
			value: field("Value"),
		};
		this.#key = key;
		this.#keyEnds = Date.parse(key.signedExpiry);
		return key;
	}
}

function unescapeXml(text: string): string {
	return text.replace(
		/&(lt|gt|quot|apos|amp);/g,
		(_, entity: string) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[entity]!,
	);
}

function errorCode(text: string): string | undefined {
	return /<Code>([A-Za-z]{1,64})<\/Code>/.exec(text)?.[1];
}

/**
 * Asks `host` and reads its whole answer, never following a redirect. One that doesn't come, such as
 * a name that doesn't resolve, a refused connection or no answer within `ms`, or a redirect, is a
 * `SnapshotStoreError` naming the host, why, and `fix`. It never repeats the URL or the error's own
 * message, as a SAS's URL holds its signature.
 */
async function ask(
	fetch: Fetch,
	url: string,
	init: BunFetchRequestInit,
	to: { host: string; ms: number },
	fix: string,
	cap?: number,
): Promise<Answer> {
	let answer: Answer;
	try {
		let response = await fetch(url, {
			...init,
			redirect: "manual",
			signal: AbortSignal.timeout(to.ms),
		});
		let { status, statusText, headers } = response;
		let { bytes, whole } = cap === undefined
			? { bytes: new Uint8Array(await response.arrayBuffer()), whole: true }
			: await capped(response, cap);
		answer = {
			status,
			statusText,
			headers,
			text: Buffer.from(bytes).toString("utf8"),
			bytes,
			whole,
		};
	} catch (error) {
		throw new SnapshotStoreError(
			`Chopin couldn't reach ${to.host} (${unreached(error, to.ms)}). ${fix}`,
		);
	}
	// What answers is the host asked, or nothing: a redirect would send the request, and its body,
	// elsewhere.
	if (answer.status >= 300 && answer.status < 400) {
		throw new SnapshotStoreError(
			`${to.host} answered with a redirect (${answer.status}), which Chopin doesn't follow. ${fix}`,
		);
	}
	return answer;
}

/** Refuses a blob named other than by plain ids. */
function blobName(segments: string[], key: string) {
	if (
		!segments.length || !segments.every(segment => SEGMENT.test(segment))
		|| !key.split("/").every(part => /^[A-Za-z0-9._-]{1,128}$/.test(part) && !/^\.+$/.test(part))
	) {
		throw new SnapshotStoreError("A snapshot blob is named by plain ids only.");
	}
}

/** Whether Azure says the blob asked for isn't there, as against its container. */
function blobMissing(answer: Answer): boolean {
	let code = answer.headers.get("x-ms-error-code") ?? errorCode(answer.text);
	return answer.status === 404 && (code === undefined || code === "BlobNotFound");
}

/** At most the first `cap` bytes of `response`'s body: read no further, and said to be whole or not. */
async function capped(
	response: Response,
	cap: number,
): Promise<{ bytes: Uint8Array; whole: boolean }> {
	if (!response.body) return { bytes: new Uint8Array(0), whole: true };
	let reader = response.body.getReader();
	let chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			let { value, done } = await reader.read();
			if (done || !value) break;
			size += value.byteLength;
			if (size > cap) return { bytes: new Uint8Array(0), whole: false };
			chunks.push(value);
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	return { bytes: Buffer.concat(chunks), whole: true };
}

/** Why a request got no answer, from its error's code or name alone. */
function unreached(error: unknown, ms: number): string {
	if (error instanceof Error && error.name === "TimeoutError") {
		return `no answer within ${ms / 1000} s`;
	}
	let code = (error as { code?: unknown } | null | undefined)?.code;
	if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `its name doesn't resolve: ${code}`;
	if (typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(code)) return code;
	let name = error instanceof Error ? error.name : "";
	return /^[A-Za-z]{1,32}$/.test(name) ? name : "no answer";
}

/** A token for Azure Storage from the VM's managed identity (IMDS), as `clientId` picks it. */
async function managedIdentityToken(fetch: Fetch, clientId?: string): Promise<string> {
	let query = new URLSearchParams({
		"api-version": "2018-02-01",
		resource: "https://storage.azure.com/",
		...clientId ? { client_id: clientId } : {},
	});
	let answer = await ask(
		fetch,
		`http://${IMDS}/metadata/identity/oauth2/token?${query}`,
		// Straight to the VM's own metadata service, never through a proxy the environment names.
		{ headers: { metadata: "true" }, proxy: false },
		{ host: `Azure's instance metadata service at ${IMDS}`, ms: 10_000 },
		"Chopin signs in to Azure Storage as the managed identity of the Azure VM it runs on.",
	);
	if (answer.status !== 200) {
		// IMDS answers 400 when the VM has no such identity, or has several and none was named.
		let fix = answer.status !== 400
			? "Try again in a moment."
			: clientId
			? `Set SNAPSHOT_STORE_CLIENT_ID to the client ID of a user-assigned managed identity attached to this VM: ${clientId} isn't one.`
			: "Attach a managed identity to this VM. If it has more than one, set SNAPSHOT_STORE_CLIENT_ID to the client ID of the one to use.";
		throw new SnapshotStoreError(
			`This VM's managed identity gave no token for Azure Storage (${answer.status}). ${fix}`,
		);
	}
	let token: unknown;
	try {
		token = (JSON.parse(answer.text) as { access_token?: unknown } | null)?.access_token;
	} catch {
		token = undefined;
	}
	if (typeof token !== "string") {
		throw new SnapshotStoreError(
			"This VM's managed identity answered without a token for Azure Storage. Try again in a moment.",
		);
	}
	return token;
}

type ExpectedManifestIdentity = {
	chain: string;
	generation: number;
	snapshotId: string;
};

/**
 * Every object a manifest names, by name under its document's prefix (`blobs`, each diff chunk's
 * `dataKey`, and for stacked v4 manifests each layer chunk's `dataKey`), or none for a manifest
 * that isn't a supported shape naming them as strings. Stacked v4 manifests must pass the full
 * restore validator and match a verified head/generation identity tuple before their mark set is
 * trusted for deletion.
 */
function manifestNames(
	text: string,
	expected?: ExpectedManifestIdentity,
): string[] | undefined {
	let manifest: unknown;
	try {
		manifest = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
		return undefined;
	}
	let { version, blobs, diff } = manifest as {
		version?: unknown;
		blobs?: unknown;
		diff?: { chunks?: unknown } | null;
	};
	if (version !== undefined && version !== 3 && version !== 4) return undefined;
	if (version === 4) {
		if (!expected) return undefined;
		let v4 = parseV4Manifest(manifest);
		if (
			!v4 || v4.chain !== expected.chain || v4.generation !== expected.generation
			|| v4.snapshotId !== expected.snapshotId
		) return undefined;
		let names = [
			...v4.blobs,
			...v4.diff.chunks.map(chunk => chunk.dataKey),
			...v4.layers.flatMap(layer => layer.chunks.map(chunk => chunk.dataKey)),
		];
		return names.every(name =>
				name.split("/").every(part => /^[A-Za-z0-9._-]{1,128}$/.test(part) && !/^\.+$/.test(part))
			)
			? names
			: undefined;
	}
	if ("layers" in manifest) return undefined;
	// The engine's manifest always lists `blobs` and `diff.chunks`, empty or not: one without them isn't
	// a manifest of no names, but one this can't read.
	if (typeof diff !== "object" || diff === null) return undefined;
	let chunks = diff.chunks;
	if (
		!Array.isArray(blobs) || !blobs.every(name => typeof name === "string")
		|| !Array.isArray(chunks)
	) return undefined;
	let names: string[] = [...blobs];
	for (let chunk of chunks as unknown[]) {
		let dataKey = (chunk as { dataKey?: unknown } | null)?.dataKey;
		if (typeof dataKey !== "string") return undefined;
		names.push(dataKey);
	}
	// A name that isn't a plain path under the document's own prefix, as another document's would
	// be, can't be judged here: the collection keeps everything.
	return names.every(name =>
			name.split("/").every(part => /^[A-Za-z0-9._-]{1,128}$/.test(part) && !/^\.+$/.test(part))
		)
		? names
		: undefined;
}

type HeadManifestRef = {
	manifestKey: string;
	manifestSha256?: string;
	version?: 1;
	generation?: number;
	snapshotId?: string;
};

/**
 * The manifest a chain's head file names (`manifests/ID.json`) and its verified head metadata where
 * present, or none for a head that isn't valid. Versioned heads must be version 1 and carry a valid
 * `generation`, canonical `snapshotId` matching `manifestKey`, and 64-hex `manifestSha256`.
 */
function headManifest(text: string): HeadManifestRef | undefined {
	try {
		let parsed: unknown = JSON.parse(text);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		let { version, generation, snapshotId, manifestKey, manifestSha256 } = parsed as {
			version?: unknown;
			generation?: unknown;
			snapshotId?: unknown;
			manifestKey?: unknown;
			manifestSha256?: unknown;
		};
		if (
			typeof manifestKey !== "string"
			|| !/^manifests\/[A-Za-z0-9._-]{1,128}\.json$/.test(manifestKey)
		) return undefined;
		if (version !== undefined) {
			if (
				version !== 1 || typeof generation !== "number" || !Number.isSafeInteger(generation)
				|| generation < 1 || typeof snapshotId !== "string"
				|| !/^snap-[0-9a-f]{32}$/.test(snapshotId) || manifestKey !== `manifests/${snapshotId}.json`
				|| typeof manifestSha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifestSha256)
			) return undefined;
			return { version: 1, generation, snapshotId, manifestKey, manifestSha256 };
		}
		if (manifestSha256 !== undefined) {
			if (typeof manifestSha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifestSha256)) {
				return undefined;
			}
			return { manifestKey, manifestSha256 };
		}
		return { manifestKey };
	} catch {
		return undefined;
	}
}

/**
 * The GUID storage's logs name a runner's requests for a document's saved files by: the same
 * for every credential that runner is handed for that document, and nothing else's.
 */
export function snapshotCorrelation(machineId: string, documentId: string): string {
	let hex = createHash("sha256").update(`${machineId}\0${documentId}`).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${
		hex.slice(20, 32)
	}`;
}
