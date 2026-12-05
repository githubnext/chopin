import { describe, expect, it } from "bun:test";

import { maskedTokens } from "@chopin/protocol/secret-text";
import { newCode, OAuthTokens, verifies } from "./tokens";

const NOW = new Date("2026-09-01T09:00:00.000Z");
const GRANT = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("Chopin's OAuth tokens", () => {
	it("verifies an access token only at the audience it was issued for, until it expires", () => {
		let tokens = new OAuthTokens(new Uint8Array(32).fill(1));
		let { token, expiresAt } = tokens.access(
			GRANT,
			"https://chopin.test/mcp",
			["documents:read"],
			NOW,
		);
		expect(expiresAt).toEqual(new Date(NOW.getTime() + 3_600_000));
		expect(tokens.readAccess(token, "https://chopin.test/mcp", NOW)).toEqual({
			grantId: GRANT,
			scopes: ["documents:read"],
			expiresAt,
		});
		expect(tokens.readAccess(token, "https://chopin.test/git", NOW)).toBeUndefined();
		expect(tokens.readAccess(token, "https://chopin.test/mcp", expiresAt)).toBeUndefined();
		let elsewhere = new OAuthTokens(new Uint8Array(32).fill(2));
		expect(elsewhere.readAccess(token, "https://chopin.test/mcp", NOW)).toBeUndefined();
	});

	it("derives the same refresh token from the same grant and generation, and nothing else", () => {
		let tokens = new OAuthTokens(new Uint8Array(32).fill(1));
		let second = tokens.refresh(GRANT, 2);
		expect(tokens.refresh(GRANT, 2)).toBe(second);
		expect(tokens.refresh(GRANT, 3)).not.toBe(second);
		expect(tokens.readRefresh(second)).toEqual({ grantId: GRANT, generation: 2 });
		// Another generation under the same signature is not one Chopin derived.
		expect(tokens.readRefresh(second.replace(`${GRANT}_2_`, `${GRANT}_3_`))).toBeUndefined();
		expect(new OAuthTokens(new Uint8Array(32).fill(2)).readRefresh(second)).toBeUndefined();
	});

	it("reads a refresh token of any generation it derives, and none with a character more", () => {
		let tokens = new OAuthTokens(new Uint8Array(32).fill(1));
		for (let generation of [9, 10, 123_456_789]) {
			expect(tokens.readRefresh(tokens.refresh(GRANT, generation))).toEqual({
				grantId: GRANT,
				generation,
			});
		}
		expect(tokens.readRefresh(`${tokens.refresh(GRANT, 1)}A`)).toBeUndefined();
		let { token } = tokens.access(GRANT, "https://chopin.test/mcp", ["documents:read"], NOW);
		expect(tokens.readAccess(`${token}A`, "https://chopin.test/mcp", NOW)).toBeUndefined();
		expect(tokens.readAccess("chopin_at_x", "https://chopin.test/mcp", NOW)).toBeUndefined();
	});

	it("accepts only the one spelling of a token's signature", () => {
		let tokens = new OAuthTokens(new Uint8Array(32).fill(1));
		let refresh = tokens.refresh(GRANT, 1);
		let last = refresh.at(-1)!;
		// The last base64url character carries two unused bits; another value of them is refused.
		let alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		let sibling = alphabet[alphabet.indexOf(last) ^ 1]!;
		expect(tokens.readRefresh(refresh.slice(0, -1) + sibling)).toBeUndefined();
	});

	it("issues client IDs that carry what was registered, which nobody else can make", () => {
		let tokens = new OAuthTokens(new Uint8Array(32).fill(1));
		let id = tokens.client({
			name: "Atomic",
			redirectUris: ["http://127.0.0.1/callback"],
			issuedAt: NOW,
		});
		expect(tokens.readClient(id)).toEqual({
			name: "Atomic",
			redirectUris: ["http://127.0.0.1/callback"],
			issuedAt: NOW,
		});
		expect(new OAuthTokens(new Uint8Array(32).fill(2)).readClient(id)).toBeUndefined();
		let payload = Buffer.from(
			JSON.stringify({ v: 1, n: "Atomic", r: ["https://evil.example/cb"], t: 1 }),
		)
			.toString("base64url");
		expect(tokens.readClient(`chopin_ci_${payload}_${id.slice(-43)}`)).toBeUndefined();
	});

	it("checks a PKCE verifier against its S256 challenge", async () => {
		let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
		// RFC 7636 appendix B's example.
		expect(verifies(verifier, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")).toBe(true);
		expect(verifies(verifier, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cN")).toBe(false);
		expect(verifies("short", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")).toBe(false);
	});

	it("is masked whole wherever Chopin masks credentials", () => {
		let tokens = new OAuthTokens(new Uint8Array(32).fill(1));
		for (
			let secret of [
				tokens.access(GRANT, "https://chopin.test/mcp", ["documents:read"], NOW).token,
				tokens.refresh(GRANT, 1),
				newCode().code,
			]
		) {
			expect(maskedTokens(`token ${secret} here`)).toBe("token [redacted] here");
		}
	});
});
