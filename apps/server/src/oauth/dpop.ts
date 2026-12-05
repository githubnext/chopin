import { createHash } from "node:crypto";

import { calculateJwkThumbprint, EmbeddedJWK, jwtVerify } from "jose";

import { publicKeyFromRaw } from "../experiments/pool-signed";

/** The algorithms a DPoP proof may be signed with. `EdDSA` is the name RFC 9864 deprecated. */
export const DPOP_ALGORITHMS = ["ES256", "Ed25519", "EdDSA"] as const;
/** How far a proof's `iat` may be from the server's clock, either way, when it is used. */
export const DPOP_WINDOW_MS = 5 * 60_000;
/**
 * How long a used proof is remembered after its window closes, so a server whose clock runs a
 * little behind the one that forgets it still refuses it.
 */
const DPOP_REMEMBERED_MS = 60_000;
const MAX_PROOF_LENGTH = 4_096;
const MAX_JTI_LENGTH = 256;
const COMPACT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** Why a proof made too long before, or after, its use is refused. */
export const STALE = "The DPoP proof's iat must be within five minutes of when it is used";

/** A DPoP proof that passed every check but its first use. */
export type DPoPProof = {
	/** The SHA-256 thumbprint of its key (RFC 7638). */
	jkt: string;
	/** What it is remembered as, so a second use of it is refused. */
	digest: Uint8Array;
	/** When its window closes: from this moment on it is refused. */
	validUntil: Date;
	/** Until when it must be remembered once used. */
	rememberUntil: Date;
};

export type DPoPReading =
	| { kind: "none" }
	| { kind: "invalid"; description: string }
	| { kind: "valid"; proof: DPoPProof };

function invalid(description: string): DPoPReading {
	return { kind: "invalid", description };
}

/** `uri` without its query and fragment, normalised as URLs are compared (RFC 3986 6.2.2, 6.2.3). */
function target(uri: string): string | undefined {
	let url = URL.parse(uri);
	if (!url) return undefined;
	url.search = "";
	url.hash = "";
	return url.href;
}

/**
 * Reads the `DPoP` header of a token request made with `method` to `endpoint`, checking the proof
 * as RFC 9449 4.3 asks of a server that sends no nonce: one compact JWS of type `dpop+jwt`, signed
 * with one of the allowed algorithms by the public key it carries, for this method and URL, made
 * within the window of `now`. Whether it was used before is for the caller to ask storage.
 */
export async function readProof(
	request: Request,
	endpoint: string,
	now: Date,
): Promise<DPoPReading> {
	let header = request.headers.get("dpop");
	if (header === null) return { kind: "none" };
	// Two header fields arrive joined with a comma, which a compact JWS never holds.
	if (header.length > MAX_PROOF_LENGTH || !COMPACT.test(header)) {
		return invalid("The DPoP header must hold one compact JWT");
	}
	let verified;
	try {
		verified = await jwtVerify(header, EmbeddedJWK, {
			algorithms: [...DPOP_ALGORITHMS],
			typ: "dpop+jwt",
			currentDate: now,
		});
	} catch {
		return invalid(
			`The DPoP proof must be a dpop+jwt signed with ${
				DPOP_ALGORITHMS.join(", ")
			} by the public key in its jwk header`,
		);
	}
	let { payload, protectedHeader } = verified;
	let { jti, htm, htu, iat } = payload as Record<string, unknown>;
	if (typeof jti !== "string" || jti.length === 0 || jti.length > MAX_JTI_LENGTH) {
		return invalid("The DPoP proof needs a jti of 1 to 256 characters");
	}
	if (htm !== request.method) return invalid(`The DPoP proof's htm must be ${request.method}`);
	if (typeof htu !== "string" || target(htu) !== target(endpoint)) {
		return invalid(`The DPoP proof's htu must be ${endpoint}`);
	}
	if (typeof iat !== "number" || !Number.isFinite(iat)) return invalid(STALE);
	// The window ends exclusively, so a store that forgets a proof at its end plus a minute never
	// forgets it while a server up to a minute behind still takes it.
	let age = now.getTime() - iat * 1_000;
	if (age >= DPOP_WINDOW_MS || age < -DPOP_WINDOW_MS) return invalid(STALE);
	let jwk = protectedHeader.jwk!;
	if (jwk.kty === "OKP") {
		// The runtime's import takes any 32 bytes; a key of small order, or one encoded two ways,
		// would let anyone make proofs that check against it.
		try {
			publicKeyFromRaw(String(jwk.x));
		} catch {
			return invalid(
				"The DPoP proof's Ed25519 key must be encoded canonically and not be of small order",
			);
		}
	}
	let jkt = await calculateJwkThumbprint(jwk, "sha256");
	let digest = new Uint8Array(
		createHash("sha256").update(["chopin:dpop-proof:v1", jkt, jti].join("\n")).digest(),
	);
	let validUntil = new Date(iat * 1_000 + DPOP_WINDOW_MS);
	return {
		kind: "valid",
		proof: {
			jkt,
			digest,
			validUntil,
			rememberUntil: new Date(validUntil.getTime() + DPOP_REMEMBERED_MS),
		},
	};
}
