import { describe, expect, it, spyOn } from "bun:test";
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
	let algorithms: string[] = [];
	let identities: URL[] = [];
	let fetch = async (input: string | URL | Request, init?: RequestInit) => {
		let url = new URL(String(input));
		if (url.hostname === "169.254.169.254") {
			identities.push(url);
			return Response.json({ access_token: "t", expires_on: "4102444800" });
		}
		let body = JSON.parse(String(init!.body));
		algorithms.push(body.alg);
		let digest = Buffer.from(String(body.value), "base64url");
		digests.push(digest);
		let signature = privateEncrypt(
			{ key: privateKey, padding: constants.RSA_PKCS1_PADDING },
			Buffer.concat([SHA256_DIGEST_INFO, digest]),
		);
		return Response.json({ kid: KEY, value: signature.toString("base64url") });
	};
	return { fetch, digests, algorithms, identities, publicKey };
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
		let { fetch, digests, algorithms, publicKey } = vault();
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
		expect(algorithms).toEqual(["RS256"]);
		expect(JSON.parse(Buffer.from(payload!, "base64url").toString()).iss).toBe("4242");
	});

	it("takes its settings with spaces around them, a blank one as unset, and its identity as AZURE_CLIENT_ID names it", async () => {
		let { fetch, identities } = vault();
		let credentials = appCredentials({
			GITHUB_APP_ID: "4242",
			GITHUB_APP_KEY_VAULT_KEY: `  ${KEY}  `,
			AZURE_CLIENT_ID: "  client-1  ",
		}, { fetch })!;
		await credentials.key.signRs256(new Uint8Array([1]));
		expect(identities.map(url => url.searchParams.get("client_id"))).toEqual(["client-1"]);
		// A blank Key Vault setting is no setting: the key file is the only one set.
		let { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		let pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
		let file = appCredentials({
			GITHUB_APP_ID: "4242",
			GITHUB_APP_KEY_VAULT_KEY: "   ",
			GITHUB_APP_PRIVATE_KEY: pem,
		})!;
		expect(file.key.where).toBe("file");
		expect(() =>
			appCredentials({ GITHUB_APP_ID: "1", GITHUB_APP_KEY_VAULT_KEY: "https://example.com/keys/k" })
		)
			.toThrow(
				"GITHUB_APP_KEY_VAULT_KEY must be a Key Vault key identifier, such as https://<vault>.vault.azure.net/keys/<name>/<version>",
			);
	});

	it("signs again after a failed signature that a newer one already took the place of, and not otherwise", async () => {
		let signs: Array<PromiseWithResolvers<Uint8Array>> = [];
		let key: AppKey = {
			where: "key-vault",
			signRs256: () => {
				let signed = Promise.withResolvers<Uint8Array>();
				signs.push(signed);
				return signed.promise;
			},
		};
		let now = Date.parse("2026-12-05T12:00:00Z");
		let client = new GitHubAppClient({ id: "1", key }, { clock: () => now, log: () => {} });
		let first = client.jwt();
		// The first signature takes so long that the JWT it is for is due again: a second is asked for.
		now += 9 * 60_000;
		let second = client.jwt();
		expect(signs).toHaveLength(2);
		signs[0]!.reject(new Error("Key Vault went away"));
		await first.catch(() => {});
		signs[1]!.resolve(new Uint8Array(256));
		let jwt = await second;
		// Asked again, it takes the newer JWT, and starts no signature of its own.
		let third = client.jwt();
		expect(signs).toHaveLength(2);
		signs[2]?.resolve(new Uint8Array(256));
		expect(await third).toBe(jwt);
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
			expect(new URL(String(input)).origin).toBe("https://api.github.test");
			expect(new URL(String(input)).pathname).toBe("/app");
			return status === 200
				? Response.json({ id, slug: "chopin" })
				: new Response(null, { status, headers });
		};

	it("checks nothing when there is no App, or its key is a file: no signature, no request, no log", async () => {
		let requests = 0;
		let signed = 0;
		let lines: string[] = [];
		let watched = {
			fetch: async () => {
				requests++;
				return Response.json({ id: 4242 });
			},
			api: "https://api.github.test",
			log: (line: string) => lines.push(line),
		};
		await checkAppKey(undefined, watched);
		await checkAppKey({
			id: "4242",
			key: {
				where: "file",
				signRs256: async () => {
					signed++;
					return new Uint8Array(256);
				},
			},
		}, watched);
		expect([requests, signed, lines]).toEqual([0, 0, []]);
	});

	it("says in the server's log, where it is given none of its own, why the key can't be checked now", async () => {
		let logged = spyOn(console, "error").mockImplementation(() => {});
		try {
			await checkAppKey({
				id: "4242",
				key: keyFailing(new KeyVaultError("Azure Key Vault v is busy.", 503, true)),
			});
			expect(logged.mock.calls).toEqual([
				["chopin: the GitHub App's key can't be checked now - Azure Key Vault v is busy."],
			]);
		} finally {
			logged.mockRestore();
		}
	});

	it("stops the start with the fix when Key Vault refuses the key or doesn't have it", async () => {
		let refused = keyFailing(
			new KeyVaultError(
				"Azure Key Vault v refused to sign with key k (HTTP 403). Give it sign.",
				403,
				false,
			),
		);
		let stopped = await failure<Error>(checkAppKey({ id: "4242", key: refused }));
		expect(stopped.message).toBe(
			"GITHUB_APP_KEY_VAULT_KEY can't sign: Azure Key Vault v refused to sign with key k (HTTP 403). Give it sign.",
		);
		// What GitHub's client said is kept, with Key Vault's refusal under it.
		expect(stopped.cause).toBeInstanceOf(GitHubError);
		expect((stopped.cause as Error).cause).toBeInstanceOf(KeyVaultError);
	});

	it("stops the start when GitHub doesn't take the vault's key as this App's", async () => {
		let stopped = await failure<Error>(
			checkAppKey({ id: "4242", key: signing }, {
				fetch: github(401),
				api: "https://api.github.test",
			}),
		);
		expect(stopped.message).toBe(
			"GitHub doesn't take the key GITHUB_APP_KEY_VAULT_KEY names as GitHub App 4242's (HTTP 401). "
				+ "Import one of that App's private keys into the vault, or check GITHUB_APP_ID.",
		);
		expect(stopped.cause).toBeInstanceOf(GitHubError);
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
