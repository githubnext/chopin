/**
 * Reading a v2 launch token with public keys alone, so a process that only verifies tokens, such as
 * the git proxy, holds no key that could sign one. Minting stays in `experiments/mcp-token.ts`.
 *
 * A v2 token is `<prefix><key ID><signature><payload>`, one base64url word: the key ID is 16 hex
 * digits, the signature an Ed25519 signature in 86 characters, and the payload the JSON of `aud`
 * and the launch. The signature covers a tag naming the audience before the payload, so a token
 * for one audience never reads as another's.
 */

import { type KeyObject, verify } from "node:crypto";

/** The resources a v2 token can be for: the path after the origin, and its tokens' prefix. */
export const AUDIENCES = {
	mcp: { path: "/mcp", prefix: "chopin_mcp2_" },
	git: { path: "/git", prefix: "chopin_git_" },
	ai: { path: "/api/v1/ai", prefix: "chopin_ai2_" },
} as const;
export type Audience = keyof typeof AUDIENCES;

/** The launch a v2 token names. */
export type LaunchClaims =
	| {
		kind: "planner";
		machineId: string;
		documentId: string;
		/** The SHA-256 of the Planner credential it was minted from, in base64url. */
		credential: string;
		/** Who it acts as: the requester of the Planner. */
		userId: string;
		expiresAt: number;
		/** The hash of the machine token it was minted with, in base64url. */
		machineToken: string;
	}
	| {
		kind: "run";
		machineId: string;
		documentId: string;
		runId: string;
		/**
		 * The attempt of the run it was minted for, as an investigation starts again under its ID
		 * when retried (see `runClaim`). None for a build's, and for one minted before attempts were
		 * named, which is the run's first attempt's (`sameAttempt`).
		 */
		attempt?: number;
		/** Who it acts as: the person who started the run. */
		userId: string;
		expiresAt: number;
		/** The hash of the machine token it was minted with, in base64url. */
		machineToken: string;
	};

/**
 * The run a token's `runId` claim names, `<run ID>` or `<run ID>#<attempt>`, and the attempt of it,
 * counted from 1: the one reading of the claim. Undefined for a malformed one, never read as a
 * first attempt. A server from before attempts were named finds no run by the whole value, so it
 * refuses a token that names one rather than honor it for another attempt.
 */
export function runClaim(value: string): { runId: string; attempt?: number } | undefined {
	let match = /^([^#]+)(?:#([1-9][0-9]{0,14}))?$/.exec(value);
	if (!match) return undefined;
	let [, runId, attempt] = match;
	return attempt === undefined ? { runId: runId! } : { runId: runId!, attempt: Number(attempt) };
}

/** The `runId` claim `runClaim` reads back as `runId` and `attempt`. */
export function runClaimValue(runId: string, attempt?: number): string {
	return attempt === undefined ? runId : `${runId}#${attempt}`;
}

/**
 * Whether what was minted for attempt `said` of a run is honored while the run is at attempt `now`:
 * only for that attempt. A build's, like the build, has none. One that names none, minted before
 * attempts were named, stands for the run's first attempt alone, so it keeps working through a
 * deploy and never after a retry.
 */
export function sameAttempt(said: number | undefined, now: number | undefined): boolean {
	if (now === undefined) return said === undefined;
	return (said ?? 1) === now;
}

/** A v2 key's ID: 16 hex digits (see `signingKeyId`). */
export const KEY_ID_LENGTH = 16;
/** An Ed25519 signature, 64 bytes, in unpadded base64url. */
const ED25519_LENGTH = 86;
/** The longest v2 token read; one is about 600 characters. */
const MAX_V2_LENGTH = 2048;

/** What a v2 signature covers before the payload, so it means nothing for another audience. */
export function signedTag(audience: Audience): Buffer {
	return Buffer.from(`chopin-launch-token/v2/${audience}\n`, "utf8");
}

/** The bytes `text` decodes to, if `text` is their one base64url encoding without padding. */
export function canonicalBase64url(text: string): Buffer | undefined {
	if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
	let bytes = Buffer.from(text, "base64url");
	return bytes.toString("base64url") === text ? bytes : undefined;
}

/** Whether a claim is a string with something in it. */
export function text(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

/**
 * The claims of a v2 token for `audience`, if one of `keys` (that audience's public keys, by ID)
 * signed it. It needs no signing key. The key ID is looked up among `keys` alone, and the payload
 * is parsed only after its signature verifies. Undefined otherwise.
 */
export function signedClaims(
	token: string,
	audience: Audience,
	keys: ReadonlyMap<string, KeyObject>,
): Record<string, unknown> | undefined {
	let { prefix } = AUDIENCES[audience];
	if (!token.startsWith(prefix) || token.length > MAX_V2_LENGTH) return undefined;
	let body = token.slice(prefix.length);
	let key = keys.get(body.slice(0, KEY_ID_LENGTH));
	let signature = canonicalBase64url(
		body.slice(KEY_ID_LENGTH, KEY_ID_LENGTH + ED25519_LENGTH),
	);
	let payload = canonicalBase64url(body.slice(KEY_ID_LENGTH + ED25519_LENGTH));
	if (!key || signature?.length !== 64 || !payload?.length) return undefined;
	if (!verify(null, Buffer.concat([signedTag(audience), payload]), key, signature)) {
		return undefined;
	}
	let claims: unknown;
	try {
		claims = JSON.parse(payload.toString("utf8"));
	} catch {
		return undefined;
	}
	if (typeof claims !== "object" || claims === null || Array.isArray(claims)) return undefined;
	return claims as Record<string, unknown>;
}

/**
 * The launch a v2 token for `audience` names, if one of `keys` signed it (`signedClaims`), its `aud`
 * is `aud`, and it hasn't expired at `now`. Undefined otherwise, as for an AI launch's token.
 */
export function readLaunchToken(
	token: string,
	audience: Audience,
	aud: string,
	keys: ReadonlyMap<string, KeyObject>,
	now: number,
): LaunchClaims | undefined {
	// A clock that reads no time would let every expiry pass.
	if (!Number.isFinite(now)) return undefined;
	let claims = signedClaims(token, audience, keys);
	if (!claims) return undefined;
	// A claim it doesn't know is left aside, as JWT's are (RFC 7519, section 4), so a server rolled
	// back reads a newer one's tokens. A claim that narrows what a token may do therefore needs a new
	// version, with its own prefix and signed tag, which this reader refuses: a server that left the
	// claim aside would grant more.
	let {
		aud: said,
		kind,
		machineId,
		documentId,
		credential,
		runId,
		userId,
		expiresAt,
		machineToken,
	} = claims;
	if (
		said !== aud || !text(machineId) || !text(documentId) || !text(userId)
		|| !text(machineToken) || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)
		|| expiresAt <= now
	) return undefined;
	if (kind === "planner" && text(credential)) {
		return { kind, machineId, documentId, credential, userId, expiresAt, machineToken };
	}
	let run = kind === "run" && text(runId) ? runClaim(runId) : undefined;
	if (kind === "run" && run) {
		return { kind, machineId, documentId, ...run, userId, expiresAt, machineToken };
	}
	return undefined;
}
