import { describe, expect, it } from "bun:test";
import { constants, createHash, generateKeyPairSync, privateEncrypt } from "node:crypto";

import { KeyVaultError, KeyVaultKey, keyVaultKeyId, managedIdentityToken } from "./key-vault";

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

/** What a SHA-256 RSASSA-PKCS1-v1_5 signature puts before the digest (RFC 8017, 9.2). */
const SHA256_DIGEST_INFO = Buffer.from("3031300d060960864801650304020105000420", "hex");

type Asked = {
	url: URL;
	method: string;
	headers: Headers;
	body?: Record<string, unknown>;
	init?: RequestInit;
};

/**
 * A Key Vault that holds one RSA key and signs digests with it, answering `status` instead where a
 * test sets it, and an identity endpoint that hands out `token`.
 */
function vault(options: { statuses?: number[]; token?: string } = {}) {
	let { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	let asked: Asked[] = [];
	let statuses = [...(options.statuses ?? [])];
	let fetch = async (input: string | URL | Request, init?: RequestInit) => {
		let url = new URL(String(input));
		let body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
		asked.push({
			url,
			method: init?.method ?? "GET",
			headers: new Headers(init?.headers),
			...(body ? { body } : {}),
			...(init ? { init } : {}),
		});
		if (url.hostname === "169.254.169.254") {
			return Response.json({
				access_token: options.token ?? "vault-token",
				expires_on: String(Math.floor(Date.now() / 1000) + 3600),
			});
		}
		let status = statuses.shift();
		if (status && status !== 200) {
			return Response.json({ error: { code: "Forbidden", message: "denied" } }, { status });
		}
		let digest = Buffer.from(String(body!.value), "base64url");
		let signature = privateEncrypt(
			{ key: privateKey, padding: constants.RSA_PKCS1_PADDING },
			Buffer.concat([SHA256_DIGEST_INFO, digest]),
		);
		return Response.json({ kid: KEY, value: signature.toString("base64url") });
	};
	return { fetch, asked, publicKey };
}

describe("a Key Vault key identifier", () => {
	it("names a vault, a key and maybe a version, in each Azure cloud", () => {
		expect(keyVaultKeyId(`${KEY}/`, "SETTING")).toEqual({
			url: KEY,
			host: "chopin-prod.vault.azure.net",
			name: "github-app",
			version: "0123456789abcdef0123456789abcdef",
			resource: "https://vault.azure.net",
		});
		expect(keyVaultKeyId("https://v.vault.azure.cn/keys/k", "SETTING")).toEqual({
			url: "https://v.vault.azure.cn/keys/k",
			host: "v.vault.azure.cn",
			name: "k",
			resource: "https://vault.azure.cn",
		});
		expect(keyVaultKeyId("https://h.managedhsm.azure.net/keys/k", "SETTING").resource).toBe(
			"https://managedhsm.azure.net",
		);
	});

	it("refuses anything else, naming the setting and the form it takes", () => {
		for (
			let value of [
				"not a url",
				"http://chopin.vault.azure.net/keys/k",
				"https://chopin.vault.azure.net.example.com/keys/k",
				"https://example.com/keys/k",
				"https://chopin.vault.azure.net/secrets/k",
				"https://chopin.vault.azure.net/keys/k/not-a-version",
				"https://chopin.vault.azure.net/keys/k?api-version=1",
				"https://chopin.vault.azure.net:8443/keys/k",
				"https://user@chopin.vault.azure.net/keys/k",
			]
		) {
			expect(() => keyVaultKeyId(value, "GITHUB_APP_KEY_VAULT_KEY")).toThrow(
				"GITHUB_APP_KEY_VAULT_KEY must be a Key Vault key identifier, such as https://<vault>.vault.azure.net/keys/<name>/<version>",
			);
		}
	});
});

describe("the server's managed identity", () => {
	it("asks a VM's metadata service for a token for the vault, once however many ask at once", async () => {
		let { fetch, asked } = vault();
		let token = managedIdentityToken({ env: {}, fetch, clientId: "client-1" });
		let tokens = await Promise.all([
			token("https://vault.azure.net"),
			token("https://vault.azure.net"),
		]);
		expect(tokens).toEqual(["vault-token", "vault-token"]);
		expect(asked).toHaveLength(1);
		expect(asked[0]!.url.searchParams.get("resource")).toBe("https://vault.azure.net");
		expect(asked[0]!.url.searchParams.get("client_id")).toBe("client-1");
		expect(asked[0]!.headers.get("metadata")).toBe("true");
		expect((asked[0]!.init as { proxy?: unknown }).proxy).toBe(false);
		await token("https://vault.azure.net");
		expect(asked).toHaveLength(1);
	});

	it("uses App Service's or Container Apps' identity endpoint where the host sets one", async () => {
		let asked: Asked[] = [];
		let token = managedIdentityToken({
			env: {
				IDENTITY_ENDPOINT: "http://localhost:42356/msi/token",
				IDENTITY_HEADER: "secret-header",
			},
			fetch: async (input, init) => {
				asked.push({
					url: new URL(String(input)),
					method: "GET",
					headers: new Headers(init?.headers),
					...(init ? { init } : {}),
				});
				return Response.json({ access_token: "app-token", expires_on: "4102444800" });
			},
		});
		expect(await token("https://vault.azure.net")).toBe("app-token");
		expect(asked[0]!.url.origin + asked[0]!.url.pathname).toBe("http://localhost:42356/msi/token");
		expect(asked[0]!.url.searchParams.get("api-version")).toBe("2019-08-01");
		expect(asked[0]!.headers.get("x-identity-header")).toBe("secret-header");
		expect((asked[0]!.init as { proxy?: unknown }).proxy).toBe(false);
	});

	it("asks again for a token five minutes before it expires, and after a failure", async () => {
		let now = Date.parse("2026-12-05T12:00:00Z");
		let answers: Response[] = [
			new Response("down", { status: 503 }),
			Response.json({ access_token: "first", expires_on: String(now / 1000 + 600) }),
			Response.json({ access_token: "second", expires_on: String(now / 1000 + 3600) }),
		];
		let token = managedIdentityToken({
			env: {},
			clock: () => now,
			fetch: async () => answers.shift()!,
		});
		let failed = await failure<KeyVaultError>(token("https://vault.azure.net"));
		expect(failed).toBeInstanceOf(KeyVaultError);
		expect((failed as KeyVaultError).transient).toBe(true);
		expect((failed as KeyVaultError).message).toContain("Assign a managed identity to this host");
		expect(await token("https://vault.azure.net")).toBe("first");
		now += 4 * 60_000;
		expect(await token("https://vault.azure.net")).toBe("first");
		now += 2 * 60_000;
		expect(await token("https://vault.azure.net")).toBe("second");
	});
});

describe("a key in Key Vault", () => {
	it("signs a digest through Key Vault's sign operation, with the identity's token", async () => {
		let { fetch, asked } = vault();
		let key = new KeyVaultKey(
			keyVaultKeyId(KEY, "SETTING"),
			managedIdentityToken({ env: {}, fetch }),
			{ fetch },
		);
		let digest = new Uint8Array(createHash("sha256").update("payload").digest());
		let signed = await key.sign("RS256", digest);
		expect(signed.keyId).toBe(KEY);
		let call = asked.find(entry => entry.url.hostname.endsWith(".vault.azure.net"))!;
		expect(call.method).toBe("POST");
		expect(`${call.url.origin}${call.url.pathname}`).toBe(`${KEY}/sign`);
		expect(call.url.searchParams.get("api-version")).toBe("7.4");
		expect(call.headers.get("authorization")).toBe("Bearer vault-token");
		expect(call.body).toEqual({ alg: "RS256", value: Buffer.from(digest).toString("base64url") });
	});

	it("tries twice more when Key Vault is busy or down, and never when it refuses", async () => {
		let busy = vault({ statuses: [429, 503] });
		let waits: number[] = [];
		let key = new KeyVaultKey(keyVaultKeyId(KEY, "SETTING"), async () => "t", {
			fetch: busy.fetch,
			wait: async ms => void waits.push(ms),
		});
		await key.sign("RS256", new Uint8Array(32));
		expect(waits).toHaveLength(2);

		let refused = vault({ statuses: [403] });
		let refusing = new KeyVaultKey(keyVaultKeyId(KEY, "SETTING"), async () => "secret-token", {
			fetch: refused.fetch,
			wait: async () => {
				throw new Error("waited on a refusal");
			},
		});
		let error = await failure<KeyVaultError>(refusing.sign("RS256", new Uint8Array(32)));
		expect(error).toBeInstanceOf(KeyVaultError);
		expect(error.status).toBe(403);
		expect(error.transient).toBe(false);
		expect(error.message).toBe(
			"Azure Key Vault chopin-prod.vault.azure.net refused to sign with key github-app (HTTP 403, Forbidden). "
				+ "Give the server's managed identity the sign permission on that key, and nothing more: a custom role "
				+ "with Microsoft.KeyVault/vaults/keys/sign/action, or an access policy granting only sign.",
		);
		expect(error.message).not.toContain("secret-token");
	});

	it("names Key Vault's own cause of a refusal, and the fix that matches it", async () => {
		let refusing = (error: Record<string, unknown>) =>
			new KeyVaultKey(keyVaultKeyId(KEY, "SETTING"), async () => "t", {
				fetch: async () => Response.json({ error }, { status: 403 }),
				wait: async () => {},
			});
		let firewall = await failure<KeyVaultError>(
			refusing({
				code: "Forbidden",
				message: "Client address is not authorized",
				innererror: { code: "ForbiddenByFirewall" },
			}).sign("RS256", new Uint8Array(32)),
		);
		expect(firewall.message).toBe(
			"Azure Key Vault chopin-prod.vault.azure.net refused to sign with key github-app (HTTP 403, Forbidden, ForbiddenByFirewall). "
				+ "Allow the server's network or outbound address in the vault's Networking settings, or reach the vault through a private endpoint.",
		);
		let disabled = await failure<KeyVaultError>(
			refusing({ code: "Forbidden", message: "Operation sign is not allowed on a disabled key." })
				.sign("RS256", new Uint8Array(32)),
		);
		expect(disabled.message).toBe(
			"Azure Key Vault chopin-prod.vault.azure.net refused to sign with key github-app (HTTP 403, Forbidden, key disabled). "
				+ "Enable that key version in the vault.",
		);
		let policy = await failure<KeyVaultError>(
			refusing({ code: "Forbidden", message: "denied", innererror: { code: "ForbiddenByPolicy" } })
				.sign("RS256", new Uint8Array(32)),
		);
		expect(policy.message).toContain(
			"(HTTP 403, Forbidden, ForbiddenByPolicy). Give the server's managed identity the sign permission",
		);
	});

	it("unwraps only with a version of its own key in its own vault, whatever storage names", async () => {
		let { fetch, asked } = vault();
		let key = new KeyVaultKey(
			keyVaultKeyId("https://chopin-prod.vault.azure.net/keys/github-app", "S"),
			async () => "t",
			{
				fetch,
			},
		);
		for (
			let elsewhere of [
				"https://attacker.example.com/keys/github-app/0123456789abcdef0123456789abcdef",
				"https://other.vault.azure.net/keys/github-app/0123456789abcdef0123456789abcdef",
				"https://chopin-prod.vault.azure.net/keys/other/0123456789abcdef0123456789abcdef",
				"https://chopin-prod.vault.azure.net/keys/github-app",
			]
		) {
			let error = await failure<KeyVaultError>(
				key.unwrap("RSA-OAEP-256", new Uint8Array(256), elsewhere),
			);
			expect(error).toBeInstanceOf(KeyVaultError);
			expect(error.message).toContain("names a key other than github-app");
		}
		expect(asked).toHaveLength(0);
	});
});

/** A 200 whose body stops after `prefix`, as when the connection drops midway. */
function cutOff(prefix: string): Response {
	return new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(prefix));
				controller.error(new Error("connection reset"));
			},
		}),
		{ status: 200 },
	);
}

