import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

/** An access token lasts an hour. */
export const ACCESS_TOKEN_MS = 60 * 60_000;
/** An authorization code must be redeemed within a minute. */
export const CODE_MS = 60_000;
/**
 * A refresh token's predecessor may be redeemed again this long after it was rotated, while the
 * successor is unused, and gets that same successor: a client that lost the answer keeps its grant.
 */
export const REFRESH_GRACE_MS = 60_000;
/** A device authorization waits this long for a person's decision and the client's redemption. */
export const DEVICE_MS = 10 * 60_000;
/** How often a device client may poll the token endpoint at first; each slow_down adds 5 seconds. */
export const DEVICE_INTERVAL_SECONDS = 5;
/** The device authorization grant's type (RFC 8628 section 3.4). */
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const ACCESS_PREFIX = "chopin_at_";
const REFRESH_PREFIX = "chopin_rt_";
const CODE_PREFIX = "chopin_ac_";
const DEVICE_PREFIX = "chopin_dc_";
const CLIENT_PREFIX = "chopin_ci_";
const CLIENT = /^chopin_ci_([A-Za-z0-9_-]{1,4096})_([A-Za-z0-9_-]{43})$/;
const ACCESS = /^chopin_at_([A-Za-z0-9_-]{1,512})_([A-Za-z0-9_-]{43})$/;
const REFRESH =
	/^chopin_rt_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_([1-9][0-9]{0,8})_([A-Za-z0-9_-]{43})$/;
const CODE = /^chopin_ac_[A-Za-z0-9_-]{43}$/;
const DEVICE = /^chopin_dc_[A-Za-z0-9_-]{43}$/;
/**
 * The letters a user code is made of: consonants only, so no code spells a word, and none that
 * reads as a digit (RFC 8628 section 6.1).
 */
const USER_CODE_LETTERS = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

function base64(value: Uint8Array | Buffer): string {
	return Buffer.from(value).toString("base64url");
}

function key(secret: Uint8Array, context: string): Buffer {
	return Buffer.from(hkdfSync("sha256", secret, "", context, 32));
}

function mac(secret: Buffer, label: string, ...parts: string[]): Buffer {
	return createHmac("sha256", secret).update([label, ...parts].join("\n")).digest();
}

function matches(expected: Buffer, presented: string): boolean {
	let bytes = Buffer.from(presented, "base64url");
	// Only the one canonical spelling of the MAC is accepted.
	return bytes.length === expected.length && base64(bytes) === presented
		&& timingSafeEqual(bytes, expected);
}

/** What an access token says, once its MAC and audience are checked and it hasn't expired. */
export type AccessClaims = { grantId: string; scopes: string[]; expiresAt: Date };

/**
 * What a client registered as: its name, its redirect URIs, and whether it may use the device
 * authorization grant. A device client may have no redirect URIs at all.
 */
export type ClientClaims = { name: string; redirectUris: string[]; issuedAt: Date; device?: true };

/** Whether a bearer is shaped as one of Chopin's OAuth access tokens. */
export function claimsAccessToken(token: string): boolean {
	return token.startsWith(ACCESS_PREFIX);
}

/**
 * Chopin's own OAuth tokens. An access token names its grant, its audience and its expiry, and
 * is signed with a key of its audience alone, so one issued for another resource never verifies.
 * A refresh token is derived from its grant and generation: the same pair always gives the same
 * token, and nothing about it is stored.
 */
export class OAuthTokens {
	readonly #secret: Uint8Array;
	readonly #access = new Map<string, Buffer>();
	readonly #refresh: Buffer;
	readonly #client: Buffer;

	constructor(secret: Uint8Array) {
		this.#secret = secret;
		this.#refresh = key(secret, "chopin:oauth-refresh:v1");
		this.#client = key(secret, "chopin:oauth-client:v1");
	}

	#audience(audience: string): Buffer {
		let found = this.#access.get(audience);
		if (!found) {
			found = key(this.#secret, `chopin:oauth-access:v1:${audience}`);
			this.#access.set(audience, found);
		}
		return found;
	}

