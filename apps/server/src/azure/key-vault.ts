/**
 * A key in Azure Key Vault that Chopin may only use, never read: it asks Key Vault to sign with it,
 * and the key's private half never leaves the vault. Key Vault takes the server's managed identity,
 * whose token comes from the host's identity endpoint.
 */

import { TwoClockMoment } from "../two-clocks";

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const API_VERSION = "7.4";
const REQUEST_TIMEOUT_MS = 10_000;
/** How long before a managed-identity token expires that the next request asks for another. */
const TOKEN_EARLY_MS = 5 * 60_000;
/** Key Vault answers these when it is busy or briefly down; anything else is final. */
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
const ATTEMPTS = 3;

/** Key Vault's hosts in each Azure cloud, and the resource its tokens are for. */
const VAULT_CLOUDS: readonly { suffix: string; resource: string }[] = [
	{ suffix: ".vault.azure.net", resource: "https://vault.azure.net" },
	{ suffix: ".vault.azure.cn", resource: "https://vault.azure.cn" },
	{ suffix: ".vault.usgovcloudapi.net", resource: "https://vault.usgovcloudapi.net" },
	{ suffix: ".managedhsm.azure.net", resource: "https://managedhsm.azure.net" },
];

/**
 * A response's JSON object: `interrupted` where the body stopped arriving (a dropped connection or
 * the request's deadline), which may succeed if asked again; undefined where the whole body came
 * and isn't a JSON object.
 */
