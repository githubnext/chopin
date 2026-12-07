import { describe, expect, it, spyOn } from "bun:test";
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

	it("asks again five minutes before a token expires when the wall clock is set back an hour, or across a suspend, which only the wall clock counts", async () => {
		for (let how of ["set back", "suspend"] as const) {
			let wall = Date.parse("2026-12-05T12:00:00Z");
			let steady = 0;
			let answers = [
				Response.json({ access_token: "first", expires_on: String(wall / 1000 + 600) }),
				Response.json({ access_token: "second", expires_on: String(wall / 1000 + 3600) }),
			];
			let token = managedIdentityToken({
				env: {},
				clock: () => wall,
				monotonic: () => steady,
				fetch: async () => answers.shift()!,
			});
			let pass = (ms: number) => {
				wall += ms;
				if (how === "set back") steady += ms;
			};
			expect(await token("https://vault.azure.net")).toBe("first");
			if (how === "set back") wall -= 60 * 60_000;
			pass(5 * 60_000 - 1);
			expect([how, await token("https://vault.azure.net")]).toEqual([how, "first"]);
			pass(1);
			expect([how, await token("https://vault.azure.net")]).toEqual([how, "second"]);
		}
	});

	it("counts a token's time from one reading of the wall clock, so a step just after it can't stretch the token's keeping", async () => {
		let asked = Date.parse("2026-12-05T12:00:00Z");
		let steady = 0;
		let reads = 0;
		let answers = [
			Response.json({ access_token: "first", expires_on: String(asked / 1000 + 600) }),
			Response.json({ access_token: "second", expires_on: String(asked / 1000 + 3600) }),
		];
		let token = managedIdentityToken({
			env: {},
			// Set back an hour right after its first reading, then running on.
			clock: () => reads++ === 0 ? asked : asked - 60 * 60_000 + steady,
			monotonic: () => steady,
			fetch: async () => answers.shift()!,
		});
		expect(await token("https://vault.azure.net")).toBe("first");
		steady = 5 * 60_000 - 1;
		expect(await token("https://vault.azure.net")).toBe("first");
		steady = 5 * 60_000;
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

const SHORT = "https://chopin-prod.vault.azure.net/keys/github-app";

/** `answer` standing in for the platform's own fetch. */
const platform = (answer: () => Promise<Response>) => answer as unknown as typeof fetch;

describe("a Key Vault key identifier, read strictly", () => {
	it("takes one with spaces around it or trailing slashes, and the US government cloud's vaults", () => {
		expect(keyVaultKeyId(`  ${KEY}  `, "SETTING").url).toBe(KEY);
		// Pasted from a page: spaces a URL itself doesn't take.
		expect(keyVaultKeyId(`\u00a0${KEY}\u2003`, "SETTING").url).toBe(KEY);
		expect(keyVaultKeyId(`${KEY}///`, "SETTING").url).toBe(KEY);
		expect(keyVaultKeyId("https://v.vault.usgovcloudapi.net/keys/k", "SETTING")).toEqual({
			url: "https://v.vault.usgovcloudapi.net/keys/k",
			host: "v.vault.usgovcloudapi.net",
			name: "k",
			resource: "https://vault.usgovcloudapi.net",
		});
	});

	it("refuses one with no key name, a path past the version, or a name or version with anything around it", () => {
		for (
			let value of [
				"https://chopin.vault.azure.net/keys",
				`${KEY}/extra`,
				"https://chopin.vault.azure.net/keys/key_name",
				"https://chopin.vault.azure.net/keys/_key",
				`https://chopin.vault.azure.net/keys/${"k".repeat(128)}`,
				"https://chopin.vault.azure.net/keys/k/x0123456789abcdef0123456789abcdef",
				"https://chopin.vault.azure.net/keys/k/0123456789abcdef0123456789abcdefx",
			]
		) {
			expect(() => keyVaultKeyId(value, "SETTING"), value).toThrow(
				"SETTING must be a Key Vault key identifier",
			);
		}
		expect(keyVaultKeyId(`https://chopin.vault.azure.net/keys/${"k".repeat(127)}`, "S").name)
			.toHaveLength(127);
	});
});

/** What `asked` a managed-identity token with, and the token: `answer` is the endpoint's reply. */
function identity(answer: () => Response | Promise<Response>) {
	let asked: Asked[] = [];
	let fetch = async (input: string | URL | Request, init?: RequestInit) => {
		asked.push({
			url: new URL(String(input)),
			method: "GET",
			headers: new Headers(init?.headers),
			...(init ? { init } : {}),
		});
		return await answer();
	};
	return { asked, fetch };
}

describe("the server's managed identity, asked strictly", () => {
	it("asks a VM's metadata service, with no identity named, where the host sets only half of App Service's endpoint", async () => {
		for (
			let env of [
				{ IDENTITY_ENDPOINT: "http://localhost:42356/msi/token" },
				{ IDENTITY_HEADER: "secret-header" },
			]
		) {
			let { asked, fetch } = identity(() =>
				Response.json({ access_token: "vm-token", expires_on: "4102444800" })
			);
			let token = managedIdentityToken({ env, fetch });
			expect(await token("https://vault.azure.net")).toBe("vm-token");
			let url = asked[0]!.url;
			expect(url.origin + url.pathname).toBe(
				"http://169.254.169.254/metadata/identity/oauth2/token",
			);
			expect(url.searchParams.get("api-version")).toBe("2018-02-01");
			expect(url.searchParams.has("client_id")).toBe(false);
			expect(asked[0]!.headers.get("metadata")).toBe("true");
			expect(asked[0]!.headers.has("x-identity-header")).toBe(false);
			expect(asked[0]!.init?.redirect).toBe("error");
		}
	});

	it("uses the platform's fetch where it is given none", async () => {
		let fetched = spyOn(globalThis, "fetch").mockImplementation(
			platform(async () =>
				Response.json({ access_token: "platform-token", expires_on: "4102444800" })
			),
		);
		try {
			expect(await managedIdentityToken({ env: {} })("https://vault.azure.net"))
				.toBe("platform-token");
			expect(fetched).toHaveBeenCalledTimes(1);
		} finally {
			fetched.mockRestore();
		}
	});

	it("gives no token, and says why, for an answer that isn't a whole token with its expiry", async () => {
		let answers: Array<[Response, boolean]> = [
			[Response.json({ access_token: "t", expires_on: "4102444800" }, { status: 500 }), true],
			[Response.json({ access_token: 42, expires_on: "4102444800" }), false],
			[Response.json({ access_token: "", expires_on: "4102444800" }), false],
			[Response.json({ access_token: "t", expires_on: "never" }), false],
			[Response.json({ access_token: "t" }), false],
			[Response.json(["t"]), false],
			[Response.json("t"), false],
			[new Response("null"), false],
		];
		for (let [answer, transient] of answers) {
			let status = answer.status;
			let token = managedIdentityToken({ env: {}, fetch: async () => answer.clone() });
			let error = await failure<KeyVaultError>(token("https://vault.azure.net"));
			expect(error).toBeInstanceOf(KeyVaultError);
			expect(error.name).toBe("KeyVaultError");
			expect(error.transient, String(status)).toBe(transient);
			expect(error.message).toBe(
				`The host's managed identity endpoint gave no token for Key Vault (HTTP ${status}). `
					+ "Assign a managed identity to this host, or name a user-assigned one with AZURE_CLIENT_ID.",
			);
		}
		let named = managedIdentityToken({
			env: {},
			clientId: "client-1",
			fetch: async () => new Response("{}", { status: 400 }),
		});
		expect((await failure<KeyVaultError>(named("https://vault.azure.net"))).message).toBe(
			"The host's managed identity endpoint gave no token for Key Vault (HTTP 400). "
				+ "Check that the user-assigned identity AZURE_CLIENT_ID names is assigned to this host.",
		);
	});

	it("is a passing failure, saying how to fix it, when the endpoint can't be reached", async () => {
		let token = managedIdentityToken({
			env: {},
			fetch: async () => {
				throw new TypeError("fetch failed");
			},
		});
		let error = await failure<KeyVaultError>(token("https://vault.azure.net"));
		expect([error.transient, error.status]).toEqual([true, undefined]);
		expect(error.message).toBe(
			"Chopin can't reach this host's managed identity endpoint, so it can't use Azure Key Vault. "
				+ "Run Chopin on an Azure host with a managed identity assigned.",
		);
	});

	it("asks for a new token from the moment five minutes before the old one expires", async () => {
		let now = Date.parse("2026-12-05T12:00:00Z");
		let answers = [
			Response.json({ access_token: "first", expires_on: String(now / 1000 + 600) }),
			Response.json({ access_token: "second", expires_on: String(now / 1000 + 3600) }),
		];
		let token = managedIdentityToken({
			env: {},
			clock: () => now,
			fetch: async () => answers.shift()!,
		});
		expect(await token("https://vault.azure.net")).toBe("first");
		now += 5 * 60_000 - 1;
		expect(await token("https://vault.azure.net")).toBe("first");
		now += 1;
		expect(await token("https://vault.azure.net")).toBe("second");
	});
});

/**
 * A key of a Key Vault whose every answer `answer` gives, recording what it was asked; it waits
 * nothing between attempts, and says how long it would have.
 */
function keyAnswering(
	answer: (asked: Asked) => Response | Promise<Response>,
	id = KEY,
) {
	let asked: Asked[] = [];
	let waits: number[] = [];
	let key = new KeyVaultKey(keyVaultKeyId(id, "SETTING"), async () => "vault-token", {
		fetch: async (input, init) => {
			let entry: Asked = {
				url: new URL(String(input)),
				method: init?.method ?? "GET",
				headers: new Headers(init?.headers),
				...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
				...(init ? { init } : {}),
			};
			asked.push(entry);
			return await answer(entry);
		},
		wait: async ms => void waits.push(ms),
	});
	return { key, asked, waits };
}

const VERSION = "fedcba9876543210fedcba9876543210";

describe("a key in Key Vault, used strictly", () => {
	it("wraps and unwraps a key through its own operations, and unwraps only at the version it is told", async () => {
		// Key Vault answers bytes of its own, unlike anything it was sent.
		let { key, asked } = keyAnswering(
			entry =>
				Response.json({
					kid: `${SHORT}/${VERSION}`,
					value: entry.url.pathname.endsWith("/wrapkey") ? "CQkJ" : "CAg",
				}),
			SHORT,
		);
		let wrapped = await key.wrap("RSA-OAEP-256", new Uint8Array([1, 2, 3]));
		expect(wrapped).toEqual({ keyId: `${SHORT}/${VERSION}`, value: new Uint8Array([9, 9, 9]) });
		let unwrapped = await key.unwrap("RSA-OAEP-256", new Uint8Array([4, 5]), `${SHORT}/${VERSION}`);
		expect(unwrapped.value).toEqual(new Uint8Array([8, 8]));
		expect(asked.map(entry => `${entry.method} ${entry.url.origin}${entry.url.pathname}`)).toEqual([
			`POST ${SHORT}/wrapkey`,
			`POST ${SHORT}/${VERSION}/unwrapkey`,
		]);
		expect(asked.map(entry => entry.body)).toEqual([
			{ alg: "RSA-OAEP-256", value: Buffer.from([1, 2, 3]).toString("base64url") },
			{ alg: "RSA-OAEP-256", value: Buffer.from([4, 5]).toString("base64url") },
		]);
		for (let entry of asked) {
			expect(entry.headers.get("content-type")).toBe("application/json");
			expect(entry.init?.redirect).toBe("error");
		}
	});

	it("refuses for good, sending nothing, to unwrap with another vault's or key's version, or an identifier it can't read", async () => {
		let { key, asked } = keyAnswering(() => Response.json({}), SHORT);
		for (
			let elsewhere of [`https://other.vault.azure.net/keys/github-app/${VERSION}`, "not a key"]
		) {
			let error = await failure<KeyVaultError>(
				key.unwrap("RSA-OAEP-256", new Uint8Array(1), elsewhere),
			);
			expect([error.transient, error.status]).toEqual([false, undefined]);
			expect(error.message).toBe(
				"A stored key names a key other than github-app in chopin-prod.vault.azure.net, so Chopin won't unwrap it.",
			);
		}
		expect(asked).toHaveLength(0);
	});

	it("waits longer before each try again, from a fifth of a second give or take half of it", async () => {
		for (
			let [drawn, expected] of [[0, [100, 200]], [0.5, [200, 400]], [0.75, [250, 500]]] as const
		) {
			let random = spyOn(Math, "random").mockReturnValue(drawn);
			try {
				let { key, waits } = keyAnswering(() => new Response("{}", { status: 503 }));
				await failure(key.sign("RS256", new Uint8Array(32)));
				expect({ drawn, waits }).toEqual({ drawn, waits: [...expected] });
			} finally {
				random.mockRestore();
			}
		}
	});

	it("waits by the clock where it is given no wait, and asks with the platform's fetch where it is given none", async () => {
		let answers = [new Response("{}", { status: 503 }), Response.json({ kid: KEY, value: "AQ" })];
		let fetched = spyOn(globalThis, "fetch").mockImplementation(
			platform(async () => answers.shift()!),
		);
		let random = spyOn(Math, "random").mockReturnValue(0.5);
		try {
			let key = new KeyVaultKey(keyVaultKeyId(KEY, "SETTING"), async () => "t");
			let started = performance.now();
			expect((await key.sign("RS256", new Uint8Array(32))).value).toEqual(new Uint8Array([1]));
			expect(performance.now() - started).toBeGreaterThanOrEqual(190);
			expect(fetched).toHaveBeenCalledTimes(2);
		} finally {
			fetched.mockRestore();
			random.mockRestore();
		}
	});

	it("is a passing failure, tried three times, when Key Vault can't be reached", async () => {
		let { key, asked } = keyAnswering(() => {
			throw new TypeError("fetch failed");
		});
		let error = await failure<KeyVaultError>(key.wrap("RSA-OAEP-256", new Uint8Array(1)));
		expect(asked).toHaveLength(3);
		expect([error.transient, error.status]).toEqual([true, undefined]);
		expect(error.message).toBe(
			"Chopin can't reach Azure Key Vault chopin-prod.vault.azure.net to wrap a key with key github-app.",
		);
	});

	it("refuses an answer that isn't a key identifier and a value, and never takes it as one", async () => {
		for (
			let body of [
				{ value: "AQ" },
				{ kid: 42, value: "AQ" },
				{ kid: KEY, value: 42 },
				{ kid: KEY, value: "" },
				{ kid: KEY },
				// A whole answer that is a word, not an object, whatever the word.
				"interrupted",
				["AQ"],
				null,
			]
		) {
			let { key } = keyAnswering(() => Response.json(body));
			let error = await failure<KeyVaultError>(key.sign("RS256", new Uint8Array(32)));
			expect(error.transient, JSON.stringify(body)).toBe(false);
			expect(error.message).toBe(
				"Azure Key Vault chopin-prod.vault.azure.net gave an answer Chopin can't read when asked to sign with key github-app.",
			);
		}
	});

	it("says what Key Vault refused and what fixes it, for each operation and each kind of refusal", async () => {
		let host = "Azure Key Vault chopin-prod.vault.azure.net";
		let cases: Array<[
			"sign" | "wrap" | "unwrap",
			number,
			unknown,
			string,
		]> = [
			[
				"wrap",
				403,
				{ error: { code: "Forbidden" } },
				`${host} refused to wrap a key with key github-app (HTTP 403, Forbidden). Give the server's managed identity the wrapKey permission on that key, and nothing more: a custom role with Microsoft.KeyVault/vaults/keys/wrap/action, or an access policy granting only wrapKey.`,
			],
			[
				"unwrap",
				401,
				{},
				`${host} refused to unwrap a key with key github-app (HTTP 401). Give the server's managed identity the unwrapKey permission on that key, and nothing more: a custom role with Microsoft.KeyVault/vaults/keys/unwrap/action, or an access policy granting only unwrapKey.`,
			],
			[
				"sign",
				404,
				{ error: { code: 42 } },
				`${host} refused to sign with key github-app (HTTP 404). Check the key identifier: no such key or version exists in that vault.`,
			],
			[
				"sign",
				400,
				{ error: "BadParameter" },
				`${host} refused to sign with key github-app (HTTP 400). Check that the key is an RSA key that allows this operation.`,
			],
			[
				"sign",
				502,
				{ error: { code: "BadGateway" } },
				`${host} refused to sign with key github-app (HTTP 502, BadGateway). Key Vault may be busy or briefly down; Chopin tries again on the next request.`,
			],
		];
		for (let [operation, status, body, message] of cases) {
			let { key } = keyAnswering(() => Response.json(body, { status }));
			let error = await failure<KeyVaultError>(
				operation === "sign"
					? key.sign("RS256", new Uint8Array(32))
					: operation === "wrap"
					? key.wrap("RSA-OAEP-256", new Uint8Array(1))
					: key.unwrap("RSA-OAEP-256", new Uint8Array(1), KEY),
			);
			expect(error.status, `${operation} ${status}`).toBe(status);
			expect(error.message).toBe(message);
		}
	});
});
