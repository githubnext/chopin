import { describe, expect, it } from "bun:test";

import { maskedTokens } from "@chopin/protocol/secret-text";
import { isChallenge, isCode, newCode, OAuthTokens, verifies } from "./tokens";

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

	it("makes and reads the very refresh and access tokens an earlier release made, so a deploy ends none of them", () => {
		// Recorded from the release that first issued them: each is derived from the key alone, by
		// the same labels and separators, so a token made before a deploy is read after it.
		let tokens = new OAuthTokens(new Uint8Array(32).fill(7));
		let grant = "6f9619ff-8b86-4011-b42d-00c04fc964ff";
		let refresh =
			"chopin_rt_6f9619ff-8b86-4011-b42d-00c04fc964ff_3_lXTSb4uxD5Cr3sy6Cb-JRkUJ1_lUzXQdc3DfcAYJXRM";
		let access =
			"chopin_at_eyJ2IjoxLCJnIjoiNmY5NjE5ZmYtOGI4Ni00MDExLWI0MmQtMDBjMDRmYzk2NGZmIiwiYXVkIjoiaHR0cHM6Ly9jaG9waW4uZXhhbXBsZS9tY3AiLCJzY29wZSI6ImRvY3VtZW50czpyZWFkIGRvY3VtZW50czp3cml0ZSIsImV4cCI6MTc3MjM2MjgwMH0_uDR1z1fyFcH7Ny3RDaqzeUL4uHjm-TWqI_jx_UDexeY";
		let made = new Date("2026-03-01T10:00:00.000Z");
		expect(tokens.refresh(grant, 3)).toBe(refresh);
		expect(tokens.readRefresh(refresh)).toEqual({ grantId: grant, generation: 3 });
		expect(
			tokens.access(
				grant,
				"https://chopin.example/mcp",
				["documents:read", "documents:write"],
				made,
			)
				.token,
		).toBe(access);
		expect(tokens.readAccess(access, "https://chopin.example/mcp", made)).toEqual({
			grantId: grant,
			scopes: ["documents:read", "documents:write"],
			expiresAt: new Date(made.getTime() + 3_600_000),
		});
	});

	it("reads a client ID an earlier release issued, and issues one of the same form, apart from its random part", () => {
		let tokens = new OAuthTokens(new Uint8Array(32).fill(7));
		let made = new Date("2026-03-01T10:00:00.000Z");
		// Recorded from the release that first issued it. Each ID holds a random part, so an ID
		// issued now can't be the same string; its form is the same.
		let earlier =
			"chopin_ci_eyJ2IjoxLCJrIjoiRUozS1pJZWMtNHhSYnFVZSIsIm4iOiJFeGFtcGxlIGFwcCIsInIiOlsiaHR0cDovLzEyNy4wLjAuMS9jYWxsYmFjayJdLCJ0IjoxNzcyMzU5MjAwfQ_7I7Q7hZ2FOmktTUv-02SjaWmhjGxo991TIfQ5Tfy9KE";
		let claims = {
			name: "Example app",
			redirectUris: ["http://127.0.0.1/callback"],
			issuedAt: made,
		};
		expect(tokens.readClient(earlier)).toEqual(claims);
		let issued = tokens.client(claims);
		// The payload runs from the prefix to the underscore before the 43-character signature.
		let payload = issued.slice("chopin_ci_".length, issued.length - 44);
		let { k, ...fields } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
			k: string;
		};
		expect(fields).toEqual({
			v: 1,
			n: "Example app",
			r: ["http://127.0.0.1/callback"],
			t: 1_772_359_200,
		});
		expect(k).toMatch(/^[A-Za-z0-9_-]{16}$/);
		expect(new OAuthTokens(new Uint8Array(32).fill(7)).readClient(issued)).toEqual(claims);
	});

	it("reads a token, a code, a client ID or a challenge only as the whole value, with nothing before or after it", () => {
		let tokens = new OAuthTokens(new Uint8Array(32).fill(7));
		let refresh = tokens.refresh(GRANT, 1);
		let access = tokens.access(GRANT, "https://chopin.test/mcp", ["documents:read"], NOW).token;
		let client = tokens.client({
			name: "App",
			redirectUris: ["http://127.0.0.1/cb"],
			issuedAt: NOW,
		});
		for (let extra of [(value: string) => `x${value}`, (value: string) => `${value}x`]) {
			expect(tokens.readRefresh(extra(refresh))).toBeUndefined();
			expect(tokens.readAccess(extra(access), "https://chopin.test/mcp", NOW)).toBeUndefined();
			expect(tokens.readClient(extra(client))).toBeUndefined();
			let { code } = newCode();
			expect(isCode(extra(code))).toBe(false);
			expect(isChallenge(extra("c".repeat(43)))).toBe(false);
		}
		expect(isChallenge("c".repeat(43))).toBe(true);
	});
});
