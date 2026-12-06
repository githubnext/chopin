/**
 * How Chopin seals what it keeps secret: credentials in storage, and state in cookies.
 *
 * Today's envelope (`encrypted`, version 1) is AES-256-GCM under a key derived from
 * SESSION_ENCRYPTION_KEY for each kind of secret. Stored credentials may instead be sealed under a
 * key in Azure Key Vault (version 2, `CredentialSealer`): each gets a data key of its own, which
 * Key Vault wraps, so the server never holds a key that opens every stored credential.
 */

import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

import { KeyVaultError, keyVaultKeyId } from "../azure/key-vault";
import { corrupt, StorageError } from "../storage/errors";
import { TwoClockMoment } from "../two-clocks";

import type { KeyVaultKey } from "../azure/key-vault";
import type { CredentialForm } from "../storage/port";

const LOCAL_VERSION = 1;
const VAULT_VERSION = 2;
const NONCE_BYTES = 12;
const DATA_KEY_BYTES = 32;
/** What every version-2 outer envelope is bound to besides its kind. */
const VAULT_CONTEXT = "chopin:credential-envelope:v2";
/** What the key of version-2 envelopes' MAC is derived for, from SESSION_ENCRYPTION_KEY. */
const MAC_CONTEXT = "chopin:credential-envelope:v2:mac";
const MAC_BYTES = 32;
/** The sizes of a key RSA-OAEP wraps with a 2048-, 3072- or 4096-bit key. */
const RSA_WRAPPED_BYTES = new Set([256, 384, 512]);
/** How many unwrapped data keys a process keeps, newest first, so a credential opens without a call. */
export const UNWRAPPED_KEPT = 512;
/**
 * How long a process keeps a data key it unwrapped. Disabling a key version stops new unwraps at
 * once; credentials a process already opened keep opening there until this runs out.
 */
export const UNWRAPPED_FOR_MS = 10 * 60_000;
/** How often each kind of credential logs that Key Vault couldn't seal or open one, at most. */
const REPORT_EVERY_MS = 60_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function random(bytes: number): Uint8Array {
	let value = new Uint8Array(bytes);
	crypto.getRandomValues(value);
	return value;
}

function buffer(value: Uint8Array): ArrayBuffer {
	return value.slice().buffer as ArrayBuffer;
}

function equal(left: Uint8Array, right: Uint8Array): boolean {
	return left.length === right.length && timingSafeEqual(left, right);
}

export async function imported(value: Uint8Array): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", buffer(value), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encrypted(
	key: CryptoKey,
	aad: string,
	plaintext: unknown,
): Promise<Uint8Array> {
	let nonce = random(NONCE_BYTES);
	let content = encoder.encode(JSON.stringify(plaintext));
	let ciphertext = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv: buffer(nonce), additionalData: buffer(encoder.encode(aad)) },
		key,
		buffer(content),
	);
	let envelope = new Uint8Array(1 + NONCE_BYTES + ciphertext.byteLength);
	envelope[0] = LOCAL_VERSION;
	envelope.set(nonce, 1);
	envelope.set(new Uint8Array(ciphertext), 1 + NONCE_BYTES);
	return envelope;
}

export async function decrypted(
	key: CryptoKey,
	aad: string,
	envelope: Uint8Array,
): Promise<unknown> {
	if (envelope.length <= 1 + NONCE_BYTES || envelope[0] !== LOCAL_VERSION) {
		throw new Error("bad envelope");
	}
	let nonce = envelope.slice(1, 1 + NONCE_BYTES);
	let ciphertext = envelope.slice(1 + NONCE_BYTES);
	let plaintext = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: buffer(nonce), additionalData: buffer(encoder.encode(aad)) },
		key,
		buffer(ciphertext),
	);
	return JSON.parse(decoder.decode(plaintext));
}

/**
 * A stored credential sealed under Key Vault can't be opened or sealed now: Key Vault didn't
 * answer, refused, or CREDENTIAL_KEY_VAULT_KEY isn't set. The credential may still be good, so this
 * is never taken to mean there is none: the request fails as storage being unavailable does, and
 * nothing is signed out, deleted or written over.
 */
export class CredentialKeyUnavailable extends StorageError {
	constructor(message: string, options?: ErrorOptions) {
		super("unavailable", message, options);
		this.name = "CredentialKeyUnavailable";
	}
}

/**
 * The Key Vault key stored credentials are sealed under (CREDENTIAL_KEY_VAULT_KEY), and whether new
 * ones are (CREDENTIAL_SEAL): with `local`, credentials sealed under it still open, and new ones are
 * sealed as without it.
 */
