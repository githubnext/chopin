import { describe, expect, it } from "bun:test";
import {
	constants,
	createHash,
	generateKeyPairSync,
	KeyObject,
	privateEncrypt,
	verify,
} from "node:crypto";

import { appCredentials } from "../auth/config";
import { KeyVaultError } from "../azure/key-vault";
import { GitHubAppClient } from "./app";
import { checkAppKey, keyVaultAppKey } from "./app-key";
import { GitHubError } from "./client";

import type { AppKey } from "./app-key";

/** What `promise` failed with; a test fails where it didn't fail. */
async function failure<E>(promise: Promise<unknown>): Promise<E> {
	try {
		await promise;
	} catch (error) {
		return error as E;
	}
	throw new Error("expected a failure");
}

const KEY = "https://chopin-prod.vault.azure.net/keys/github-app/0123456789abcdef0123456789abcdef";
const SHA256_DIGEST_INFO = Buffer.from("3031300d060960864801650304020105000420", "hex");

/** A Key Vault holding the App's key, recording every digest it was asked to sign. */
function vault() {
	let { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	let digests: Buffer[] = [];
	let fetch = async (input: string | URL | Request, init?: RequestInit) => {
		let url = new URL(String(input));
		if (url.hostname === "169.254.169.254") {
			return Response.json({ access_token: "t", expires_on: "4102444800" });
		}
		let digest = Buffer.from(String(JSON.parse(String(init!.body)).value), "base64url");
		digests.push(digest);
		let signature = privateEncrypt(
			{ key: privateKey, padding: constants.RSA_PKCS1_PADDING },
			Buffer.concat([SHA256_DIGEST_INFO, digest]),
		);
		return Response.json({ kid: KEY, value: signature.toString("base64url") });
	};
	return { fetch, digests, publicKey };
}

/** Every value reachable from `root`, objects and closures' bound values aside. */
function reachable(root: unknown, seen = new Set<unknown>()): unknown[] {
	if (root === null || typeof root !== "object" || seen.has(root)) return [];
	seen.add(root);
	let found: unknown[] = [root];
	for (let value of Object.values(root)) found.push(value, ...reachable(value, seen));
	return found;
}

describe("the GitHub App's key in Azure Key Vault", () => {
	it("leaves no private key in the server: Key Vault signs only the digest of each JWT", async () => {
		let { fetch, digests, publicKey } = vault();
		let credentials = appCredentials({ GITHUB_APP_ID: "4242", GITHUB_APP_KEY_VAULT_KEY: KEY }, {
			fetch,
		})!;
		expect(credentials.key.where).toBe("key-vault");
		expect(reachable(credentials).some(value => value instanceof KeyObject)).toBe(false);

		let client = new GitHubAppClient(credentials, {
			clock: () => Date.parse("2026-12-05T12:00:00Z"),
		});
		let jwt = await client.jwt();
		let [header, payload, signature] = jwt.split(".");
		let input = Buffer.from(`${header}.${payload}`);
		expect(verify("RSA-SHA256", input, publicKey, Buffer.from(signature!, "base64url"))).toBe(true);
		expect(digests).toEqual([createHash("sha256").update(input).digest()]);
		expect(JSON.parse(Buffer.from(payload!, "base64url").toString()).iss).toBe("4242");
	});

	it("signs one JWT however many ask at once, and reuses it for minutes", async () => {
		let signed = 0;
		let key: AppKey = {
			where: "key-vault",
			signRs256: async () => {
				signed++;
				await Bun.sleep(5);
				return new Uint8Array(256);
			},
		};
		let now = Date.parse("2026-12-05T12:00:00Z");
		let client = new GitHubAppClient({ id: "1", key }, { clock: () => now });
		let jwts = await Promise.all([client.jwt(), client.jwt(), client.jwt()]);
		expect(new Set(jwts).size).toBe(1);
		expect(signed).toBe(1);
		now += 7 * 60_000;
		await client.jwt();
		expect(signed).toBe(1);
		now += 2 * 60_000;
		await client.jwt();
		expect(signed).toBe(2);
	});

	it("answers as GitHub being unavailable while the key can't sign, says why once a minute, and tries again next time", async () => {
		let lines: string[] = [];
		let failing = true;
		let key: AppKey = {
			where: "key-vault",
			signRs256: async () => {
				if (failing) {
					throw new KeyVaultError(
						"Azure Key Vault v refused (HTTP 403). Give it sign.",
						403,
						false,
					);
				}
				return new Uint8Array(256);
			},
		};
		let now = Date.parse("2026-12-05T12:00:00Z");
		let client = new GitHubAppClient({ id: "1", key }, {
			clock: () => now,
			log: line => lines.push(line),
		});
		for (let attempt = 0; attempt < 3; attempt++) {
			let error = await failure<GitHubError>(client.jwt());
			expect(error).toBeInstanceOf(GitHubError);
			expect(error.status).toBe(502);
			expect(error.message).toBe("Chopin can't act as its GitHub App right now");
		}
		expect(lines).toEqual([
			"chopin: could not sign the GitHub App's token - Azure Key Vault v refused (HTTP 403). Give it sign.",
		]);
		now += 60_000;
		await client.jwt().catch(() => {});
		expect(lines).toHaveLength(2);
		failing = false;
		expect(await client.jwt()).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
	});
});

describe("the key check as the server starts", () => {
	let keyFailing = (error: Error): AppKey =>
		keyVaultAppKey({
			sign: async () => {
				throw error;
			},
		});
	let signatures = 0;
	let signing: AppKey = {
		where: "key-vault",
		signRs256: async () => {
			signatures++;
			return new Uint8Array(256);
		},
	};
	/** GitHub answering `GET /app` with `status` and, for a 200, App `id`. */
	let github =
		(status: number, id = 4242, headers: Record<string, string> = {}) =>
		async (input: string | URL | Request) => {
			expect(new URL(String(input)).pathname).toBe("/app");
			return status === 200
				? Response.json({ id, slug: "chopin" })
				: new Response(null, { status, headers });
		};

	it("stops the start with the fix when Key Vault refuses the key or doesn't have it", async () => {
		let refused = keyFailing(
			new KeyVaultError(
				"Azure Key Vault v refused to sign with key k (HTTP 403). Give it sign.",
				403,
				false,
			),
		);
		await expect(checkAppKey({ id: "4242", key: refused })).rejects.toThrow(
			"GITHUB_APP_KEY_VAULT_KEY can't sign: Azure Key Vault v refused to sign with key k (HTTP 403). Give it sign.",
		);
	});

	it("stops the start when GitHub doesn't take the vault's key as this App's", async () => {
		await expect(
			checkAppKey({ id: "4242", key: signing }, {
				fetch: github(401),
				api: "https://api.github.test",
			}),
		).rejects.toThrow(
			"GitHub doesn't take the key GITHUB_APP_KEY_VAULT_KEY names as GitHub App 4242's (HTTP 401). "
				+ "Import one of that App's private keys into the vault, or check GITHUB_APP_ID.",
		);
		await expect(
			checkAppKey({ id: "4242", key: signing }, {
				fetch: github(200, 77),
				api: "https://api.github.test",
			}),
		).rejects.toThrow(
			"GITHUB_APP_KEY_VAULT_KEY's key signs as GitHub App 77, not GITHUB_APP_ID 4242.",
		);
	});

	it("starts when GitHub takes the key as this App's, having asked the vault to sign once", async () => {
		let lines: string[] = [];
		signatures = 0;
		await checkAppKey({ id: "4242", key: signing }, {
			fetch: github(200),
			api: "https://api.github.test",
			log: line => lines.push(line),
		});
		expect(lines).toEqual([]);
		expect(signatures).toBe(1);
	});

	it("tells GitHub's rate limit from a refusal of the key", async () => {
		let lines: string[] = [];
		for (
			let headers of [{ "x-ratelimit-remaining": "0" }, { "retry-after": "60" }] as Record<
				string,
				string
			>[]
		) {
			await checkAppKey({ id: "4242", key: signing }, {
				fetch: github(403, 4242, headers),
				api: "https://api.github.test",
				log: line => lines.push(line),
			});
		}
		expect(lines).toEqual([
			"chopin: GitHub can't confirm the GitHub App's key now - GitHub API rejected the request",
			"chopin: GitHub can't confirm the GitHub App's key now - GitHub API rejected the request",
		]);
		await expect(
			checkAppKey({ id: "4242", key: signing }, {
				fetch: github(403, 4242, { "x-ratelimit-remaining": "4999" }),
				api: "https://api.github.test",
			}),
		).rejects.toThrow(
			"GitHub doesn't take the key GITHUB_APP_KEY_VAULT_KEY names as GitHub App 4242's (HTTP 403).",
		);
	});

	it("starts anyway, saying so, when Key Vault or GitHub is busy or unreachable", async () => {
		let lines: string[] = [];
		await checkAppKey(
			{
				id: "4242",
				key: keyFailing(
					new KeyVaultError(
						"Chopin can't reach Azure Key Vault v to sign with key k.",
						undefined,
						true,
					),
				),
			},
			{ log: line => lines.push(line) },
		);
		await checkAppKey({ id: "4242", key: signing }, {
			fetch: github(503),
			api: "https://api.github.test",
			log: line => lines.push(line),
		});
		expect(lines).toEqual([
			"chopin: the GitHub App's key can't be checked now - Chopin can't reach Azure Key Vault v to sign with key k.",
			"chopin: GitHub can't confirm the GitHub App's key now - GitHub API rejected the request",
		]);
	});

	it("checks nothing for a key file, which was read as the server loaded its settings", async () => {
		let signed = false;
		await checkAppKey({
			id: "4242",
			key: {
				where: "file",
				signRs256: async () => {
					signed = true;
					return new Uint8Array();
				},
			},
		});
		expect(signed).toBe(false);
	});
});
