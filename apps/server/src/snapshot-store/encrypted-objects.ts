/**
 * What the snapshot engine stores encrypted under a document's data key, as Chopin reads it: the
 * ATENC2 envelope of a manifest, and the keyed name each data object is stored under. The keys,
 * envelope and names are the engine's own (`snapshot-storage/encryption.ts`): HKDF-SHA256 with an
 * empty salt derives a content key, a names key and an 8-byte key ID from the data key; an envelope
 * is `ATENC2\0\0`, the key ID, a 12-byte IV, a 16-byte GCM tag, then the ciphertext, sealed with
 * AES-256-GCM under the content key and bound to the object's name; a data object whose content
 * address is `data/sha256/XX/SHA256` is stored as `data/keyed/YY/HMAC`, the HMAC-SHA256 of that
 * SHA-256 under the names key; its envelope is also bound to that SHA-256. Nothing here is kept past
 * the call that uses it.
 */

import { createDecipheriv, createHash, createHmac, type DecipherGCM, hkdfSync } from "node:crypto";

const MAGIC = Buffer.from("ATENC2\0\0", "latin1");
const KEY_ID_BYTES = 8;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** The bytes an envelope adds to what it seals. */
export const ENVELOPE_BYTES = MAGIC.length + KEY_ID_BYTES + IV_BYTES + TAG_BYTES;

/** The keys a document's 32-byte data key yields for its stored objects. */
export type ObjectKeys = { contentKey: Buffer; nameKey: Buffer; keyId: Buffer };

function derive(key: Uint8Array, info: string, length: number): Buffer {
	return Buffer.from(hkdfSync("sha256", key, new Uint8Array(0), info, length));
}

export function objectKeys(dataKey: Uint8Array): ObjectKeys {
	return {
		contentKey: derive(dataKey, "atomic snapshot object contents v2", 32),
		nameKey: derive(dataKey, "atomic snapshot object names v1", 32),
		keyId: derive(dataKey, "atomic snapshot key id v1", KEY_ID_BYTES),
	};
}

/**
 * What the object `name` (such as `manifests/ID.json`) holds, stored as `envelope`: none where it
 * isn't an envelope these keys sealed for that name.
 */
export function openObject(
	name: string,
	envelope: Uint8Array,
	keys: ObjectKeys,
): Buffer | undefined {
	if (envelope.length < ENVELOPE_BYTES || !MAGIC.equals(envelope.subarray(0, MAGIC.length))) {
		return undefined;
	}
	let at = MAGIC.length;
	if (!keys.keyId.equals(envelope.subarray(at, at + KEY_ID_BYTES))) return undefined;
	at += KEY_ID_BYTES;
	let decipher = createDecipheriv(
		"aes-256-gcm",
		keys.contentKey,
		envelope.subarray(at, at + IV_BYTES),
	);
	decipher.setAAD(
		Buffer.from(`atomic-snapshot-object/v2\0${keys.keyId.toString("hex")}\0${name}\0`),
	);
	decipher.setAuthTag(envelope.subarray(at + IV_BYTES, ENVELOPE_BYTES));
	try {
		return Buffer.concat([decipher.update(envelope.subarray(ENVELOPE_BYTES)), decipher.final()]);
	} catch {
		return undefined;
	}
}

/**
 * Whether `body` is the data object whose content address is `name` (`data/sha256/XX/SHA256`) as the
 * engine seals it under `keys`, with `bytes` bytes of plaintext: one envelope of these keys' ID, whose
 * tag authenticates its ciphertext under that name and SHA-256, and whose plaintext has that SHA-256.
 * Read as it arrives, never held whole, and no further than such an envelope can be. A read that
 * fails rejects.
 */
export async function sealedDataObject(
	name: string,
	bytes: number,
	keys: ObjectKeys,
	body: ReadableStream<Uint8Array>,
): Promise<boolean> {
	let sha256 = /^data\/sha256\/([0-9a-f]{2})\/(\1[0-9a-f]{62})$/.exec(name)?.[2];
	if (!sha256) return false;
	let reader = body.getReader();
	let header = Buffer.alloc(0);
	let decipher: DecipherGCM | undefined;
	let hash = createHash("sha256");
	let read = 0;
	try {
		for (let next = await reader.read(); !next.done; next = await reader.read()) {
			let chunk = Buffer.from(next.value);
			if (!decipher) {
				header = Buffer.concat([header, chunk]);
				if (header.length < ENVELOPE_BYTES) continue;
				let at = MAGIC.length;
				if (
					!MAGIC.equals(header.subarray(0, at))
					|| !keys.keyId.equals(header.subarray(at, at + KEY_ID_BYTES))
				) return false;
				at += KEY_ID_BYTES;
				decipher = createDecipheriv(
					"aes-256-gcm",
					keys.contentKey,
					header.subarray(at, at + IV_BYTES),
				);
				decipher.setAAD(
					Buffer.from(
						`atomic-snapshot-object/v2\0${keys.keyId.toString("hex")}\0${name}\0${sha256}`,
					),
				);
				decipher.setAuthTag(header.subarray(at + IV_BYTES, ENVELOPE_BYTES));
				chunk = header.subarray(ENVELOPE_BYTES);
			}
			read += chunk.length;
			if (read > bytes) return false;
			hash.update(decipher.update(chunk));
		}
		if (!decipher || read !== bytes) return false;
		try {
			hash.update(decipher.final());
		} catch {
			return false;
		}
		return hash.digest("hex") === sha256;
	} finally {
		await reader.cancel().catch(() => {});
	}
}

/** The name a manifest's object `name` is stored under: a data object's keyed name, else itself. */
export function storedName(name: string, keys: ObjectKeys): string {
	let address = /^data\/sha256\/([0-9a-f]{2})\/(\1[0-9a-f]{62})$/.exec(name);
	if (!address) return name;
	let keyed = createHmac("sha256", keys.nameKey).update(Buffer.from(address[2]!, "hex")).digest(
		"hex",
	);
	return `data/keyed/${keyed.slice(0, 2)}/${keyed}`;
}