export type CredentialVault = {
	key: Pick<KeyVaultKey, "id" | "wrap" | "unwrap">;
	seal: "local" | "key-vault";
};

/**
 * A seal made ready by `CredentialSealer.prepare`: it seals one credential, with local work alone,
 * under `form`, as storage reads it from the sealed bytes (`credentialForm`).
 */
export type PreparedSeal = {
	form: CredentialForm;
	seal(aad: string, value: unknown): Promise<Uint8Array>;
};

/**
 * Seals and opens one kind of stored credential, `context`, from the deployment's
 * SESSION_ENCRYPTION_KEY, `secret`.
 *
 * It always seals with today's envelope first, under the key derived from `secret` for `context`
 * and bound to the caller's `aad`; without a vault, or with CREDENTIAL_SEAL=local, that is the whole
 * envelope, byte for byte. With CREDENTIAL_SEAL=key-vault, that envelope is sealed again under a
 * new random data key, which Key Vault wraps, and the outer envelope keeps the wrapped key and the
 * key version that wrapped it, then a MAC under a key derived from `secret`:
 * `[2][key ID length, 2 bytes][key ID][wrapped length, 2 bytes][wrapped data key][nonce][AES-GCM][MAC]`.
 *
 * So a credential sealed under Key Vault opens only with both Key Vault and `secret`, and only
 * whoever holds `secret` can make one: Key Vault's public key alone makes nothing that opens. The
 * MAC is checked before Key Vault is asked anything. The outer layer is bound to `context`, and the
 * inner one to the record, so moving a credential between the formats, or its data key to another
 * key version, needs nothing of the record. Both formats always open.
 */
export class CredentialSealer {
	readonly #local: Promise<CryptoKey>;
	readonly #mac: Uint8Array;
	readonly #context: string;
	readonly #vault: CredentialVault | undefined;
	/**
	 * Data keys unwrapped by this process, by key ID and wrapped key, each until it expires: on this
	 * sealer's clock and on the monotonic clock both, so a clock set back keeps none longer.
	 */
	readonly #unwrapped = new Map<string, { key: Promise<CryptoKey>; at: TwoClockMoment }>();
	readonly #clock: () => number;
	#reportedAt = -Infinity;

	constructor(
		secret: Uint8Array,
		context: string,
		vault?: CredentialVault,
		clock: () => number = Date.now,
	) {
		this.#clock = clock;
		this.#local = imported(new Uint8Array(hkdfSync("sha256", secret, "", context, 32)));
		this.#mac = new Uint8Array(hkdfSync("sha256", secret, "", MAC_CONTEXT, 32));
		this.#context = context;
		this.#vault = vault;
	}

	async seal(aad: string, value: unknown): Promise<Uint8Array> {
		return (await this.prepare()).seal(aad, value);
	}

