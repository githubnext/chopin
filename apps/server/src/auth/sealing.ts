/**
 * How Chopin seals what it keeps secret: credentials in storage, and state in cookies.
 *
 * Today's envelope (`encrypted`, version 1) is AES-256-GCM under a key derived from
 * SESSION_ENCRYPTION_KEY for each kind of secret. Stored credentials may instead be sealed under a
 * key in Azure Key Vault (version 2, `CredentialSealer`): each gets a data key of its own, which
 * Key Vault wraps, so the server never holds a key that opens every stored credential.
 */

import { KeyVaultError } from "../azure/key-vault";
import { StorageError } from "../storage/errors";

import type { KeyVaultKey } from "../azure/key-vault";

const LOCAL_VERSION = 1;
const VAULT_VERSION = 2;
const NONCE_BYTES = 12;
const DATA_KEY_BYTES = 32;
/** What every version-2 payload is bound to besides its kind and its record. */
const VAULT_CONTEXT = "chopin:credential-envelope:v2";
/** How many unwrapped data keys a process keeps, newest first, so a credential opens without a call. */
const UNWRAPPED_KEPT = 512;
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
	key: Pick<KeyVaultKey, "wrap" | "unwrap">;
	seal: "local" | "key-vault";
};

/**
 * Seals and opens one kind of stored credential, `context`. Without a vault, or with
 * CREDENTIAL_SEAL=local, it seals as `encrypted` does with `local`, byte for byte. With
 * CREDENTIAL_SEAL=key-vault, each credential gets a new random data key and nonce; Key Vault wraps
 * the data key, and the envelope keeps the wrapped key and the key version that wrapped it:
 * `[2][key ID length, 2 bytes][key ID][wrapped length, 2 bytes][wrapped data key][nonce][AES-GCM]`.
 * The payload is bound to `context` and the caller's `aad`, never to the key version, so moving the
 * data key to another version leaves the payload as it was. Both versions always open.
 */
export class CredentialSealer {
	readonly #local: Promise<CryptoKey>;
	readonly #context: string;
	readonly #vault: CredentialVault | undefined;
	/** Data keys unwrapped by this process, by key ID and wrapped key: each opens one credential. */
	readonly #unwrapped = new Map<string, Promise<CryptoKey>>();
	#reportedAt = -Infinity;

	constructor(local: Promise<CryptoKey>, context: string, vault?: CredentialVault) {
		this.#local = local;
		this.#context = context;
		this.#vault = vault;
	}

	async seal(aad: string, value: unknown): Promise<Uint8Array> {
		if (this.#vault?.seal !== "key-vault") return encrypted(await this.#local, aad, value);
		let dataKey = random(DATA_KEY_BYTES);
		let wrapped: { keyId: string; value: Uint8Array };
		try {
			wrapped = await this.#vault.key.wrap("RSA-OAEP-256", dataKey);
		} catch (err) {
			throw this.#reported(
				new CredentialKeyUnavailable(
					`Key Vault didn't wrap a new credential's key, so it wasn't stored.${
						why(err)
					} CREDENTIAL_KEY_VAULT_KEY must name an RSA key the server's managed identity may wrap and unwrap with.`,
					{ cause: err },
				),
			);
		}
		let key = await imported(dataKey);
		dataKey.fill(0);
		let keyId = encoder.encode(wrapped.keyId);
		let nonce = random(NONCE_BYTES);
		let sealed = new Uint8Array(
			await crypto.subtle.encrypt(
				{ name: "AES-GCM", iv: buffer(nonce), additionalData: buffer(this.#bound(aad)) },
				key,
				buffer(encoder.encode(JSON.stringify(value))),
			),
		);
		let envelope = new Uint8Array(
			1 + 2 + keyId.length + 2 + wrapped.value.length + NONCE_BYTES + sealed.length,
		);
		let view = new DataView(envelope.buffer);
		let at = 0;
		envelope[at++] = VAULT_VERSION;
		view.setUint16(at, keyId.length);
		envelope.set(keyId, at += 2);
		view.setUint16(at += keyId.length, wrapped.value.length);
		envelope.set(wrapped.value, at += 2);
		envelope.set(nonce, at += wrapped.value.length);
		envelope.set(sealed, at + NONCE_BYTES);
		return envelope;
	}

	/**
	 * What `envelope` holds, if it was sealed for this kind of credential with `aad`. Throws an
	 * ordinary error when it wasn't, as `decrypted` does, and `CredentialKeyUnavailable` when it was
	 * sealed under Key Vault and can't be opened now.
	 */
	async open(aad: string, envelope: Uint8Array): Promise<unknown> {
		if (envelope[0] !== VAULT_VERSION) return decrypted(await this.#local, aad, envelope);
		let parts = parsed(envelope);
		if (!parts) throw new Error("bad envelope");
		let key = await this.#unwrap(parts.keyId, parts.wrapped);
		let plaintext = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: buffer(parts.nonce), additionalData: buffer(this.#bound(aad)) },
			key,
			buffer(parts.sealed),
		);
		return JSON.parse(decoder.decode(plaintext));
	}

	/** `error`, logged for the operator at most once a minute for this kind of credential. */
	#reported(error: CredentialKeyUnavailable): CredentialKeyUnavailable {
		let now = Date.now();
		if (now - this.#reportedAt >= REPORT_EVERY_MS) {
			this.#reportedAt = now;
			console.error(`[credentials] ${this.#context}: ${error.message}`);
		}
		return error;
	}

	#bound(aad: string): Uint8Array {
		return encoder.encode(JSON.stringify([VAULT_CONTEXT, this.#context, aad]));
	}

	#unwrap(keyId: string, wrapped: Uint8Array): Promise<CryptoKey> {
		let vault = this.#vault;
		if (!vault) {
			return Promise.reject(
				this.#reported(
					new CredentialKeyUnavailable(
						`A stored credential is sealed under the Key Vault key ${keyId}, but CREDENTIAL_KEY_VAULT_KEY isn't set. Set it to that key to open it.`,
					),
				),
			);
		}
		let name = `${keyId}\n${Buffer.from(wrapped).toString("base64")}`;
		let kept = this.#unwrapped.get(name);
		if (kept) {
			this.#unwrapped.delete(name);
			this.#unwrapped.set(name, kept);
			return kept;
		}
		let key = vault.key.unwrap("RSA-OAEP-256", wrapped, keyId).then(
			async opened => {
				let dataKey = opened.value;
				try {
					return await imported(dataKey);
				} finally {
					dataKey.fill(0);
				}
			},
			err => {
				throw this.#reported(
					new CredentialKeyUnavailable(
						`Key Vault didn't unwrap a stored credential's key, sealed with ${keyId}.${
							why(err)
						} The server's managed identity must be allowed to unwrap with that key, and that version must be enabled.`,
						{ cause: err },
					),
				);
			},
		);
		this.#unwrapped.set(name, key);
		key.catch(() => this.#unwrapped.delete(name));
		while (this.#unwrapped.size > UNWRAPPED_KEPT) {
			this.#unwrapped.delete(this.#unwrapped.keys().next().value!);
		}
		return key;
	}
}

/** Key Vault's own words for what failed, which name the vault, the key and the fix: no secret. */
function why(err: unknown): string {
	return err instanceof KeyVaultError ? ` ${err.message}` : "";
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
