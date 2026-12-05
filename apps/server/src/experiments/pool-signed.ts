import { createPrivateKey, createPublicKey, type KeyObject, sign, verify } from "node:crypto";

import { rawPublicKey, signingKeyId } from "../auth/signing-keys";

/**
 * Signed objects between Chopin and a pool machine's privileged image helper: what each says it's
 * for (`purpose`), until when (`expiresAt`), and the fields that purpose needs, signed with
 * Ed25519. Chopin signs pairing and key-binding challenges, wake records and builder leases with
 * its pool signing key; a helper signs its checkpoint and base attestations with its own key.
 *
 * On the wire an object is an envelope, `{ v: 1, keyId, payload, signature }`:
 * - `payload` is the base64url of the object's canonical JSON (keys sorted, no spaces, integers
 *   only), which holds `purpose`, `expiresAt` (milliseconds since the epoch) and the fields;
 * - `signature` is the base64url Ed25519 signature over `SIGNED_OBJECT_DOMAIN` followed by the
 *   payload's bytes;
 * - `keyId` names the public key that verifies it (see `signingKeyId`).
 *
 * A verifier checks the signature over the payload's exact bytes before it reads any field, then
 * the purpose and the expiry. It accepts only the canonical encoding of the payload's bytes and of
 * the signature's bytes. That makes each byte string one text, not each message one signature: a
 * key's holder can sign the same payload again with other valid bytes. It trusts a set of public
 * keys, so a key can be rotated: objects
 * signed with the old key verify until they expire, while the verifier still trusts it.
 * `docs/pool-signed-objects.md` describes the format for other implementations, and
 * `pool-signed.vectors.json` holds test vectors for them.
 */

/** What a signed object is for. Each operation accepts one purpose and refuses the others. */
export type SignedPurpose =
	| "pair"
	| "register-key"
	| "record"
	| "builder-lease"
	| "checkpoint"
	| "base";

/** The bytes every signature covers before the payload, so a signature means nothing elsewhere. */
export const SIGNED_OBJECT_DOMAIN = "chopin-pool-signed-object/v1\n";
const POOL_KEY_PROOF_DOMAIN = "chopin-pool-key-proof/v1\n";
/** The largest envelope a verifier reads, in bytes of its JSON in UTF-8. */
export const MAX_SIGNED_OBJECT_BYTES = 16 * 1024;
/**
 * The deepest a payload may nest: the payload object is depth 1, and each object or array inside it
 * adds 1. Implementations whose parsers stop at different depths then agree on every payload.
 */
export const MAX_SIGNED_OBJECT_DEPTH = 32;
/** A key ID as `signingKeyId` writes it. */
const KEY_ID = /^[0-9a-f]{16}$/;

/**
 * Whether `value` nests deeper than `limit`, an object or array counting 1 and its contents more. It
 * looks no deeper than `limit` + 1, so its own depth never depends on the input's.
 */
function nestsDeeperThan(value: unknown, limit: number): boolean {
	if (typeof value !== "object" || value === null) return false;
	if (limit === 0) return true;
	let inner = Array.isArray(value) ? value : Object.values(value);
	return inner.some(item => nestsDeeperThan(item, limit - 1));
}

/** A signed object as it travels. */
export type SignedEnvelope = { v: 1; keyId: string; payload: string; signature: string };

/** A JSON value canonical JSON can hold: no floats, no undefined. */
export type CanonicalValue =
	| null
	| boolean
	| number
	| string
	| CanonicalValue[]
	| { [key: string]: CanonicalValue };

/** Why a signed object was refused. */
export type SignedRefusal =
	| "malformed"
	| "too-large"
	| "unknown-key"
	| "bad-signature"
	| "wrong-purpose"
	| "expired";

export class SignedObjectRefused extends Error {
	override name = "SignedObjectRefused";
	constructor(readonly reason: SignedRefusal, message: string) {
		super(message);
	}
}

/** A lone UTF-16 surrogate, which no other implementation's strings can hold. */
const LONE_SURROGATE = /\p{Cs}/u;

/** `text` as canonical JSON writes it; throws for a lone surrogate. */
function canonicalString(text: string): string {
	if (LONE_SURROGATE.test(text)) {
		throw new TypeError("Canonical JSON holds well-formed Unicode only, with no lone surrogate");
	}
	return JSON.stringify(text);
}

/**
 * The canonical JSON of `value`: object keys sorted by their UTF-16 code units, no whitespace,
 * integers only, and strings as `JSON.stringify` writes them, so two implementations make the same
 * bytes. Throws for a float, a non-finite number, an unsafe integer, `undefined` or a string or key
 * with a lone surrogate.
 */