describe("an answer cut off midway", () => {
	it("from the identity endpoint is a passing failure, not a refusal", async () => {
		let token = managedIdentityToken({ env: {}, fetch: async () => cutOff('{"access_tok') });
		let error = await failure<KeyVaultError>(token("https://vault.azure.net"));
		expect(error).toBeInstanceOf(KeyVaultError);
		expect(error.transient).toBe(true);
		expect(error.message).toBe(
			"This host's managed identity endpoint stopped answering midway, so Chopin can't use Azure Key Vault yet.",
		);
	});

	it("from Key Vault is a passing failure, tried again, and a whole answer that isn't one is final", async () => {
		let answers = [cutOff('{"kid":"'), cutOff("{"), cutOff('{"value')];
		let waits = 0;
		let key = new KeyVaultKey(keyVaultKeyId(KEY, "SETTING"), async () => "t", {
			fetch: async () => answers.shift()!,
			wait: async () => void waits++,
		});
		let error = await failure<KeyVaultError>(key.sign("RS256", new Uint8Array(32)));
		expect(error.transient).toBe(true);
		expect(waits).toBe(2);
		expect(error.message).toBe(
			"Azure Key Vault chopin-prod.vault.azure.net stopped answering midway when asked to sign with key github-app.",
		);

		let whole = new KeyVaultKey(keyVaultKeyId(KEY, "SETTING"), async () => "t", {
			fetch: async () => new Response("not json", { status: 200 }),
			wait: async () => {
				throw new Error("waited on a final answer");
			},
		});
		let final = await failure<KeyVaultError>(whole.sign("RS256", new Uint8Array(32)));
		expect(final.transient).toBe(false);
		expect(final.message).toContain("gave an answer Chopin can't read");
	});
});
