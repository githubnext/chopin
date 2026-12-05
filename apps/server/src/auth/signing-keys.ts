import {
	createHash,
	createPrivateKey,
	createPublicKey,
	hkdfSync,
	type KeyObject,
} from "node:crypto";

/**
 * Ed25519 signing keys: their IDs, their raw public halves, and the key pairs Chopin derives from
 * its own SESSION_ENCRYPTION_KEY, one per context.
 */

/** The ID of an Ed25519 public key: the first 16 hex digits of the SHA-256 of its 32 raw bytes. */
export function signingKeyId(publicKey: KeyObject): string {
	return createHash("sha256").update(rawPublicKey(publicKey)).digest("hex").slice(0, 16);
}

/** The 32 raw bytes of an Ed25519 public key. */
export function rawPublicKey(publicKey: KeyObject): Buffer {
	let jwk = publicKey.export({ format: "jwk" });
	if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
		throw new TypeError("A signing key must be an Ed25519 key");
	}
	return Buffer.from(jwk.x, "base64url");
}

/** A key pair and the ID of its public half. */
export type SigningKey = { keyId: string; privateKey: KeyObject; publicKey: KeyObject };

/** What PKCS#8 puts before an Ed25519 private key's 32-byte seed (RFC 8410). */
const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

/**
 * The Ed25519 key pair whose seed HKDF-SHA256 derives from `secret` (the deployment's
 * SESSION_ENCRYPTION_KEY) for `info`. Each context gets its own pair, and the same secret and
 * context always give the same one, so a server that restarted signs and verifies as before.
 */
export function derivedSigningKey(secret: Uint8Array, info: string): SigningKey {
	let seed = Buffer.from(hkdfSync("sha256", secret, "", info, 32));
	let privateKey = createPrivateKey({
		key: Buffer.concat([ED25519_PKCS8, seed]),
		format: "der",
		type: "pkcs8",
	});
	let publicKey = createPublicKey(privateKey);
	return { keyId: signingKeyId(publicKey), privateKey, publicKey };
}