export function canonicalJson(value: CanonicalValue): string {
	if (value === null || typeof value === "boolean") return JSON.stringify(value);
	if (typeof value === "string") return canonicalString(value);
	if (typeof value === "number") {
		if (!Number.isSafeInteger(value)) {
			throw new TypeError(`Canonical JSON holds safe integers only, not ${value}`);
		}
		return String(value);
	}
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (typeof value === "object") {
		let keys = Object.keys(value).sort();
		return `{${
			keys.map(key => {
				let item = value[key];
				if (item === undefined) throw new TypeError(`Canonical JSON holds no undefined (${key})`);
				return `${canonicalString(key)}:${canonicalJson(item)}`;
			}).join(",")
		}}`;
	}
	throw new TypeError(`Canonical JSON can't hold ${typeof value}`);
}

/** The prime of Ed25519's field. */
const ED25519_P = 2n ** 255n - 19n;
/**
 * The canonical encodings, sign bit clear, of Ed25519's points of order 1, 2, 4 and 8. A signature
 * check with one of them as the key can accept a signature made without any private key.
 */
const SMALL_ORDER = [
	"0000000000000000000000000000000000000000000000000000000000000000",
	"0100000000000000000000000000000000000000000000000000000000000000",
	"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
	"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
].map(hex => Buffer.from(hex, "hex"));

/**
 * An Ed25519 public key from its 32 raw bytes, as canonical base64url without padding. Throws for
 * other text, for a point encoding that isn't canonical, and for a point of small order, which no
 * key pair has.
 */
export function publicKeyFromRaw(raw: string): KeyObject {
	let bytes = canonicalBase64url(raw);
	if (!bytes || bytes.length !== 32) {
		throw new TypeError("An Ed25519 public key is 32 bytes, in canonical base64url");
	}
	let y = Buffer.from(bytes);
	y[31] = y[31]! & 0x7f;
	if (BigInt(`0x${Buffer.from(y.toReversed()).toString("hex")}`) >= ED25519_P) {
		throw new TypeError("An Ed25519 public key's encoding must be canonical");
	}
	if (SMALL_ORDER.some(point => point.equals(y))) {
		throw new TypeError("An Ed25519 public key can't be a point of small order");
	}
	return createPublicKey({
		key: { kty: "OKP", crv: "Ed25519", x: bytes.toString("base64url") },
		format: "jwk",
	});
}

/** A signing key and what verifiers need of it. */
export type Signer = {
	keyId: string;
	/** The public key's 32 raw bytes, as base64url: what a verifier is configured to trust. */
	publicKey: string;
	sign(
		purpose: SignedPurpose,
		expiresAt: number,
		fields: Record<string, CanonicalValue>,
	): SignedEnvelope;
};

/** A signer for the Ed25519 private key `pem` (PKCS#8). */
export function signer(pem: string): Signer {
	let privateKey = createPrivateKey(pem);
	if (privateKey.asymmetricKeyType !== "ed25519") {
		throw new TypeError("A signing key must be an Ed25519 key");
	}
	let publicKey = createPublicKey(privateKey);
	let keyId = signingKeyId(publicKey);
	return {
		keyId,
		publicKey: rawPublicKey(publicKey).toString("base64url"),
		sign(purpose, expiresAt, fields) {
			if ("purpose" in fields || "expiresAt" in fields) {
				throw new TypeError("purpose and expiresAt are the envelope's, not a field");
			}
			let object = { ...fields, purpose, expiresAt };
			if (nestsDeeperThan(object, MAX_SIGNED_OBJECT_DEPTH)) {
				throw new TypeError(`A signed object nests at most ${MAX_SIGNED_OBJECT_DEPTH} deep`);
			}
			let payload = Buffer.from(canonicalJson(object), "utf8");
			let signature = sign(
				null,
				Buffer.concat([Buffer.from(SIGNED_OBJECT_DOMAIN, "utf8"), payload]),
				privateKey,
			);
			return {
				v: 1,
				keyId,
				payload: payload.toString("base64url"),
				signature: signature.toString("base64url"),
			};
		},
	};
}

/** The public keys a verifier trusts, by key ID. */
export type TrustedKeys = ReadonlyMap<string, KeyObject>;

/** Trusted keys from their raw public halves, as base64url; each one's ID is computed, never given. */
export function trustedKeys(publicKeys: readonly string[]): TrustedKeys {
	let keys = new Map<string, KeyObject>();
	for (let raw of publicKeys) {
		let key = publicKeyFromRaw(raw);
		keys.set(signingKeyId(key), key);
	}
	return keys;
}

