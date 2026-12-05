import { createHash } from "node:crypto";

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

export function snapshotStoreConfig(
	env: Record<string, string | undefined>,
): SnapshotStoreConfig | undefined {
	let raw = env.SNAPSHOT_STORE_URL?.trim();
	let clientId = env.SNAPSHOT_STORE_CLIENT_ID?.trim();
	if (!raw) {
		if (clientId) throw new Error("SNAPSHOT_STORE_CLIENT_ID needs SNAPSHOT_STORE_URL");
		return undefined;
	}
	let shape = "SNAPSHOT_STORE_URL must be https://<account>.blob.core.windows.net/<container>";
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(shape);
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new Error(
			`${shape}, with no credential, query or fragment: Chopin signs in with its managed identity`,
		);
	}
	// Chopin sends its identity's token there, so only Azure's own Blob endpoint, on its usual port.
	let account = url.hostname.endsWith(BLOB_SUFFIX)
		? url.hostname.slice(0, -BLOB_SUFFIX.length)
		: "";
	let container = url.pathname.replace(/^\/|\/$/g, "");
	if (
		url.protocol !== "https:" || url.port !== "" || !ACCOUNT.test(account)
		|| !CONTAINER.test(container)
	) {
		throw new Error(shape);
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

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class SnapshotStoreError extends Error {
	override name = "SnapshotStoreError";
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
	/**
	 * When each sweep in this process first found a document gone, by its prefix: its files go only
	 * once no SAS handed out for it before then can still write there. A restart starts the wait again.
	 */
	#goneSince = new Map<string, number>();
	#keyEnds = 0;
	#asking: Promise<DelegationKey> | undefined;

	constructor(
		readonly config: SnapshotStoreConfig,
		private readonly options: { fetch?: Fetch; now?: () => number } = {},
	) {}

	get host(): string {
		return new URL(this.config.url).hostname;
	}

	/**
	 * A credential for `segments` (a repository's node id, then a document's id), ending by `endsAt`,
	 * that storage's logs name by `correlationId` (see `snapshotCorrelation`).
	 */
	async grant(segments: string[], endsAt: number, correlationId?: string): Promise<SnapshotGrant> {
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
			permissions: "rcw",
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
		let token = await managedIdentityToken(
			this.options.fetch ?? globalThis.fetch,
			this.config.clientId,
		);
		let deleted = 0;
		let seen = new Set<string>();
		for (let top of (await this.#list(token, "", "/")).prefixes) {
			if (top === "_probe/") {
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
		return deleted;
	}

	/** Every blob under `prefix`, or with `delimiter` the next level's prefixes, page by page. */
	async #list(token: string, prefix: string, delimiter?: string): Promise<Listed> {
		let fetch = this.options.fetch ?? globalThis.fetch;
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
			let response = await fetch(`${this.config.url}?${query}`, {
				headers: { authorization: `Bearer ${token}`, "x-ms-version": SAS_VERSION },
				signal: AbortSignal.timeout(30_000),
			});
			let text = await response.text();
			if (!response.ok) {
				throw new SnapshotStoreError(
					`Azure refused to list ${this.host} (${response.status} ${errorCode(text) ?? ""})`,
				);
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
		let fetch = this.options.fetch ?? globalThis.fetch;
		let path = name.split("/").map(encodeURIComponent).join("/");
		let response = await fetch(`${this.config.url}/${path}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${token}`, "x-ms-version": SAS_VERSION },
			signal: AbortSignal.timeout(30_000),
		});
		await response.body?.cancel();
	}

	/** Deletes `blob` only as it was listed: one written since keeps (412). */
	async #delete(token: string, blob: { name: string; etag: string }): Promise<number> {
		let fetch = this.options.fetch ?? globalThis.fetch;
		let path = blob.name.split("/").map(encodeURIComponent).join("/");
		let response = await fetch(`${this.config.url}/${path}`, {
			method: "DELETE",
			headers: {
				authorization: `Bearer ${token}`,
				"x-ms-version": SAS_VERSION,
				"if-match": blob.etag,
			},
			signal: AbortSignal.timeout(30_000),
		});
		await response.body?.cancel();
		return response.ok ? 1 : 0;
	}

	#now() {
		return (this.options.now ?? Date.now)();
	}

	async #delegationKey(until: number): Promise<DelegationKey> {
		if (this.#key && this.#keyEnds - KEY_MARGIN_MS >= until) return this.#key;
		this.#asking ??= this.#askKey().finally(() => {
			this.#asking = undefined;
		});
		return await this.#asking;
	}

	async #askKey(): Promise<DelegationKey> {
		let fetch = this.options.fetch ?? globalThis.fetch;
		let now = this.#now();
		let ends = now + KEY_MS;
		let token = await managedIdentityToken(fetch, this.config.clientId);
		let response = await fetch(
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
				signal: AbortSignal.timeout(15_000),
			},
		);
		let text = await response.text();
		if (!response.ok) {
			throw new SnapshotStoreError(
				`Azure refused Chopin a user delegation key for ${this.host} (${response.status} ${
					errorCode(text) ?? response.statusText
				})`,
			);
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
	return /<Code>([^<]*)<\/Code>/.exec(text)?.[1];
}

/** A token for Azure Storage from the VM's managed identity (IMDS), as `clientId` picks it. */
async function managedIdentityToken(fetch: Fetch, clientId?: string): Promise<string> {
	let query = new URLSearchParams({
		"api-version": "2018-02-01",
		resource: "https://storage.azure.com/",
		...clientId ? { client_id: clientId } : {},
	});
	let response = await fetch(`http://169.254.169.254/metadata/identity/oauth2/token?${query}`, {
		headers: { metadata: "true" },
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) {
		throw new SnapshotStoreError(
			`This server's managed identity gave no token for Azure Storage (${response.status})`,
		);
	}
	let body = await response.json() as { access_token?: unknown };
	if (typeof body.access_token !== "string") {
		throw new SnapshotStoreError("This server's managed identity answered without a token");
	}
	return body.access_token;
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