	/**
	 * Gets ready to seal one credential, with every call to Key Vault made now: a credential that
	 * only exists once something can't be undone, such as a refresh token its provider rotated, is
	 * then sealed with local work alone, so a Key Vault outage can't lose it. Throws
	 * `CredentialKeyUnavailable`, before anything was asked of the provider, when Key Vault fails.
	 */
	async prepare(): Promise<PreparedSeal> {
		let local = this.#local;
		if (this.#vault?.seal !== "key-vault") {
			return { form: "local", seal: async (aad, value) => encrypted(await local, aad, value) };
		}
		let dataKey = random(DATA_KEY_BYTES);
		let wrapped: { keyId: string; value: Uint8Array };
		try {
			wrapped = await this.#vault.key.wrap("RSA-OAEP-256", dataKey);
		} catch (err) {
			dataKey.fill(0);
			throw this.#reported(
				new CredentialKeyUnavailable(
					`Key Vault didn't wrap a new credential's key, so it wasn't stored.${
						why(err)
					} CREDENTIAL_KEY_VAULT_KEY must name an RSA key the server's managed identity may wrap and unwrap with.`,
					{ cause: err },
				),
			);
		}
		// What will be stored must open later: a version of the configured key and a wrapped key the
		// size of an RSA key's modulus, or nothing is sealed at all.
		if (!wrappedFits(wrapped, this.#vault.key.id)) {
			dataKey.fill(0);
			throw this.#reported(
				new CredentialKeyUnavailable(
					`Key Vault answered a wrapped key Chopin couldn't open again (key ID ${
						keyNamed(wrapped.keyId)
					}, ${wrapped.value.length} bytes), so the credential wasn't stored. CREDENTIAL_KEY_VAULT_KEY must name an RSA key of 2048, 3072 or 4096 bits, and Key Vault must answer with a version of that key.`,
				),
			);
		}
		let key = await imported(dataKey);
		dataKey.fill(0);
		let used = false;
		return {
			form: `kv:${wrapped.keyId}`,
			seal: async (aad, value) => {
				// One data key seals one credential.
				if (used) throw new Error("A prepared seal seals one credential");
				used = true;
				let envelope = await this.#outer(key, wrapped, await encrypted(await local, aad, value));
				// This process made the data key, so it opens what it sealed without asking Key Vault.
				this.#keep(
					`${wrapped.keyId}\n${Buffer.from(wrapped.value).toString("base64")}`,
					Promise.resolve(key),
				);
				return envelope;
			},
		};
	}

	/** `inner`, today's envelope, sealed again under `key`, which Key Vault wrapped as `wrapped`. */
	async #outer(
		key: CryptoKey,
		wrapped: { keyId: string; value: Uint8Array },
		inner: Uint8Array,
	): Promise<Uint8Array> {
		let keyId = encoder.encode(wrapped.keyId);
		let nonce = random(NONCE_BYTES);
		let sealed = new Uint8Array(
			await crypto.subtle.encrypt(
				{ name: "AES-GCM", iv: buffer(nonce), additionalData: buffer(this.#bound()) },
				key,
				buffer(inner),
			),
		);
		let body = new Uint8Array(
			1 + 2 + keyId.length + 2 + wrapped.value.length + NONCE_BYTES + sealed.length,
		);
		let view = new DataView(body.buffer);
		let at = 0;
		body[at++] = VAULT_VERSION;
		view.setUint16(at, keyId.length);
		body.set(keyId, at += 2);
		view.setUint16(at += keyId.length, wrapped.value.length);
		body.set(wrapped.value, at += 2);
		body.set(nonce, at += wrapped.value.length);
		body.set(sealed, at + NONCE_BYTES);
		let envelope = new Uint8Array(body.length + MAC_BYTES);
		envelope.set(body);
		envelope.set(this.#tag(body), body.length);
		return envelope;
	}

	/**
	 * What `envelope` holds, if it was sealed for this kind of credential with `aad`. Throws an
	 * ordinary error when it wasn't, as `decrypted` does; `StorageError` "corrupt" when it is in
	 * Key Vault's format but this deployment didn't make it; and `CredentialKeyUnavailable` when it
	 * was sealed under Key Vault and can't be opened now.
	 */
	async open(aad: string, envelope: Uint8Array): Promise<unknown> {
		if (envelope[0] !== VAULT_VERSION) return decrypted(await this.#local, aad, envelope);
		let parts = this.#verified(envelope);
		let key = await this.#unwrap(parts.keyId, parts.wrapped);
		let inner = new Uint8Array(
			await crypto.subtle.decrypt(
				{ name: "AES-GCM", iv: buffer(parts.nonce), additionalData: buffer(this.#bound()) },
				key,
				buffer(parts.sealed),
			),
		);
		return decrypted(await this.#local, aad, inner);
	}

	/**
	 * Has Key Vault unwrap the data key of `envelope`, where it is in Key Vault's format, and keeps
	 * it as `open` does, without opening the credential: a process about to take over then opens it
	 * without waiting on Key Vault. Nothing for one sealed with SESSION_ENCRYPTION_KEY, or whose key
	 * was unwrapped less than half `UNWRAPPED_FOR_MS` ago. Answers whether it asked Key Vault.
	 * Throws as `open` does.
	 */
	async warm(envelope: Uint8Array): Promise<boolean> {
		if (envelope[0] !== VAULT_VERSION) return false;
		let parts = this.#verified(envelope);
		this.#drop();
		let kept = this.#unwrapped.get(
			`${parts.keyId}\n${Buffer.from(parts.wrapped).toString("base64")}`,
		);
		if (!kept) {
			await this.#unwrap(parts.keyId, parts.wrapped);
			return true;
		}
		// One kept for more than half its time is unwrapped again, so a warm-up repeated as often keeps
		// it. Until Key Vault answers, and if it fails for a while, the one kept serves until its time;
		// one Key Vault refuses, as for a key version disabled since, goes now.
		if (this.#left(kept) > UNWRAPPED_FOR_MS / 2) return false;
		let name = `${parts.keyId}\n${Buffer.from(parts.wrapped).toString("base64")}`;
		let again = this.#asked(parts.keyId, parts.wrapped);
		try {
			await again;
			this.#keep(name, again);
		} catch (err) {
			let refused = err instanceof CredentialKeyUnavailable && err.cause instanceof KeyVaultError
				&& !err.cause.transient;
			if (refused && this.#unwrapped.get(name) === kept) this.#unwrapped.delete(name);
			throw err;
		}
		return true;
	}

	/** Whether this process keeps the key of `envelope`, in Key Vault's format, unwrapped now. */
	kept(envelope: Uint8Array): boolean {
		if (envelope[0] !== VAULT_VERSION || envelope.length <= MAC_BYTES) return false;
		let parts = parsed(envelope.subarray(0, envelope.length - MAC_BYTES));
		let kept = parts
			&& this.#unwrapped.get(`${parts.keyId}\n${Buffer.from(parts.wrapped).toString("base64")}`);
		return !!kept && this.#left(kept) > 0;
	}

	/** An envelope in Key Vault's format, if this deployment sealed it, else `StorageError` "corrupt". */
	#verified(envelope: Uint8Array) {
		let body = envelope.subarray(0, envelope.length - MAC_BYTES);
		let parts = envelope.length > MAC_BYTES ? parsed(body) : undefined;
		if (!parts || !equal(this.#tag(body), envelope.subarray(body.length))) {
			throw corrupt(
				`a stored ${this.#context} credential is in Key Vault's format, but this deployment didn't seal it`,
			);
		}
		return parts;
	}

	/** `error`, logged for the operator at most once a minute for this kind of credential. */
	#reported(error: CredentialKeyUnavailable): CredentialKeyUnavailable {
		let now = this.#clock();
		if (now - this.#reportedAt >= REPORT_EVERY_MS) {
			this.#reportedAt = now;
			console.error(`[credentials] ${this.#context}: ${error.message}`);
		}
		return error;
	}

	#bound(): Uint8Array {
		return encoder.encode(JSON.stringify([VAULT_CONTEXT, this.#context]));
	}

	/** The MAC of an outer envelope's `body`, for this kind of credential. */
	#tag(body: Uint8Array): Uint8Array {
		return new Uint8Array(
			createHmac("sha256", this.#mac).update(this.#bound()).update(new Uint8Array([0])).update(body)
				.digest(),
		);
	}

	#unwrap(keyId: string, wrapped: Uint8Array): Promise<CryptoKey> {
		let vault = this.#vault;
		let named = keyNamed(keyId);
		if (!vault) {
			return Promise.reject(
				this.#reported(
					new CredentialKeyUnavailable(
						`A stored credential is sealed under the Key Vault key ${named}, but CREDENTIAL_KEY_VAULT_KEY isn't set. Set it to that key to open it.`,
					),
				),
			);
		}
		let name = `${keyId}\n${Buffer.from(wrapped).toString("base64")}`;
		this.#drop();
		let kept = this.#unwrapped.get(name);
		if (kept && this.#left(kept) > 0) {
			this.#unwrapped.delete(name);
			this.#unwrapped.set(name, kept);
			return kept.key;
		}
		let key = this.#asked(keyId, wrapped);
		this.#keep(name, key);
		key.catch(() => {
			if (this.#unwrapped.get(name)?.key === key) this.#unwrapped.delete(name);
		});
		return key;
	}

	/** The data key `wrapped` holds, as Key Vault unwraps it now, kept nowhere. */
	#asked(keyId: string, wrapped: Uint8Array): Promise<CryptoKey> {
		let vault = this.#vault!;
		let named = keyNamed(keyId);
		return vault.key.unwrap("RSA-OAEP-256", wrapped, keyId).then(
			async opened => {
				let dataKey = opened.value;
				try {
					if (dataKey.length !== DATA_KEY_BYTES) {
						throw new KeyVaultError(
							`Key Vault answered an unwrapped key of ${dataKey.length} bytes, not ${DATA_KEY_BYTES}.`,
							undefined,
							false,
						);
					}
					return await imported(dataKey);
				} finally {
					dataKey.fill(0);
				}
			},
		).catch(err => {
			throw this.#reported(
				new CredentialKeyUnavailable(
					`Key Vault didn't unwrap a stored credential's key, sealed with ${named}.${
						why(err)
						|| " The server's managed identity must be allowed to unwrap with that key, and that version must be enabled."
					}`,
					{ cause: err },
				),
			);
		});
	}

	/** How long `kept` is kept for yet: by whichever of the two clocks has less. */
	#left(kept: { at: TwoClockMoment }): number {
		return kept.at.left(UNWRAPPED_FOR_MS);
	}

	/** Drops every key kept past its time, read again or not. */
	#drop() {
		for (let [name, kept] of this.#unwrapped) {
			if (this.#left(kept) <= 0) this.#unwrapped.delete(name);
		}
	}

	/** Keeps a data key for `UNWRAPPED_FOR_MS`, the newest `UNWRAPPED_KEPT` of them. */
	#keep(name: string, key: Promise<CryptoKey>) {
		this.#drop();
		this.#unwrapped.delete(name);
		this.#unwrapped.set(name, { key, at: new TwoClockMoment(this.#clock) });
		while (this.#unwrapped.size > UNWRAPPED_KEPT) {
			this.#unwrapped.delete(this.#unwrapped.keys().next().value!);
		}
	}
}

/**
 * Whether Key Vault's answer to a wrap can be stored and unwrapped later: a version of the configured
 * key itself, `configured`, and a wrapped key the size of an RSA key's modulus.
 */
function wrappedFits(
	wrapped: { keyId: string; value: Uint8Array },
	configured: { host: string; name: string },
): boolean {
	let id: ReturnType<typeof keyVaultKeyId> | undefined;
	try {
		id = keyVaultKeyId(wrapped.keyId, "A wrapped key's key ID");
	} catch {
		id = undefined;
	}
	return !!id?.version && id.host === configured.host && id.name === configured.name
		&& encoder.encode(wrapped.keyId).length <= 0xffff
		&& RSA_WRAPPED_BYTES.has(wrapped.value.length);
}

/**
 * A stored key ID as diagnostics may name it: the Key Vault key identifier it parses as, or a
 * description, never the stored text itself.
 */
function keyNamed(keyId: string): string {
	try {
		let parsed = keyVaultKeyId(keyId, "A stored key ID");
		return parsed.version ? parsed.url : "with no version (not one Chopin seals with)";
	} catch {
		return "that isn't a Key Vault key identifier";
	}
}

/** Key Vault's own words for what failed, which name the vault, the key and the fix: no secret. */
function why(err: unknown): string {
	return err instanceof KeyVaultError ? ` ${err.message}` : "";
}

/** How many credentials' keys `warmAll` asks Key Vault for at a time. */
const WARM_AT_ONCE = 4;
/** How long each of those waits after asking Key Vault, so a warm-up leaves Key Vault room for serving. */
const WARM_PACE_MS = 50;

/**
 * Has Key Vault unwrap the keys of `envelopes` into `sealer`'s, as many as it keeps, newest first,
 * `WARM_AT_ONCE` at a time, each pausing `WARM_PACE_MS` after asking: a process waiting to take
 * over runs it. Starts nothing more once `stop` says so. One Key Vault can't unwrap now is opened,
 * or refused, when it is used.
 */
export async function warmAll(
	sealer: CredentialSealer,
	envelopes: readonly Uint8Array[],
	stop: () => boolean = () => false,
): Promise<void> {
	let queue = envelopes.slice(0, UNWRAPPED_KEPT);
	let worker = async (): Promise<void> => {
		for (let envelope = queue.shift(); envelope && !stop(); envelope = queue.shift()) {
			let asked = await sealer.warm(envelope).catch(() => true);
			if (asked) await Bun.sleep(WARM_PACE_MS);
		}
	};
	await Promise.all(Array.from({ length: WARM_AT_ONCE }, worker));
}

/** A version-2 envelope's parts, or undefined when its lengths don't add up. */
function parsed(envelope: Uint8Array) {
	let view = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
	if (envelope.length < 3) return undefined;
	let idLength = view.getUint16(1);
	let at = 3 + idLength;
	if (envelope.length < at + 2) return undefined;
	let wrappedLength = view.getUint16(at);
	let nonceAt = at + 2 + wrappedLength;
	if (idLength === 0 || wrappedLength === 0 || envelope.length <= nonceAt + NONCE_BYTES) {
		return undefined;
	}
	return {
		keyId: decoder.decode(envelope.subarray(3, 3 + idLength)),
		wrapped: envelope.slice(at + 2, nonceAt),
		nonce: envelope.slice(nonceAt, nonceAt + NONCE_BYTES),
		sealed: envelope.slice(nonceAt + NONCE_BYTES),
	};
}
