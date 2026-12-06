/**
 * Each document's snapshot data keys: a random 32-byte key per purpose (`disk` for its disk
 * generations, `memory` for its memory images), which the snapshot engine encrypts that document's
 * saved files under. Chopin keeps each only wrapped, under one wrapping key of its own that is never
 * SESSION_ENCRYPTION_KEY: a Key Vault key (SNAPSHOT_KEY_VAULT_KEY) or, for self-hosting, a 32-byte
 * secret in a file (SNAPSHOT_KEY_FILE). A wrapped key is bound to its document, purpose and version,
 * so it opens only for the row it was made for. Rotating the wrapping key rewraps every data key
 * under the new one; no data key changes, so no saved file is lost.
 */

import {
	createCipheriv,
	createDecipheriv,
	createHash,
	hkdfSync,
	randomBytes,
	randomUUID,
} from "node:crypto";
import { readFileSync } from "node:fs";

import { KeyVaultKey, keyVaultKeyId, managedIdentityToken } from "../azure/key-vault";
import type { KeyVaultKeyId } from "../azure/key-vault";

import type { Lease, SnapshotKeyPurpose, StoredSnapshotKey } from "../storage/model";
import type { MachineStore } from "../storage/port";

const DATA_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** What a local wrapping key is derived for, from the secret in SNAPSHOT_KEY_FILE. */
const LOCAL_WRAP = "chopin snapshot data key wrapping v1";
/** What a local wrapping key's ID is derived for: it names the secret without revealing it. */
const LOCAL_ID = "chopin snapshot data key wrapping id v1";

/** What a data key is bound to: its document, purpose and version. */
export function snapshotKeyContext(document: string, purpose: SnapshotKeyPurpose, version: number) {
	return `chopin:snapshot-data-key:v1\0${document}\0${purpose}\0${version}`;
}

/** Wraps and unwraps documents' snapshot data keys under the deployment's wrapping key. */
export interface SnapshotKeyWrapper {
	/** `key` wrapped for `context`, and the ID of the wrapping key that did it. */
	wrap(key: Uint8Array, context: string): Promise<{ wrapperId: string; wrapped: Uint8Array }>;
	/** The data key `wrapped` holds, which `wrap` made for `context` under `wrapperId`. */
	unwrap(wrapped: Uint8Array, wrapperId: string, context: string): Promise<Uint8Array>;
	/**
	 * Whether a key wrapped under `wrapperId` is wrapped under today's wrapping key, and needs no
	 * rewrap; undefined until this process knows which that is.
	 */
	current(wrapperId: string): boolean | undefined;
}

/** A wrapped data key that doesn't open: another row's, another wrapping key's, or changed. */
export class SnapshotKeyRefused extends Error {
	override name = "SnapshotKeyRefused";
}

function sha256(value: string) {
	return createHash("sha256").update(value).digest();
}

/**
 * A Key Vault key wraps each data key with RSA-OAEP-256, with the SHA-256 of its context after it,
 * so Key Vault's answer is checked to be this row's key before it is used.
 */
export function keyVaultWrapper(
	key: Pick<KeyVaultKey, "wrap" | "unwrap" | "id">,
): SnapshotKeyWrapper {
	let latest: string | undefined;
	return {
		async wrap(dataKey, context) {
			let { keyId, value } = await key.wrap(
				"RSA-OAEP-256",
				Buffer.concat([dataKey, sha256(context)]),
			);
			latest = keyId;
			return { wrapperId: keyId, wrapped: value };
		},
		async unwrap(wrapped, wrapperId, context) {
			let { value } = await key.unwrap("RSA-OAEP-256", wrapped, wrapperId);
			let bound = value.subarray(DATA_KEY_BYTES);
			if (
				value.length !== DATA_KEY_BYTES * 2 || !Buffer.from(bound).equals(sha256(context))
			) throw new SnapshotKeyRefused("A wrapped snapshot key isn't this document's.");
			return value.slice(0, DATA_KEY_BYTES);
		},
		current: wrapperId => latest === undefined ? undefined : wrapperId === latest,
	};
}

/** A local secret's wrapping key and its ID. */
function localKey(secret: Uint8Array) {
	return {
		key: Buffer.from(hkdfSync("sha256", secret, new Uint8Array(0), LOCAL_WRAP, 32)),
		id: `local:${
			Buffer.from(hkdfSync("sha256", secret, new Uint8Array(0), LOCAL_ID, 8)).toString("hex")
		}`,
	};
}