	access(
		grantId: string,
		audience: string,
		scopes: readonly string[],
		now: Date,
	): { token: string; expiresAt: Date } {
		let expiresAt = new Date(now.getTime() + ACCESS_TOKEN_MS);
		let payload = base64(Buffer.from(JSON.stringify({
			v: 1,
			g: grantId,
			aud: audience,
			scope: scopes.join(" "),
			exp: Math.floor(expiresAt.getTime() / 1_000),
		})));
		let signature = mac(this.#audience(audience), "chopin:oauth-access:v1", payload);
		// One word, so every mask of `chopin_*_` tokens hides all of it.
		return { token: `${ACCESS_PREFIX}${payload}_${base64(signature)}`, expiresAt };
	}

	/** The grant an access token names, only at `audience`, before it expires. */
	readAccess(token: string, audience: string, now: Date): AccessClaims | undefined {
		let parts = ACCESS.exec(token);
		if (!parts) return undefined;
		let [, payload, signature] = parts as unknown as [string, string, string];
		if (!matches(mac(this.#audience(audience), "chopin:oauth-access:v1", payload), signature)) {
			return undefined;
		}
		let claims: unknown;
		try {
			claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		} catch {
			return undefined;
		}
		if (!claims || typeof claims !== "object") return undefined;
		let { v, g, aud, scope, exp } = claims as Record<string, unknown>;
		if (
			v !== 1 || typeof g !== "string" || aud !== audience || typeof scope !== "string"
			|| typeof exp !== "number"
		) {
			return undefined;
		}
		let expiresAt = new Date(exp * 1_000);
		return expiresAt > now
			? { grantId: g, scopes: scope.split(" ").filter(Boolean), expiresAt }
			: undefined;
	}

	/**
	 * A client ID that carries what the client registered, signed: registering stores nothing, so
	 * anyone may register without filling the database, and a person's approval stores the client.
	 */
	client(claims: ClientClaims): string {
		let payload = base64(Buffer.from(JSON.stringify({
			v: 1,
			// Each registration is its own client, even of the same app at the same second.
			k: base64(crypto.getRandomValues(new Uint8Array(12))),
			n: claims.name,
			r: claims.redirectUris,
			t: Math.floor(claims.issuedAt.getTime() / 1_000),
			...(claims.device ? { d: 1 } : {}),
		})));
		let signature = mac(this.#client, "chopin:oauth-client:v1", payload);
		return `${CLIENT_PREFIX}${payload}_${base64(signature)}`;
	}

	/** What a client ID Chopin issued says; undefined for any other string. */
	readClient(id: string): ClientClaims | undefined {
		let parts = CLIENT.exec(id);
		if (!parts) return undefined;
		let [, payload, signature] = parts as unknown as [string, string, string];
		if (!matches(mac(this.#client, "chopin:oauth-client:v1", payload), signature)) return undefined;
		let claims: unknown;
		try {
			claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		} catch {
			return undefined;
		}
		if (!claims || typeof claims !== "object") return undefined;
		let { v, n, r, t, d } = claims as Record<string, unknown>;
		if (
			v !== 1 || typeof n !== "string" || typeof t !== "number" || !Array.isArray(r)
			|| (d !== undefined && d !== 1) || (r.length === 0 && d !== 1)
			|| r.some(uri => typeof uri !== "string")
		) return undefined;
		return {
			name: n,
			redirectUris: r as string[],
			issuedAt: new Date(t * 1_000),
			...(d === 1 ? { device: true as const } : {}),
		};
	}

	refresh(grantId: string, generation: number): string {
		let signature = mac(this.#refresh, "chopin:oauth-refresh:v1", grantId, String(generation));
		return `${REFRESH_PREFIX}${grantId}_${generation}_${base64(signature)}`;
	}

	/** The grant and generation a refresh token was derived from, when Chopin derived it. */
	readRefresh(token: string): { grantId: string; generation: number } | undefined {
		let parts = REFRESH.exec(token);
		if (!parts) return undefined;
		let [, grantId, generation, signature] = parts as unknown as [string, string, string, string];
		return matches(mac(this.#refresh, "chopin:oauth-refresh:v1", grantId, generation), signature)
			? { grantId, generation: Number(generation) }
			: undefined;
	}
}

/** A new authorization code, and the digest stored in its place. */
export function newCode(): { code: string; hash: Uint8Array } {
	let code = `${CODE_PREFIX}${base64(crypto.getRandomValues(new Uint8Array(32)))}`;
	return { code, hash: codeHash(code) };
}

/** The digest a code is stored as. */
export function codeHash(code: string): Uint8Array {
	return new Uint8Array(createHash("sha256").update(code).digest());
}

export function isCode(value: string): boolean {
	return CODE.test(value);
}

/** A new device code (256 random bits), and the digest stored in its place. */
export function newDeviceCode(): { code: string; hash: Uint8Array } {
	let code = `${DEVICE_PREFIX}${base64(crypto.getRandomValues(new Uint8Array(32)))}`;
	return { code, hash: codeHash(code) };
}

export function isDeviceCode(value: string): boolean {
	return DEVICE.test(value);
}

/**
 * A new user code: eight letters drawn evenly from 20, about 34.5 bits, shown as `BCDF-GHJK`. It
 * is what a person types, so it stays short; the device code is what redeems.
 */
export function newUserCode(): string {
	let letters: string[] = [];
	while (letters.length < USER_CODE_LENGTH) {
		for (let byte of crypto.getRandomValues(new Uint8Array(16))) {
			// 240 is the largest multiple of 20 a byte holds: anything above would favour some letters.
			if (byte < 240 && letters.length < USER_CODE_LENGTH) {
				letters.push(USER_CODE_LETTERS[byte % 20]!);
			}
		}
	}
	return `${letters.slice(0, 4).join("")}-${letters.slice(4).join("")}`;
}

/**
 * A user code as typed, in the one form it is compared in: its letters, uppercased, with the
 * hyphen and any spaces dropped. Undefined when it can't be a user code at all.
 */
export function normalUserCode(typed: string): string | undefined {
	let letters = typed.toUpperCase().replace(/[\s-]/g, "");
	if (letters.length !== USER_CODE_LENGTH) return undefined;
	return [...letters].every(letter => USER_CODE_LETTERS.includes(letter)) ? letters : undefined;
}

export function isChallenge(value: string): boolean {
	return CHALLENGE.test(value);
}

/** Whether `verifier` is a PKCE verifier whose S256 challenge is `challenge` (RFC 7636). */
export function verifies(verifier: string, challenge: string): boolean {
	if (!VERIFIER.test(verifier)) return false;
	let expected = createHash("sha256").update(verifier).digest();
	return matches(expected, challenge);
}