/** The fields of a verified object, with its purpose and expiry. */
export type Verified = {
	purpose: SignedPurpose;
	expiresAt: number;
	fields: Record<string, unknown>;
};

/** The length of an Ed25519 signature, in bytes. */
const SIGNATURE_BYTES = 64;

/**
 * The bytes `text` decodes to, if `text` is their one base64url encoding without padding. Decoding
 * skips characters outside the alphabet, so re-encoding gives other text for any such `text`.
 */
function canonicalBase64url(text: string): Buffer | undefined {
	let bytes = Buffer.from(text, "base64url");
	return bytes.toString("base64url") === text ? bytes : undefined;
}

function verifies(domain: string, payload: Buffer, signature: Buffer, key: KeyObject): boolean {
	return verify(null, Buffer.concat([Buffer.from(domain, "utf8"), payload]), key, signature);
}

export function verifyPoolKeyProof(payload: string, proof: string, publicKey: KeyObject): boolean {
	if (payload.length > MAX_SIGNED_OBJECT_BYTES || proof.length !== 86) return false;
	let bytes = canonicalBase64url(payload);
	let signature = canonicalBase64url(proof);
	return !!bytes && !!signature && signature.length === SIGNATURE_BYTES
		&& verifies(POOL_KEY_PROOF_DOMAIN, bytes, signature, publicKey);
}

/**
 * The fields of `envelope` if a trusted key signed it for `purpose` and it hasn't expired at
 * `now`. The signature is checked over the payload's exact bytes before the payload is parsed.
 * Throws `SignedObjectRefused` naming why otherwise.
 */
export function verifySigned(
	envelope: unknown,
	trusted: TrustedKeys,
	purpose: SignedPurpose,
	now: number,
): Verified {
	let refuse = (reason: SignedRefusal, message: string): never => {
		throw new SignedObjectRefused(reason, message);
	};
	if (typeof envelope === "string") {
		if (Buffer.byteLength(envelope, "utf8") > MAX_SIGNED_OBJECT_BYTES) {
			refuse("too-large", "The signed object is too large");
		}
		try {
			envelope = JSON.parse(envelope) as unknown;
		} catch {
			refuse("malformed", "The signed object isn't JSON");
		}
	}
	if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
		return refuse("malformed", "The signed object isn't an envelope");
	}
	let { v, keyId, payload, signature } = envelope as Record<string, unknown>;
	if (
		v !== 1 || typeof keyId !== "string" || !KEY_ID.test(keyId) || typeof payload !== "string"
		|| typeof signature !== "string" || Object.keys(envelope).length !== 4
	) {
		return refuse("malformed", "The signed object isn't an envelope");
	}
	if (
		Buffer.byteLength(JSON.stringify({ v, keyId, payload, signature }), "utf8")
			> MAX_SIGNED_OBJECT_BYTES
	) {
		refuse("too-large", "The signed object is too large");
	}
	let bytes = canonicalBase64url(payload);
	let signatureBytes = canonicalBase64url(signature);
	if (!bytes || !signatureBytes || signatureBytes.length !== SIGNATURE_BYTES) {
		return refuse(
			"malformed",
			"The signed object's payload or signature isn't canonical base64url",
		);
	}
	let key = trusted.get(keyId);
	if (!key) return refuse("unknown-key", "The signed object's key isn't trusted");
	if (!verifies(SIGNED_OBJECT_DOMAIN, bytes, signatureBytes, key)) {
		refuse("bad-signature", "The signed object's signature doesn't verify");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes.toString("utf8")) as unknown;
	} catch {
		return refuse("malformed", "The signed object's payload isn't JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return refuse("malformed", "The signed object's payload isn't an object");
	}
	if (nestsDeeperThan(parsed, MAX_SIGNED_OBJECT_DEPTH)) {
		return refuse("malformed", "The signed object's payload nests too deep");
	}
	let canonical: string | undefined;
	try {
		canonical = canonicalJson(parsed as CanonicalValue);
	} catch {
		canonical = undefined;
	}
	if (canonical === undefined || !Buffer.from(canonical, "utf8").equals(bytes)) {
		return refuse("malformed", "The signed object's payload isn't canonical JSON");
	}
	let { purpose: said, expiresAt, ...fields } = parsed as Record<string, unknown>;
	if (said !== purpose) {
		return refuse("wrong-purpose", `The signed object is for ${String(said)}, not ${purpose}`);
	}
	if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) {
		return refuse("malformed", "The signed object has no expiry");
	}
	// A clock reading that isn't a finite number refuses too.
	if (!Number.isFinite(now) || now >= expiresAt) refuse("expired", "The signed object has expired");
	return { purpose, expiresAt, fields };
}