/**
 * A 32-byte local secret wraps each data key with AES-256-GCM, bound to its context; `previous`
 * secrets still unwrap what they wrapped, for a rotation's rewrap.
 */
export function localWrapper(secret: Uint8Array, previous: Uint8Array[] = []): SnapshotKeyWrapper {
	let today = localKey(secret);
	let all = new Map([today, ...previous.map(localKey)].map(found => [found.id, found.key]));
	return {
		async wrap(dataKey, context) {
			let nonce = randomBytes(NONCE_BYTES);
			let cipher = createCipheriv("aes-256-gcm", today.key, nonce);
			cipher.setAAD(Buffer.from(context));
			let sealed = Buffer.concat([cipher.update(dataKey), cipher.final()]);
			return {
				wrapperId: today.id,
				wrapped: Buffer.concat([nonce, cipher.getAuthTag(), sealed]),
			};
		},
		async unwrap(wrapped, wrapperId, context) {
			let key = all.get(wrapperId);
			if (!key || wrapped.length !== NONCE_BYTES + TAG_BYTES + DATA_KEY_BYTES) {
				throw new SnapshotKeyRefused(
					"A wrapped snapshot key names a wrapping key this server doesn't hold. Set SNAPSHOT_PREVIOUS_KEY_FILE to the secret it was wrapped under.",
				);
			}
			let decipher = createDecipheriv("aes-256-gcm", key, wrapped.subarray(0, NONCE_BYTES));
			decipher.setAAD(Buffer.from(context));
			decipher.setAuthTag(wrapped.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
			try {
				return new Uint8Array(
					Buffer.concat([
						decipher.update(wrapped.subarray(NONCE_BYTES + TAG_BYTES)),
						decipher.final(),
					]),
				);
			} catch {
				throw new SnapshotKeyRefused("A wrapped snapshot key isn't this document's.");
			}
		},
		current: wrapperId => wrapperId === today.id,
	};
}

/** A 32-byte secret from `path`: raw bytes, 64 hex digits, or base64. Never part of an error. */
export function readSnapshotSecret(path: string, setting: string): Uint8Array {
	let raw: Buffer;
	try {
		raw = readFileSync(path);
	} catch (error) {
		throw new Error(
			`${setting} names a file Chopin can't read (${
				(error as NodeJS.ErrnoException).code ?? "error"
			})`,
		);
	}
	if (raw.length === DATA_KEY_BYTES) return new Uint8Array(raw);
	let text = raw.toString("utf8").trim();
	if (/^[0-9a-fA-F]{64}$/.test(text)) return new Uint8Array(Buffer.from(text, "hex"));
	if (/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) {
		let decoded = Buffer.from(text, "base64");
		if (decoded.length === DATA_KEY_BYTES) return new Uint8Array(decoded);
	}
	throw new Error(
		`${setting} must hold a 32-byte secret: 32 raw bytes, 64 hex digits, or base64. Make one with: openssl rand -hex 32`,
	);
}

/**
 * The key that wraps documents' snapshot data keys, whose setting turns snapshot encryption on:
 * SNAPSHOT_KEY_VAULT_KEY's Key Vault key, or the secret in SNAPSHOT_KEY_FILE (and
 * SNAPSHOT_PREVIOUS_KEY_FILE's, while a rotation rewraps), exactly one of the two. None, and
 * encryption off, where neither is set. One set but blank is refused, never read as unset: the key is
 * the only thing that turns encryption on, so a deployment that rendered it empty would otherwise
 * start without encryption.
 */
export function snapshotKeyWrapper(
	env: Record<string, string | undefined>,
): SnapshotKeyWrapper | undefined {
	for (let name of ["SNAPSHOT_KEY_VAULT_KEY", "SNAPSHOT_KEY_FILE"]) {
		if (env[name] !== undefined && !env[name]!.trim()) {
			throw new Error(
				`${name} is set but empty. Unset it to leave snapshot encryption off, or set it to the wrapping key`,
			);
		}
	}
	let vault = env.SNAPSHOT_KEY_VAULT_KEY?.trim();
	let file = env.SNAPSHOT_KEY_FILE?.trim();
	let previous = env.SNAPSHOT_PREVIOUS_KEY_FILE?.trim();
	if (!vault && !file) {
		if (previous) {
			throw new Error(
				"SNAPSHOT_PREVIOUS_KEY_FILE rotates SNAPSHOT_KEY_FILE away from that secret: set SNAPSHOT_KEY_FILE to the new secret too, or unset SNAPSHOT_PREVIOUS_KEY_FILE",
			);
		}
		return undefined;
	}
	if (vault && file) {
		throw new Error(
			"Set only one of SNAPSHOT_KEY_VAULT_KEY and SNAPSHOT_KEY_FILE: snapshot data keys are wrapped under one key",
		);
	}
	if (vault) {
		if (previous) {
			throw new Error(
				"SNAPSHOT_PREVIOUS_KEY_FILE is for rotating SNAPSHOT_KEY_FILE: a Key Vault key rotates by its versions",
			);
		}
		let clientId = env.AZURE_CLIENT_ID?.trim();
		return keyVaultWrapper(
			new KeyVaultKey(
				snapshotKeyVaultKey(vault),
				managedIdentityToken({ ...(clientId ? { clientId } : {}), env }),
			),
		);
	}
	let secret = readSnapshotSecret(file!, "SNAPSHOT_KEY_FILE");
	let replaced = previous ? readSnapshotSecret(previous, "SNAPSHOT_PREVIOUS_KEY_FILE") : undefined;
	// Both naming one secret is a rotation that overwrote the secret it rotates away from: no key
	// wrapped under that one would open again.
	if (replaced && Buffer.from(replaced).equals(Buffer.from(secret))) {
		throw new Error(
			`SNAPSHOT_PREVIOUS_KEY_FILE holds the same secret as SNAPSHOT_KEY_FILE, so nothing rotates. Set it to the file of the secret you rotate away from: move that secret aside before you make a new one (mv ${file} ${file}.previous), then set SNAPSHOT_PREVIOUS_KEY_FILE=${file}.previous`,
		);
	}
	return localWrapper(secret, replaced ? [replaced] : []);
}

/**
 * SNAPSHOT_KEY_VAULT_KEY's key, without a version: Chopin wraps under the key's newest version, so a
 * new version rotates it. A version would pin every wrap to itself, and rotate nothing.
 */
function snapshotKeyVaultKey(value: string): KeyVaultKeyId {
	let example = "https://VAULT.vault.azure.net/keys/NAME";
	let id: KeyVaultKeyId;
	try {
		id = keyVaultKeyId(value, "SNAPSHOT_KEY_VAULT_KEY");
	} catch {
		throw new Error(
			`SNAPSHOT_KEY_VAULT_KEY must be a Key Vault key identifier without a version, such as ${example}`,
		);
	}
	if (id.version) {
		throw new Error(
			`SNAPSHOT_KEY_VAULT_KEY names a version of its key: drop the /VERSION part, as in ${example}. Chopin wraps under the key's newest version, so creating a new version rotates it.`,
		);
	}
	return id;
}

/**
 * What a repository's base key is bound to: the deployment's ID, the repository's immutable ID, and
 * the version. A wrapped base key moved to another repository, or from another deployment sharing
 * this wrapping key, doesn't open.
 */
export function snapshotBaseKeyContext(deployment: string, repositoryId: string, version: number) {
	return `chopin:snapshot-base-key:v1\0${deployment}\0${repositoryId}\0base\0${version}`;
}

/** The refusal of a deployment whose ID is lost while the base keys bound to it are kept. */
export const DEPLOYMENT_LOST =
	"Chopin's database keeps repositories' snapshot base keys (snapshot_base_keys) but not the deployment ID they are bound to (snapshot_deployment): a new ID would leave every base unreadable. Restore snapshot_deployment from the backup this database came from.";

/**
 * Refuses to start where base keys are kept but the deployment's ID isn't, as after a partial restore:
 * never minting a new one in its place. Documents' keys alone, as a database from before base keys
 * keeps them, aren't bound to it: the first base key mints it.
 */
export async function checkSnapshotDeployment(store: Pick<MachineStore, "snapshotDeployment">) {
	let found = await store.snapshotDeployment();
	if (found.id === undefined && found.baseKeys) throw new Error(DEPLOYMENT_LOST);
}

/** A document's data key for one purpose, opened, with its version. */
export type SnapshotDataKey = { purpose: SnapshotKeyPurpose; version: number; key: Uint8Array };
/** A repository's base key, opened, with its version. */
export type SnapshotBaseKey = { version: number; key: Uint8Array };

/**
 * A runner's memory write key, opened, with `snapshotId`, the place in the document's snapshot storage
 * (`memory/<snapshotId>/`) its one sleep image goes to, issued with it.
 */
export type MemoryWriteKey = SnapshotDataKey & { snapshotId: string };

/** A fresh place for a memory image: `mem-` and 32 lowercase hex digits from 128 random bits. */
export function newMemorySnapshotId(): string {
	return `mem-${randomBytes(16).toString("hex")}`;
}

/**
 * The ID of a memory key as Atomic's engine derives it and reports it with a sleep image: 8 bytes of HKDF-SHA256
 * over the key's 32 bytes, with an empty salt and `atomic memory image key id v1`, as 16 lowercase hex digits.
 * It names the key without revealing it.
 */
export function memoryKeyId(key: Uint8Array): string {
	return Buffer.from(hkdfSync("sha256", key, new Uint8Array(0), "atomic memory image key id v1", 8))
		.toString("hex");
}

/** Hands out and rewraps documents' snapshot data keys. */
export class SnapshotKeys {
	constructor(
		readonly wrapper: SnapshotKeyWrapper,
		private readonly store: Pick<
			MachineStore,
			| "snapshotKey"
			| "addSnapshotKey"
			| "snapshotKeysToRewrap"
			| "rewrapSnapshotKey"
			| "nextMemoryKeyVersion"
			| "issueMemoryWriteKey"
			| "memoryWriteKeyOf"
			| "mintSnapshotDeployment"
			| "snapshotBaseKey"
			| "addSnapshotBaseKey"
			| "snapshotBaseKeysToRewrap"
			| "rewrapSnapshotBaseKey"
		>,
	) {}

	/**
	 * The deployment's ID, minted at random the first time any key is made, so no base key is ever
	 * kept without it. Rejects where base keys are kept but it is lost.
	 */
	async #deployment(lease: Lease): Promise<string> {
		let id = await this.store.mintSnapshotDeployment(lease, randomUUID());
		if (id === undefined) throw new SnapshotKeyRefused(DEPLOYMENT_LOST);
		return id;
	}

	/**
	 * `document`'s current data key for `purpose`, made the first time it is asked for. Two servers
	 * asking at once end up with the same key: storage keeps the first one written. A memory key is only
	 * ever issued to one runner, by `memoryWriteKey`.
	 */
	async key(
		lease: Lease,
		document: string,
		purpose: Exclude<SnapshotKeyPurpose, "memory">,
	): Promise<SnapshotDataKey> {
		let stored = await this.store.snapshotKey(document, purpose);
		if (!stored) {
			await this.#deployment(lease);
			let fresh = new Uint8Array(randomBytes(DATA_KEY_BYTES));
			let { wrapperId, wrapped } = await this.wrapper.wrap(
				fresh,
				snapshotKeyContext(document, purpose, 1),
			);
			stored = await this.store.addSnapshotKey(lease, {
				document,
				purpose,
				version: 1,
				wrapperId,
				wrapped,
			});
			if (!stored) throw new SnapshotKeyRefused("The document is gone.");
		}
		return {
			purpose,
			version: stored.version,
			key: await this.wrapper.unwrap(
				stored.wrapped,
				stored.wrapperId,
				snapshotKeyContext(document, purpose, stored.version),
			),
		};
	}

	/**
	 * The version of `document`'s memory key issued to the runner `machineId` as its lease's write key: the key
	 * its one sleep checkpoint is encrypted with, and the place in the snapshot storage it is written to. A
	 * runner's first wake gets a fresh version and place and every later wake of its lease the same ones; no
	 * version or place is issued twice, nor ever again once its image was resumed and its key deleted. A runner
	 * whose key is gone that way gets none again.
	 */
	async memoryWriteKey(
		lease: Lease,
		document: string,
		machineId: string,
	): Promise<MemoryWriteKey> {
		for (let attempt = 0; attempt < 5; attempt++) {
			let issued = await this.store.memoryWriteKeyOf(document, machineId);
			if (issued?.key) return { ...(await this.open(issued.key)), snapshotId: issued.snapshotId };
			if (issued) {
				throw new SnapshotKeyRefused(
					"This runner's memory key was used up, so its lease can't save memory again.",
				);
			}
			let version = await this.store.nextMemoryKeyVersion(document);
			let fresh = new Uint8Array(randomBytes(DATA_KEY_BYTES));
			let { wrapperId, wrapped } = await this.wrapper.wrap(
				fresh,
				snapshotKeyContext(document, "memory", version),
			);
			let key = { document, purpose: "memory" as const, version, wrapperId, wrapped };
			let snapshotId = newMemorySnapshotId();
			let outcome = await this.store.issueMemoryWriteKey(lease, key, machineId, {
				snapshotId,
				keyId: memoryKeyId(fresh),
			});
			if (outcome === "issued") return { purpose: "memory", version, key: fresh, snapshotId };
			if (outcome === "gone") throw new SnapshotKeyRefused("The document is gone.");
		}
		throw new SnapshotKeyRefused("Another server kept issuing the same memory key version.");
	}

	/** A data key as storage kept it, opened. */
	async open(stored: StoredSnapshotKey): Promise<SnapshotDataKey> {
		return {
			purpose: stored.purpose,
			version: stored.version,
			key: await this.wrapper.unwrap(
				stored.wrapped,
				stored.wrapperId,
				snapshotKeyContext(stored.document, stored.purpose, stored.version),
			),
		};
	}

	/**
	 * `repositoryId`'s current base key, which its builder writes its bases under and its Planners read
	 * them with, made the first time it is asked for. Two servers asking at once end up with the same
	 * key: storage keeps the first one written.
	 */
	async baseKey(lease: Lease, repositoryId: string): Promise<SnapshotBaseKey> {
		let deployment = await this.#deployment(lease);
		let stored = await this.store.snapshotBaseKey(repositoryId);
		if (!stored) {
			let { wrapperId, wrapped } = await this.wrapper.wrap(
				new Uint8Array(randomBytes(DATA_KEY_BYTES)),
				snapshotBaseKeyContext(deployment, repositoryId, 1),
			);
			stored = await this.store.addSnapshotBaseKey(lease, {
				repositoryId,
				version: 1,
				wrapperId,
				wrapped,
			});
		}
		return {
			version: stored.version,
			key: await this.wrapper.unwrap(
				stored.wrapped,
				stored.wrapperId,
				snapshotBaseKeyContext(deployment, repositoryId, stored.version),
			),
		};
	}

	/**
	 * Rewraps every data key not under today's wrapping key, at most `limit` of them, each only while
	 * it is still as it was read. Resolves with how many were rewrapped. The data keys themselves
	 * never change. The writer-lease holder runs it every 5 minutes, with its session cleanup.
	 */
	async rewrap(lease: Lease, limit = 500): Promise<number> {
		// Which wrapping key is today's is learned from a wrap: one of a throwaway key, where none was yet.
		let today =
			(await this.wrapper.wrap(randomBytes(DATA_KEY_BYTES), "chopin:snapshot-data-key:probe"))
				.wrapperId;
		let done = 0;
		for (let row of await this.store.snapshotKeysToRewrap(today, limit)) {
			if (this.wrapper.current(row.wrapperId) !== false) continue;
			let context = snapshotKeyContext(row.document, row.purpose, row.version);
			let key = await this.wrapper.unwrap(row.wrapped, row.wrapperId, context);
			let next = await this.wrapper.wrap(key, context);
			if (await this.store.rewrapSnapshotKey(lease, row, next)) done++;
		}
		// Repositories' base keys, in what is left of this pass.
		let bases = done < limit ? await this.store.snapshotBaseKeysToRewrap(today, limit - done) : [];
		if (bases.length) {
			let deployment = await this.#deployment(lease);
			for (let row of bases) {
				if (this.wrapper.current(row.wrapperId) !== false) continue;
				let context = snapshotBaseKeyContext(deployment, row.repositoryId, row.version);
				let key = await this.wrapper.unwrap(row.wrapped, row.wrapperId, context);
				let next = await this.wrapper.wrap(key, context);
				if (await this.store.rewrapSnapshotBaseKey(lease, row, next)) done++;
			}
		}
		return done;
	}
}

export type { StoredSnapshotKey };