async function bodyOf(
	response: Response,
): Promise<Record<string, unknown> | undefined | "interrupted"> {
	let text: string;
	try {
		text = await response.text();
	} catch {
		return "interrupted";
	}
	try {
		let value: unknown = JSON.parse(text);
		return value && typeof value === "object" && !Array.isArray(value)
			? value as Record<string, unknown>
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * How the identity endpoint is reached: never through a proxy, as Azure requires of it, whatever
 * HTTP_PROXY says (Bun's fetch otherwise follows it).
 */
const DIRECT = { proxy: false } as unknown as RequestInit;

/** A Key Vault key's identifier, `https://<vault>.vault.azure.net/keys/<name>[/<version>]`, read. */
export type KeyVaultKeyId = {
	/** The identifier as given, without a trailing slash. */
	url: string;
	/** `<vault>.vault.azure.net`. */
	host: string;
	name: string;
	version?: string;
	/** What a managed-identity token for this vault is issued for. */
	resource: string;
};

/**
 * `value` read as a Key Vault key identifier, or an error naming what to set. A versioned
 * identifier pins the key; one without a version uses the key's current version.
 */
export function keyVaultKeyId(value: string, setting: string): KeyVaultKeyId {
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		throw new Error(
			`${setting} must be a Key Vault key identifier, such as https://<vault>.vault.azure.net/keys/<name>/<version>`,
		);
	}
	let cloud = VAULT_CLOUDS.find(entry => url.hostname.endsWith(entry.suffix));
	let parts = url.pathname.replace(/\/+$/, "").split("/").slice(1);
	if (
		url.protocol !== "https:" || !cloud || url.port || url.search || url.hash || url.username
		|| url.password || parts[0] !== "keys" || parts.length < 2 || parts.length > 3
		|| !/^[0-9A-Za-z-]{1,127}$/.test(parts[1]!)
		|| (parts[2] !== undefined && !/^[0-9a-f]{32}$/i.test(parts[2]))
	) {
		throw new Error(
			`${setting} must be a Key Vault key identifier, such as https://<vault>.vault.azure.net/keys/<name>/<version>`,
		);
	}
	return {
		url: `https://${url.hostname}/keys/${parts[1]}${parts[2] ? `/${parts[2]}` : ""}`,
		host: url.hostname,
		name: parts[1]!,
		...(parts[2] ? { version: parts[2] } : {}),
		resource: cloud.resource,
	};
}

/** Key Vault refused or failed a request; `fix` says what the operator can do about it. */
export class KeyVaultError extends Error {
	constructor(
		message: string,
		readonly status: number | undefined,
		/** Whether the same request may succeed later, unchanged: Key Vault was busy or unreachable. */
		readonly transient: boolean,
	) {
		super(message);
		this.name = "KeyVaultError";
	}
}

/** A bearer token for `resource`, from the identity the server runs as. */
export type AzureToken = (resource: string) => Promise<string>;

/**
 * Tokens of the managed identity the server runs as: through App Service's or Container Apps'
 * identity endpoint (IDENTITY_ENDPOINT and IDENTITY_HEADER) where the host sets them, otherwise
 * through a VM's instance metadata service. `clientId` (AZURE_CLIENT_ID, as Azure's own SDKs read
 * it) picks a user-assigned identity. Each
 * resource's token is asked for once however many need it, and kept until five minutes before it
 * expires, counted from when it was asked by both `clock` and `monotonic` (this process's monotonic
 * clock, `performance.now()` unless a test gives another), so neither a wall clock set back nor a
 * suspend keeps one Key Vault no longer takes.
 */
export function managedIdentityToken(
	options: {
		clientId?: string;
		env?: Record<string, string | undefined>;
		fetch?: Fetch;
		clock?: () => number;
		monotonic?: () => number;
	} = {},
): AzureToken {
	let env = options.env ?? process.env;
	let fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
	let clock = options.clock ?? Date.now;
	let monotonic = options.monotonic ?? (() => performance.now());
	/** Each resource's token: until when on the wall clock, reckoned from `from`, also `asked`. */
	let held = new Map<
		string,
		{ asked: TwoClockMoment; from: number; until: number; token: Promise<string> }
	>();
	let ask = async (resource: string): Promise<{ token: string; expiresAt: number }> => {
		let endpoint = env.IDENTITY_ENDPOINT;
		let header = env.IDENTITY_HEADER;
		let url = endpoint && header
			? new URL(endpoint)
			: new URL("http://169.254.169.254/metadata/identity/oauth2/token");
		url.searchParams.set("api-version", endpoint && header ? "2019-08-01" : "2018-02-01");
		url.searchParams.set("resource", resource);
		if (options.clientId) url.searchParams.set("client_id", options.clientId);
		let response: Response;
		try {
			response = await fetch(url, {
				...DIRECT,
				headers: endpoint && header ? { "x-identity-header": header } : { metadata: "true" },
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			throw new KeyVaultError(
				"Chopin can't reach this host's managed identity endpoint, so it can't use Azure Key Vault. "
					+ "Run Chopin on an Azure host with a managed identity assigned.",
				undefined,
				true,
			);
		}
		let body = await bodyOf(response);
		if (body === "interrupted") {
			throw new KeyVaultError(
				"This host's managed identity endpoint stopped answering midway, so Chopin can't use Azure Key Vault yet.",
				response.status,
				true,
			);
		}
		let token = body?.access_token;
		let expiresOn = Number(body?.expires_on);
		if (!response.ok || typeof token !== "string" || !token || !Number.isFinite(expiresOn)) {
			throw new KeyVaultError(
				`The host's managed identity endpoint gave no token for Key Vault (HTTP ${response.status}). `
					+ (options.clientId
						? "Check that the user-assigned identity AZURE_CLIENT_ID names is assigned to this host."
						: "Assign a managed identity to this host, or name a user-assigned one with AZURE_CLIENT_ID."),
				response.status,
				RETRYABLE.has(response.status),
			);
		}
		return { token, expiresAt: expiresOn * 1000 };
	};
	return resource => {
		let entry = held.get(resource);
		if (entry && entry.asked.left(entry.until - entry.from) > 0) return entry.token;
		let moment = new TwoClockMoment(clock, monotonic);
		let asked = ask(resource);
		let fresh = {
			asked: moment,
			// One reading of the wall clock, so a step between two can't stretch the deadline.
			from: moment.wall,
			until: Number.POSITIVE_INFINITY,
			token: asked.then(answer => answer.token),
		};
		held.set(resource, fresh);
		asked.then(
			answer => {
				if (held.get(resource) === fresh) fresh.until = answer.expiresAt - TOKEN_EARLY_MS;
			},
			() => {
				if (held.get(resource) === fresh) held.delete(resource);
			},
		);
		return fresh.token;
	};
}

/** A key in Key Vault, used through its cryptographic operations alone. */
export class KeyVaultKey {
	readonly id: KeyVaultKeyId;
	readonly #token: AzureToken;
	readonly #fetch: Fetch;
	readonly #wait: (ms: number) => Promise<void>;

	constructor(
		id: KeyVaultKeyId,
		token: AzureToken,
		options: { fetch?: Fetch; wait?: (ms: number) => Promise<void> } = {},
	) {
		this.id = id;
		this.#token = token;
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
		this.#wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
	}

	/** Key Vault's signature, with `algorithm`, over `digest`, a hash the caller already took. */
	async sign(
		algorithm: "RS256",
		digest: Uint8Array,
	): Promise<{ keyId: string; value: Uint8Array }> {
		return this.#operation("sign", algorithm, digest);
	}

	/** `key` encrypted with this key, and which version of it did so. */
	async wrap(
		algorithm: "RSA-OAEP-256",
		key: Uint8Array,
	): Promise<{ keyId: string; value: Uint8Array }> {
		return this.#operation("wrapkey", algorithm, key);
	}

	/**
	 * `wrapped`, which `wrap` made with the version `keyId` names, decrypted. `keyId` must name a
	 * version of this same key in this same vault: one read from storage never sends the server's
	 * token anywhere else.
	 */
	async unwrap(
		algorithm: "RSA-OAEP-256",
		wrapped: Uint8Array,
		keyId: string,
	): Promise<{ keyId: string; value: Uint8Array }> {
		let version: KeyVaultKeyId | undefined;
		try {
			version = keyVaultKeyId(keyId, "A wrapped key's key identifier");
		} catch {
			version = undefined;
		}
		if (!version?.version || version.host !== this.id.host || version.name !== this.id.name) {
			throw new KeyVaultError(
				`A stored key names a key other than ${this.id.name} in ${this.id.host}, so Chopin won't unwrap it.`,
				undefined,
				false,
			);
		}
		return this.#operation("unwrapkey", algorithm, wrapped, version.url);
	}

	async #operation(
		operation: "sign" | "wrapkey" | "unwrapkey",
		algorithm: string,
		value: Uint8Array,
		keyUrl: string = this.id.url,
	): Promise<{ keyId: string; value: Uint8Array }> {
		let what = operation === "sign"
			? "sign with"
			: operation === "wrapkey"
			? "wrap a key with"
			: "unwrap a key with";
		for (let attempt = 1;; attempt++) {
			try {
				return await this.#once(operation, algorithm, value, keyUrl, what);
			} catch (error) {
				if (!(error instanceof KeyVaultError) || !error.transient || attempt >= ATTEMPTS) {
					throw error;
				}
				await this.#wait(200 * 2 ** (attempt - 1) * (0.5 + Math.random()));
			}
		}
	}

	async #once(
		operation: string,
		algorithm: string,
		value: Uint8Array,
		keyUrl: string,
		what: string,
	): Promise<{ keyId: string; value: Uint8Array }> {
		let token = await this.#token(this.id.resource);
		let response: Response;
		try {
			response = await this.#fetch(`${keyUrl}/${operation}?api-version=${API_VERSION}`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify({ alg: algorithm, value: Buffer.from(value).toString("base64url") }),
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			throw new KeyVaultError(
				`Chopin can't reach Azure Key Vault ${this.id.host} to ${what} key ${this.id.name}.`,
				undefined,
				true,
			);
		}
		let body = await bodyOf(response);
		if (body === "interrupted") {
			throw new KeyVaultError(
				`Azure Key Vault ${this.id.host} stopped answering midway when asked to ${what} key ${this.id.name}.`,
				response.status,
				true,
			);
		}
		if (!response.ok) {
			let error = body?.error as Record<string, unknown> | undefined;
			let code = typeof error?.code === "string" ? error.code : undefined;
			let inner = (error?.innererror as Record<string, unknown> | undefined)?.code;
			let cause = typeof inner === "string" ? inner : undefined;
			let disabled = typeof error?.message === "string" && /\bdisabled\b/i.test(error.message);
			throw new KeyVaultError(
				`Azure Key Vault ${this.id.host} refused to ${what} key ${this.id.name} (HTTP ${response.status}${
					code ? `, ${code}` : ""
				}${cause ? `, ${cause}` : ""}${disabled ? ", key disabled" : ""}). ${
					fix(response.status, operation, cause, disabled)
				}`,
				response.status,
				RETRYABLE.has(response.status),
			);
		}
		let kid = body?.kid;
		let result = body?.value;
		if (typeof kid !== "string" || typeof result !== "string" || !result) {
			throw new KeyVaultError(
				`Azure Key Vault ${this.id.host} gave an answer Chopin can't read when asked to ${what} key ${this.id.name}.`,
				response.status,
				false,
			);
		}
		return { keyId: kid, value: new Uint8Array(Buffer.from(result, "base64url")) };
	}
}

/**
 * What the operator can do about a refusal: by Key Vault's own cause where it names one (its
 * firewall, a disabled key), else by the status.
 */
function fix(status: number, operation: string, cause?: string, disabled = false): string {
	let [action, permission] = operation === "sign"
		? ["sign", "sign"]
		: operation === "wrapkey"
		? ["wrap", "wrapKey"]
		: ["unwrap", "unwrapKey"];
	if (cause === "ForbiddenByFirewall" || cause === "ForbiddenByConnection") {
		return "Allow the server's network or outbound address in the vault's Networking settings, or reach the vault through a private endpoint.";
	}
	if (disabled) return "Enable that key version in the vault.";
	if (status === 401 || status === 403) {
		return `Give the server's managed identity the ${permission} permission on that key, and nothing more: a custom role with Microsoft.KeyVault/vaults/keys/${action}/action, or an access policy granting only ${permission}.`;
	}
	if (status === 404) {
		return "Check the key identifier: no such key or version exists in that vault.";
	}
	if (status === 400) return "Check that the key is an RSA key that allows this operation.";
	return "Key Vault may be busy or briefly down; Chopin tries again on the next request.";
}
