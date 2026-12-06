import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
	type AcceptedManifest,
	readAcceptedManifest,
	readCheckpointHead,
	type SnapshotObjectReader,
	type StoreCheckpointHead,
} from "./checkpoint-head";
import { type DelegationKey, prefixSas, SAS_VERSION, sasTime } from "./sas";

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
/** How often the store is swept for what deleted documents and old probes left. */
export const SNAPSHOT_SWEEP_MS = 60 * 60_000;
/**
 * How recently a prefix may have been written and still be swept: longer than any SAS lives, so no
 * credential handed out for it can still write there.
 */
const QUIET_MS = SNAPSHOT_SAS_MS + SKEW_MS;
/** How old a machine's probe is before it goes. */
const PROBE_KEPT_MS = 24 * 60 * 60_000;

/**
 * A listing: the next level's prefixes, or the blobs with what each was when listed. `sound` is false
 * when a blob came back without a name, a time or an ETag Chopin can read, or named outside the
 * prefix asked for: a sweep then deletes nothing there.
 */
type Listed = {
	prefixes: string[];
	/** Each blob, and on an account with a hierarchical namespace each directory under the prefix. */
	blobs: Array<{ name: string; modified: number; etag: string; directory: boolean }>;
	/** A listed entry said the account has a hierarchical namespace: its folders are real. */
	hierarchical: boolean;
	sound: boolean;
};

type Fetch = (input: string, init?: BunFetchRequestInit) => Promise<Response>;

/** An answer, its body read whole, or only its first `cap` bytes and more (`whole: false`) when asked. */
type Answer = {
	status: number;
	statusText: string;
	headers: Headers;
	text: string;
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
	/**
	 * When each sweep in this process first found a document gone, by its prefix: its files go only
	 * once no SAS handed out for it before then can still write there. A restart starts the wait again.
	 */
	#goneSince = new Map<string, number>();
	#keyEnds = 0;
	#asking: Promise<DelegationKey> | undefined;
	/** When each name was last probed, for `SNAPSHOT_PROBE_EVERY_MS`, and the names being probed. */
	#probed = new Map<string, number>();
	#probing = new Set<string>();

	constructor(
		readonly config: SnapshotStoreConfig,
		private readonly options: { fetch?: Fetch; now?: () => number } = {},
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
		return (key, cap) =>
			fetch(`${grant.url}/${key}?${grant.credential.sas}`, {
				headers: { range: `bytes=0-${cap}`, "x-ms-version": SAS_VERSION },
				redirect: "error",
				signal: AbortSignal.timeout(3_000),
			});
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
	 * Deletes, once an hour at most, the saved files of documents that are gone (`gone`, by
	 * repository and document id), and machines' probes older than a day. A document's files go only
	 * once 20 minutes have passed since a sweep first found it gone, longer than any SAS handed out
	 * before then lasts, and none was written in the last 20 minutes. Each blob goes only as it was
	 * listed (its ETag), and a prefix whose listing Chopin can't fully read keeps everything. An
	 * archived document isn't gone, as archiving can be undone. Resolves with how many blobs went.
	 */
	async sweep(gone: (repository: string, document: string) => Promise<boolean>): Promise<number> {
		let now = this.#now();
		if (now < this.#nextSweep) return 0;
		this.#nextSweep = now + SNAPSHOT_SWEEP_MS;
		let token = await managedIdentityToken(this.#fetch(), this.config.clientId);
		let deleted = 0;
		let seen = new Set<string>();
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
			// A hierarchical account says so in this listing too, for a document folder that's already empty.
			let documents = await this.#list(token, top, "/");
			for (let prefix of documents.prefixes) {
				let [repository, document, rest] = prefix.split("/");
				// A name starting with `_` is the store's own, such as a repository's bases, never a document's.
				if (
					!repository || !document || rest !== "" || !SEGMENT.test(repository)
					|| !SEGMENT.test(document) || document.startsWith("_") || repository.startsWith("_")
					|| !await gone(repository, document)
				) continue;
				seen.add(prefix);
				let since = this.#goneSince.get(prefix);
				if (since === undefined) this.#goneSince.set(prefix, since = now);
				if (now - since < QUIET_MS) continue;
				let { blobs, sound, hierarchical } = await this.#list(token, prefix);
				if (!sound || blobs.some(blob => blob.modified >= now - QUIET_MS)) continue;
				deleted += await this.#deleteAll(token, blobs);
				// A hierarchical account keeps the document's folder itself; it goes once empty.
				if (hierarchical || documents.hierarchical) {
					await this.#deleteFolder(token, prefix.slice(0, -1));
				}
			}
		}
		// A prefix no longer listed has gone, so its wait is forgotten.
		for (let prefix of this.#goneSince.keys()) {
			if (!seen.has(prefix)) this.#goneSince.delete(prefix);
		}
		this.#logged = undefined;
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
		let answer = await this.#blob("GET", segments, key, cap);
		if (blobMissing(answer)) return undefined;
		if (answer.status !== 200) throw this.#refused(`to read ${key}`, answer, DATA);
		return answer.whole ? answer.text : undefined;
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
		if (
			!segments.length || !segments.every(segment => SEGMENT.test(segment))
			|| !key.split("/").every(part => /^[A-Za-z0-9._-]{1,128}$/.test(part) && !/^\.+$/.test(part))
		) {
			throw new SnapshotStoreError("A snapshot blob is named by plain ids only.");
		}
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
				listed.blobs.push({ name: plain, modified, etag: unescapeXml(etag), directory });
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
		let { text, whole } = cap === undefined
			? { text: await response.text(), whole: true }
			: await capped(response, cap);
		answer = { status, statusText, headers, text, whole };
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

/** Whether Azure says the blob asked for isn't there, as against its container. */
function blobMissing(answer: Answer): boolean {
	let code = answer.headers.get("x-ms-error-code") ?? errorCode(answer.text);
	return answer.status === 404 && (code === undefined || code === "BlobNotFound");
}

/** At most the first `cap` bytes of `response`'s body: read no further, and said to be whole or not. */
async function capped(response: Response, cap: number): Promise<{ text: string; whole: boolean }> {
	if (!response.body) return { text: "", whole: true };
	let reader = response.body.getReader();
	let chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			let { value, done } = await reader.read();
			if (done || !value) break;
			size += value.byteLength;
			if (size > cap) return { text: "", whole: false };
			chunks.push(value);
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	return { text: Buffer.concat(chunks).toString("utf8"), whole: true };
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
