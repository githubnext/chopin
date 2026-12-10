import { GITHUB_LOGIN } from "@chopin/protocol/github-login";
import { createHash, createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";

import { KeyVaultKey, keyVaultKeyId, managedIdentityToken } from "../azure/key-vault";
import { allowedResource, allowedWindowsPoolSet } from "../experiments/pool-attestation";
import { fileAppKey, keyVaultAppKey } from "../github/app-key";
import { type Signer, signer } from "../experiments/pool-signed";
import { userHome } from "../home";

import type { CredentialVault } from "./sealing";
import type { KeyVaultKeyId } from "../azure/key-vault";
import type { KeyObject } from "node:crypto";
import type { PoolAttestationConfig } from "../experiments/pool-attestation";
import type { AppKey } from "../github/app-key";

/**
 * The GitHub App's own identity, with which it mints installation tokens for paired machines: its
 * numeric ID and what signs its JWTs. With a key vault, the server never holds the private key.
 */
export type AppCredentials = { id: string; key: AppKey };

/** A team GITHUB_ALLOWED_TEAMS names as `org/team-slug`, both in lowercase. */
export type AllowedTeam = { organization: string; slug: string };

export type AuthConfig = {
	origin: string;
	/** Origins the deployment was served from before APP_ORIGIN (PREVIOUS_ORIGINS). */
	previousOrigins?: readonly string[];
	appSlug: string;
	clientId: string;
	clientSecret?: string;
	encryptionKey: Uint8Array;
	allowedUsers?: ReadonlySet<string>;
	allowedOrganizations?: ReadonlySet<string>;
	allowedTeams?: readonly AllowedTeam[];
	/**
	 * CHOPIN_OPERATORS: the GitHub logins, lowercase, of the people who manage the pool: pair its
	 * machines, read its status, revoke them and set caps. None: nobody manages a pool.
	 */
	operators?: ReadonlySet<string>;
	/**
	 * CHOPIN_POOL_ATTESTATION_*: how a pool machine pairs with its Azure managed identity's token
	 * instead of an operator's key. None: no machine pairs so.
	 */
	poolAttestation?: PoolAttestationConfig;
	snapshotImages?: { signing: Signer; openssl: string };
	local?: { installation: string; credentialsDir: string; port: number };
	demoPersonas?: true;
	/** GITHUB_APP_ID and its private key; without them no installation token is minted. */
	app?: AppCredentials;
	/**
	 * CREDENTIAL_KEY_VAULT_KEY and CREDENTIAL_SEAL: the Key Vault key stored credentials are, or may
	 * be, sealed under. None: they are sealed with SESSION_ENCRYPTION_KEY alone.
	 */
	credentialVault?: CredentialVault;
	/**
	 * GITHUB_APP_WORKFLOW_REPOSITORIES: the repositories, as lowercase `owner/name`, whose launches'
	 * installation tokens may change `.github/workflows`. None: no launch's token can.
	 */
	workflowRepositories?: ReadonlySet<string>;
	/**
	 * GITHUB_BEARER=deny: `/mcp` and the agent link refuse a person's GitHub token as their bearer,
	 * so only tokens Chopin issued, and machines' Planner credentials, work. Unset or `allow`: still
	 * accepted, and logged as deprecated.
	 */
	refuseGitHubBearer?: true;
	/**
	 * GITHUB_APP_WEBHOOK_SECRET: the secret the App signs its webhook deliveries with. Set, GitHub's
	 * word that a person revoked the App ends their sign-ins and connected apps at once, at
	 * `/api/github/webhook`. None: that route doesn't exist, and Chopin learns it at their next refresh.
	 */
	webhookSecret?: string;
	/**
	 * GIT_PROXY_SECRET: the git proxy's process asks this server, with that secret, whether a git
	 * token names a live launch and for an installation token. None: the internal routes it asks
	 * don't exist.
	 */
	gitProxy?: { secret: string };
	/**
	 * GIT_PROXY_PUSH=on: `GET /api/connector/version` advertises `gitPush: true`, switching
	 * declaring launch relays to push through Chopin's separate git proxy (`/git/<owner>/<repo>`)
	 * with an exchanged `APP_ORIGIN/git` token. Off by default; set `on` only after the
	 * push-capable git proxy is deployed and serving. Needs `GIT_PROXY_SECRET` and the App's key.
	 */
	gitProxyPush?: true;
	/**
	 * GITHUB_TOOLS=on: `/mcp` offers launches `open_pull_request`, `update_pull_request`,
	 * `read_pull_request` and `read_branch_rules`, acting as the GitHub App. Off by default.
	 */
	githubTools?: true;
	/**
	 * GIT_RELAY=off: `GET /api/connector/version` stops advertising `gitRelay`, and with it
	 * `githubTools`, so connectors take the direct path, as before the relay, on each launch from
	 * then on. On by default, and when empty, as Chopin's other settings take an empty value.
	 */
	gitRelayOff?: true;
};

/**
 * Whether connectors' relays push and fetch for their launches here: every capability that rides on
 * the relay (`gitRelay`, and `gitPush` and `githubTools` with it) is advertised only where this
 * holds. Machines that hold their own GitHub authorization (`durable`) ask for launch tokens at
 * all; `GIT_RELAY=off` takes the relay back.
 */
export function relayServed(config: Pick<AuthConfig, "gitRelayOff">, durable: boolean): boolean {
	return durable && !config.gitRelayOff;
}

const GITHUB_USER_LOGIN = new RegExp(`^${GITHUB_LOGIN}$`, "i");
const GITHUB_ORGANIZATION_LOGIN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/i;
/** GitHub makes a team's slug from its name: lowercase letters, digits, `-` and `_`. */
const GITHUB_TEAM_SLUG = /^[a-z0-9_-]+$/i;
const GITHUB_REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/;

function origin(raw: string | undefined, name = "APP_ORIGIN"): string {
	if (!raw) throw new Error(`${name} is required`);
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`${name} must be an HTTP or HTTPS origin`);
	}
	if (
		parsed.origin !== raw
		|| (parsed.protocol !== "http:" && parsed.protocol !== "https:")
		|| parsed.username
		|| parsed.password
		|| parsed.pathname !== "/"
		|| parsed.search
		|| parsed.hash
	) throw new Error(`${name} must contain only an HTTP or HTTPS origin`);

	let loopback = parsed.hostname === "localhost"
		|| parsed.hostname === "127.0.0.1"
		|| parsed.hostname === "[::1]";
	if (parsed.protocol !== "https:" && !loopback) {
		throw new Error(`${name} must use HTTPS unless it is loopback development`);
	}
	return parsed.origin;
}

/** The origins a moved deployment was served from, other than its current one. */
function previous(raw: string | undefined, current: string): string[] | undefined {
	if (!raw?.trim()) return undefined;
	let values = raw.split(",").map(value => value.trim());
	if (values.some(value => !value)) {
		throw new Error("PREVIOUS_ORIGINS must be a comma-separated list of origins");
	}
	let origins = [...new Set(values.map(value => origin(value, "PREVIOUS_ORIGINS")))]
		.filter(value => value !== current);
	return origins.length ? origins : undefined;
}

/** Whether `value` is the deployment's origin or one of the origins it moved from. */
export function ownOrigin(
	config: Pick<AuthConfig, "origin" | "previousOrigins">,
	value: string | null | undefined,
): boolean {
	return !!value && (value === config.origin || !!config.previousOrigins?.includes(value));
}

function encryptionKey(raw: string | undefined): Uint8Array {
	if (!raw || !/^[0-9a-f]{64}$/i.test(raw)) {
		throw new Error("SESSION_ENCRYPTION_KEY must be exactly 32 bytes encoded as 64 hex characters");
	}
	return new Uint8Array(Buffer.from(raw, "hex"));
}

/**
 * The App's numeric ID and what signs its JWTs: the Key Vault key GITHUB_APP_KEY_VAULT_KEY names,
 * used through Key Vault's sign operation with the server's managed identity (AZURE_CLIENT_ID picks
 * a user-assigned one), or the private key (PEM) from GITHUB_APP_PRIVATE_KEY or the file named by
 * GITHUB_APP_PRIVATE_KEY_FILE. Exactly one of the three. Neither the key nor its path is ever part
 * of an error. With Key Vault, no private key is read into the process at all.
 */
export function appCredentials(
	env: Record<string, string | undefined>,
	options: { fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response> } =
		{},
): AppCredentials | undefined {
	let id = env.GITHUB_APP_ID?.trim();
	let vault = env.GITHUB_APP_KEY_VAULT_KEY?.trim();
	let inline = env.GITHUB_APP_PRIVATE_KEY;
	let file = env.GITHUB_APP_PRIVATE_KEY_FILE?.trim();
	if (!id && !vault && !inline && !file) return undefined;
	if (!id || !/^[1-9][0-9]{0,19}$/.test(id)) {
		throw new Error("GITHUB_APP_ID must be the GitHub App's numeric ID");
	}
	if ([vault, inline, file].filter(Boolean).length > 1) {
		throw new Error(
			"Set only one of GITHUB_APP_KEY_VAULT_KEY, GITHUB_APP_PRIVATE_KEY and GITHUB_APP_PRIVATE_KEY_FILE",
		);
	}
	if (vault) {
		let keyId = keyVaultKeyId(vault, "GITHUB_APP_KEY_VAULT_KEY");
		let clientId = env.AZURE_CLIENT_ID?.trim();
		let token = managedIdentityToken({
			...(clientId ? { clientId } : {}),
			env,
			...(options.fetch ? { fetch: options.fetch } : {}),
		});
		return {
			id,
			key: keyVaultAppKey(
				new KeyVaultKey(keyId, token, options.fetch ? { fetch: options.fetch } : {}),
			),
		};
	}
	if (!inline && !file) {
		throw new Error(
			"GITHUB_APP_ID needs GITHUB_APP_KEY_VAULT_KEY, GITHUB_APP_PRIVATE_KEY or GITHUB_APP_PRIVATE_KEY_FILE",
		);
	}
	let pem: string;
	if (file) {
		try {
			pem = readFileSync(file, "utf8");
		} catch {
			throw new Error("GITHUB_APP_PRIVATE_KEY_FILE can't be read");
		}
	} else pem = inline!.replace(/\\n/g, "\n");
	let privateKey: KeyObject;
	try {
		privateKey = createPrivateKey(pem);
	} catch {
		throw new Error("The GitHub App private key must be a PEM private key");
	}
	if (privateKey.asymmetricKeyType !== "rsa") {
		throw new Error("The GitHub App private key must be an RSA key");
	}
	return { id, key: fileAppKey(privateKey) };
}

/**
 * The Key Vault key stored credentials are sealed under, from CREDENTIAL_KEY_VAULT_KEY, and whether
 * new ones are, from CREDENTIAL_SEAL: `local` (the default) still opens credentials sealed under the
 * key and seals new ones with SESSION_ENCRYPTION_KEY, and `key-vault` seals new ones under the key.
 * Without the key, Key Vault is never asked anything.
 */
export function credentialVault(
	env: Record<string, string | undefined>,
	options: { fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response> } =
		{},
): CredentialVault | undefined {
	let vault = env.CREDENTIAL_KEY_VAULT_KEY?.trim();
	let seal = env.CREDENTIAL_SEAL?.trim() || "local";
	if (seal !== "local" && seal !== "key-vault") {
		throw new Error("CREDENTIAL_SEAL must be local or key-vault");
	}
	if (!vault) {
		if (seal === "key-vault") {
			throw new Error(
				"CREDENTIAL_SEAL=key-vault needs CREDENTIAL_KEY_VAULT_KEY, the Key Vault key to seal stored "
					+ "credentials under. Set it, or set CREDENTIAL_SEAL=local",
			);
		}
		return undefined;
	}
	let clientId = env.AZURE_CLIENT_ID?.trim();
	let token = managedIdentityToken({
		...(clientId ? { clientId } : {}),
		env,
		...(options.fetch ? { fetch: options.fetch } : {}),
	});
	let key = new KeyVaultKey(
		credentialKeyVaultKey(vault),
		token,
		options.fetch ? { fetch: options.fetch } : {},
	);
	return { key, seal };
}

/**
 * CREDENTIAL_KEY_VAULT_KEY's key, without a version: Chopin seals under the key's newest version, so
 * a new version rotates it. A version would pin every new seal to itself, and rotate nothing.
 */
function credentialKeyVaultKey(value: string): KeyVaultKeyId {
	let example = "https://VAULT.vault.azure.net/keys/NAME";
	let id: KeyVaultKeyId;
	try {
		id = keyVaultKeyId(value, "CREDENTIAL_KEY_VAULT_KEY");
	} catch {
		throw new Error(
			`CREDENTIAL_KEY_VAULT_KEY must be a Key Vault key identifier without a version, such as ${example}`,
		);
	}
	if (id.version) {
		throw new Error(
			`CREDENTIAL_KEY_VAULT_KEY names a version of its key: drop the /VERSION part, as in ${example}. Chopin seals under the key's newest version, so creating a new version rotates it.`,
		);
	}
	return id;
}

/**
 * The comma-separated values of a list setting, without the spaces and tabs around them. Only ASCII
 * is trimmed, and each value is checked before it is lowercased, so no other character passes for
 * an ASCII one (`toLowerCase` folds the Kelvin sign into `k`).
 */
function listed(raw: string | undefined): string[] | undefined {
	if (!raw?.replace(/[ \t]/g, "")) return undefined;
	return raw.split(",").map(value => value.replace(/^[ \t]+|[ \t]+$/g, ""));
}

function allowed(
	name: string,
	raw: string | undefined,
	login: RegExp,
): ReadonlySet<string> | undefined {
	let values = listed(raw);
	if (!values) return undefined;
	if (values.some(value => !login.test(value))) {
		throw new Error(`${name} must be a comma-separated list of GitHub logins`);
	}
	return new Set(values.map(value => value.toLowerCase()));
}

function teams(raw: string | undefined): readonly AllowedTeam[] | undefined {
	let values = listed(raw);
	if (!values) return undefined;
	let found = new Map<string, AllowedTeam>();
	for (let value of values) {
		let [organization = "", slug = "", ...rest] = value.split("/");
		if (
			rest.length || !GITHUB_ORGANIZATION_LOGIN.test(organization) || !GITHUB_TEAM_SLUG.test(slug)
		) {
			throw new Error(
				"GITHUB_ALLOWED_TEAMS must be a comma-separated list of org/team-slug entries",
			);
		}
		let team = { organization: organization.toLowerCase(), slug: slug.toLowerCase() };
		found.set(`${team.organization}/${team.slug}`, team);
	}
	return [...found.values()];
}

/** The `owner/name` repositories a list setting names, lowercase. */
function repositories(name: string, raw: string | undefined): ReadonlySet<string> | undefined {
	let values = listed(raw);
	if (!values) return undefined;
	let found = new Set<string>();
	for (let value of values) {
		let [owner = "", repository = "", ...rest] = value.split("/");
		if (
			rest.length
			// An account's login: an organization's, or a person's, whose may carry an `_suffix`.
			|| !(GITHUB_ORGANIZATION_LOGIN.test(owner) || GITHUB_USER_LOGIN.test(owner))
			|| !GITHUB_REPOSITORY_NAME.test(repository) || /^\.+$/.test(repository)
		) throw new Error(`${name} must be a comma-separated list of owner/repository entries`);
		found.add(`${owner}/${repository}`.toLowerCase());
	}
	return found;
}

export function loadAuth(port = 8787, host = process.env.SERVER_HOST || "127.0.0.1"): AuthConfig {
	let appSlug = process.env.GITHUB_APP_SLUG;
	let clientId = process.env.GITHUB_APP_CLIENT_ID;
	let clientSecret = process.env.GITHUB_APP_CLIENT_SECRET;
	let mode = process.env.AUTH_MODE || "hosted";
	if (mode !== "hosted" && mode !== "local") throw new Error("AUTH_MODE must be hosted or local");
	if (!appSlug || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(appSlug)) {
		throw new Error("GITHUB_APP_SLUG must be a lowercase GitHub App slug");
	}
	if (!clientId) throw new Error("GITHUB_APP_CLIENT_ID is required");
	if (!clientSecret && mode === "hosted") {
		throw new Error("GITHUB_APP_CLIENT_SECRET is required");
	}
	let appOrigin = origin(process.env.APP_ORIGIN);
	if (
		mode === "local" && (
			!["127.0.0.1", "::1", "localhost"].includes(host)
			|| !["localhost", "127.0.0.1", "[::1]"].includes(new URL(appOrigin).hostname)
			|| Number(new URL(appOrigin).port || (new URL(appOrigin).protocol === "https:" ? 443 : 80))
				!== port
		)
	) throw new Error("AUTH_MODE=local requires a loopback SERVER_HOST and APP_ORIGIN on PORT");
	let demo = process.env.DEMO_PERSONAS || "off";
	if (demo !== "on" && demo !== "off") throw new Error("DEMO_PERSONAS must be on or off");
	if (demo === "on" && mode !== "local") {
		throw new Error("DEMO_PERSONAS=on requires AUTH_MODE=local on a loopback bind");
	}
	// A setting this server no longer reads would leave a deny or an off behind without a word, so
	// a server still given one, other than empty, doesn't start until its replacement is chosen.
	for (let old of ["MCP_GITHUB_BEARER", "AGENT_GITHUB_BEARER"]) {
		if (process.env[old]) {
			throw new Error(
				`${old} is replaced by GITHUB_BEARER, which decides for /mcp and the agent link together: set GITHUB_BEARER=deny or GITHUB_BEARER=allow, and remove ${old}`,
			);
		}
	}
	let bearer = process.env.GITHUB_BEARER || "allow";
	if (bearer !== "allow" && bearer !== "deny") {
		throw new Error("GITHUB_BEARER must be allow or deny");
	}
	let webhookSecret = process.env.GITHUB_APP_WEBHOOK_SECRET || undefined;
	if (webhookSecret && mode === "local") {
		throw new Error(
			"GITHUB_APP_WEBHOOK_SECRET needs AUTH_MODE=hosted: GitHub can't deliver to a loopback server",
		);
	}
	// Its value is never part of an error.
	if (webhookSecret && (webhookSecret.length < 32 || /[\s\p{Cc}]/u.test(webhookSecret))) {
		throw new Error(
			"GITHUB_APP_WEBHOOK_SECRET must be at least 32 characters, with no spaces or control "
				+ "characters: generate one with `openssl rand -hex 32`, and give the App the same value "
				+ "as its Webhook secret",
		);
	}
	let previousOrigins = previous(process.env.PREVIOUS_ORIGINS, appOrigin);
	let app = appCredentials(process.env);
	let vault = credentialVault(process.env);
	let gitRelay = process.env.GIT_RELAY || "on";
	if (gitRelay !== "on" && gitRelay !== "off") {
		throw new Error("GIT_RELAY must be on or off");
	}
	let githubTools = process.env.GITHUB_TOOLS || "off";
	if (githubTools !== "on" && githubTools !== "off") {
		throw new Error("GITHUB_TOOLS must be on or off");
	}
	if (githubTools === "on" && !app) {
		throw new Error(
			"GITHUB_TOOLS=on needs GITHUB_APP_ID and the App's key (GITHUB_APP_KEY_VAULT_KEY, "
				+ "GITHUB_APP_PRIVATE_KEY_FILE or GITHUB_APP_PRIVATE_KEY): the pull request tools act as the "
				+ "App. Set them, or set GITHUB_TOOLS=off",
		);
	}
	let proxy = gitProxy(process.env);
	let gitProxyPush = process.env.GIT_PROXY_PUSH || "off";
	if (gitProxyPush !== "on" && gitProxyPush !== "off") {
		throw new Error("GIT_PROXY_PUSH must be on or off");
	}
	if (gitProxyPush === "on") {
		let missing: string[] = [];
		if (!proxy.gitProxy) missing.push("GIT_PROXY_SECRET");
		if (!app) {
			missing.push(
				"GITHUB_APP_ID and the App's key (GITHUB_APP_KEY_VAULT_KEY, "
					+ "GITHUB_APP_PRIVATE_KEY_FILE or GITHUB_APP_PRIVATE_KEY)",
			);
		}
		if (missing.length > 0) {
			throw new Error(
				`GIT_PROXY_PUSH=on needs ${missing.join(" and ")}: pushes route through Chopin's git `
					+ `proxy and mint write installation tokens as the App. ${
						missing.length === 1 ? "Set it" : "Set them"
					}, or set GIT_PROXY_PUSH=off`,
			);
		}
	}
	let allowedTeams = teams(process.env.GITHUB_ALLOWED_TEAMS);
	if (allowedTeams && !app) {
		throw new Error(
			"GITHUB_ALLOWED_TEAMS needs GITHUB_APP_ID and the App's key: the App reads which team each "
				+ "entry names",
		);
	}
	let attestation = poolAttestation();
	let operators = allowed("CHOPIN_OPERATORS", process.env.CHOPIN_OPERATORS, GITHUB_USER_LOGIN);
	return {
		...(app ? { app } : {}),
		...(vault ? { credentialVault: vault } : {}),
		origin: appOrigin,
		...(previousOrigins ? { previousOrigins } : {}),
		appSlug,
		clientId,
		...(clientSecret ? { clientSecret } : {}),
		encryptionKey: encryptionKey(process.env.SESSION_ENCRYPTION_KEY),
		...(mode === "local"
			? {
				local: {
					installation: createHash("sha256")
						.update(JSON.stringify([process.env.DATABASE_URL, appOrigin, clientId]))
						.digest("hex"),
					credentialsDir: process.env.CHOPIN_LOCAL_CREDENTIALS_DIR || (
						process.platform === "win32"
							? `${process.env.APPDATA || process.env.USERPROFILE}/Chopin`
							: process.platform === "darwin"
							? `${userHome()}/Library/Application Support/Chopin`
							: `${process.env.XDG_CONFIG_HOME || `${userHome()}/.config`}/chopin`
					),
					port,
				},
			}
			: {}),
		...(demo === "on" ? { demoPersonas: true as const } : {}),
		allowedUsers: allowed(
			"GITHUB_ALLOWED_USERS",
			process.env.GITHUB_ALLOWED_USERS,
			GITHUB_USER_LOGIN,
		),
		allowedOrganizations: allowed(
			"GITHUB_ALLOWED_ORGANIZATIONS",
			process.env.GITHUB_ALLOWED_ORGANIZATIONS,
			GITHUB_ORGANIZATION_LOGIN,
		),
		allowedTeams,
		operators,
		...attestation,
		...snapshotImages(attestation.poolAttestation, operators),
		workflowRepositories: repositories(
			"GITHUB_APP_WORKFLOW_REPOSITORIES",
			process.env.GITHUB_APP_WORKFLOW_REPOSITORIES,
		),
		...(bearer === "deny" ? { refuseGitHubBearer: true as const } : {}),
		...(webhookSecret ? { webhookSecret } : {}),
		...proxy,
		...(gitProxyPush === "on" ? { gitProxyPush: true as const } : {}),
		...(githubTools === "on" ? { githubTools: true as const } : {}),
		...(gitRelay === "off" ? { gitRelayOff: true as const } : {}),
	};
}

/**
 * Snapshot images (`SNAPSHOT_IMAGES`): on, or off. A pool of Azure VMs (pool attestation set) must
 * say which: unset there, the server refuses to start, so its Planners never run without saving by
 * default. An explicit off starts, and says once what that costs.
 */
function snapshotImages(
	attestation: PoolAttestationConfig | undefined,
	operators: ReadonlySet<string> | undefined,
): Pick<AuthConfig, "snapshotImages"> {
	let setting = process.env.SNAPSHOT_IMAGES;
	if (attestation && setting !== "on" && setting !== "off") {
		throw new Error(
			`${
				setting ? `SNAPSHOT_IMAGES=${setting} is neither on nor off` : "SNAPSHOT_IMAGES is unset"
			}, and CHOPIN_POOL_ATTESTATION_* pairs Azure pool VMs: set SNAPSHOT_IMAGES=on so their `
				+ "Planners save their files where another VM can pick them up, or set "
				+ "SNAPSHOT_IMAGES=off to run them without saving. See "
				+ "docs/self-hosting.md#azure-pool-saving",
		);
	}
	if (setting !== "on") {
		if (attestation) {
			console.warn(
				"chopin: saving is off (SNAPSHOT_IMAGES=off): a Planner's unsaved files are lost if its "
					+ "pool VM stops, and a VM whose Planner holds unsaved files is never released",
			);
		}
		return {};
	}
	if (!attestation) {
		throw new Error("SNAPSHOT_IMAGES requires Azure pool attestation to be configured");
	}
	if (!operators?.size) {
		throw new Error("SNAPSHOT_IMAGES requires CHOPIN_OPERATORS for scaler registration");
	}
	let signing = poolSigningKey(process.env);
	let openssl = Bun.which("openssl", { PATH: process.env.PATH });
	if (!openssl) throw new Error("SNAPSHOT_IMAGES requires openssl on the server's PATH");
	if (!attestation.windowsResources?.length) {
		console.info(
			"chopin: image pairing is on; no Windows pool is configured in CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES, so Windows managed-identity pairing is refused",
		);
	}
	return { snapshotImages: { signing, openssl } };
}

/**
 * The pool's signing key, an Ed25519 PKCS#8 PEM, from POOL_SIGNING_KEY or from the file named by
 * POOL_SIGNING_KEY_FILE: exactly one of the two. The file suits an environment file that can't
 * hold a value of several lines. Neither the key nor the file's path is ever part of an error.
 */
export function poolSigningKey(env: Record<string, string | undefined>): Signer {
	let inline = env.POOL_SIGNING_KEY;
	let file = env.POOL_SIGNING_KEY_FILE?.trim();
	if (inline && file) {
		throw new Error(
			"Set only one of POOL_SIGNING_KEY and POOL_SIGNING_KEY_FILE: remove POOL_SIGNING_KEY to read the key from the file",
		);
	}
	if (!inline && !file) {
		throw new Error(
			"SNAPSHOT_IMAGES requires the pool's Ed25519 PKCS#8 private key: set POOL_SIGNING_KEY_FILE to the path of its PEM file, or POOL_SIGNING_KEY to the PEM text",
		);
	}
	let name = file ? "POOL_SIGNING_KEY_FILE" : "POOL_SIGNING_KEY";
	let pem = inline;
	if (file) {
		let reason: string | undefined;
		try {
			pem = readFileSync(file, "utf8");
		} catch (error) {
			reason = unreadable(error);
		}
		if (reason) throw new Error(`POOL_SIGNING_KEY_FILE can't be read: ${reason}`);
	}
	let invalid = `${name} must be an Ed25519 PKCS#8 PEM`;
	if (!pem?.startsWith("-----BEGIN PRIVATE KEY-----")) throw new Error(invalid);
	try {
		return signer(pem);
	} catch {
		throw new Error(invalid);
	}
}

/** Why a file couldn't be read, in words that never repeat its path. */
function unreadable(error: unknown): string {
	let code = (error as NodeJS.ErrnoException | undefined)?.code;
	if (code === "ENOENT") return "no file at that path";
	if (code === "EACCES" || code === "EPERM") return "permission denied";
	if (code === "EISDIR") return "the path is a folder";
	return code ? `error ${code}` : "unknown error";
}

/**
 * The git proxy's settings on this server's side: the secret the two share, GIT_PROXY_SECRET,
 * whose setting turns the proxy's routes on.
 */
export function gitProxy(
	env: Record<string, string | undefined>,
): Pick<AuthConfig, "gitProxy"> {
	if (env.GIT_PROXY) {
		throw new Error(
			"GIT_PROXY is removed: GIT_PROXY_SECRET alone turns the git proxy on. Remove GIT_PROXY, and unset GIT_PROXY_SECRET to keep the proxy off",
		);
	}
	let secret = env.GIT_PROXY_SECRET ?? "";
	if (!secret) return {};
	if (secret.length < 32) {
		throw new Error(
			"GIT_PROXY_SECRET must be a random value of at least 32 characters that the git proxy is "
				+ "given too (for example `openssl rand -hex 32`)",
		);
	}
	if (secret === env.SESSION_ENCRYPTION_KEY) {
		throw new Error(
			"GIT_PROXY_SECRET must not be SESSION_ENCRYPTION_KEY: the git proxy never holds it",
		);
	}
	return { gitProxy: { secret } };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A user-assigned managed identity's resource ID, lower-cased. */
const USER_ASSIGNED_IDENTITY =
	/^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+\/providers\/microsoft\.managedidentity\/userassignedidentities\/[^/]+$/;

/** The comma-separated values of the environment variable `name`, trimmed and lower-cased. */
function attestationList(name: string) {
	return process.env[name]?.split(",").map(value => value.trim().toLowerCase()).filter(Boolean)
		?? [];
}

/**
 * CHOPIN_POOL_ATTESTATION_TENANT, _AUDIENCE, _RESOURCES, _PRINCIPALS and _IDENTITIES, set together
 * or not at all: the pool machines' user-assigned identities, by object ID and by resource ID.
 */
function poolAttestation(): { poolAttestation?: PoolAttestationConfig } {
	let tenant = process.env.CHOPIN_POOL_ATTESTATION_TENANT?.trim().toLowerCase();
	let audience = process.env.CHOPIN_POOL_ATTESTATION_AUDIENCE?.trim();
	let resources = attestationList("CHOPIN_POOL_ATTESTATION_RESOURCES");
	let windowsResources = attestationList("CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES");
	for (let id of windowsResources) {
		if (!allowedWindowsPoolSet(id, resources)) {
			throw new Error(
				`CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES contains ${
					JSON.stringify(id)
				}, which isn't a Windows Flexible scale set under CHOPIN_POOL_ATTESTATION_RESOURCES`,
			);
		}
	}
	let principals = attestationList("CHOPIN_POOL_ATTESTATION_PRINCIPALS");
	let identities = attestationList("CHOPIN_POOL_ATTESTATION_IDENTITIES");
	let copierSet = process.env.POOL_COPIER_SCALE_SET?.trim().toLowerCase() || undefined;
	let set = [tenant, audience, resources.length, principals.length, identities.length];
	if (set.every(value => !value)) {
		if (copierSet) {
			throw new Error(
				"POOL_COPIER_SCALE_SET needs CHOPIN_POOL_ATTESTATION_*: a copier is a machine that paired with its VM's identity",
			);
		}
		return {};
	}
	if (!set.every(Boolean)) {
		throw new Error(
			"Set CHOPIN_POOL_ATTESTATION_TENANT, CHOPIN_POOL_ATTESTATION_AUDIENCE, "
				+ "CHOPIN_POOL_ATTESTATION_RESOURCES, CHOPIN_POOL_ATTESTATION_PRINCIPALS and "
				+ "CHOPIN_POOL_ATTESTATION_IDENTITIES together",
		);
	}
	if (!UUID.test(tenant!)) throw new Error("CHOPIN_POOL_ATTESTATION_TENANT must be a tenant ID");
	if (!resources.every(allowedResource)) {
		throw new Error(
			"CHOPIN_POOL_ATTESTATION_RESOURCES must list resource-group or scale set IDs",
		);
	}
	if (!principals.every(value => UUID.test(value))) {
		throw new Error("CHOPIN_POOL_ATTESTATION_PRINCIPALS must list object IDs");
	}
	if (!identities.every(value => USER_ASSIGNED_IDENTITY.test(value))) {
		throw new Error(
			"CHOPIN_POOL_ATTESTATION_IDENTITIES must list user-assigned managed identities' resource IDs",
		);
	}
	if (copierSet !== undefined && !/\/virtualmachinescalesets\/[^/]+$/.test(copierSet)) {
		throw new Error(
			"POOL_COPIER_SCALE_SET must be a Flexible scale set's resource ID, such as /subscriptions/SUBSCRIPTION/resourceGroups/GROUP/providers/Microsoft.Compute/virtualMachineScaleSets/NAME",
		);
	}
	if (copierSet !== undefined && !allowedWindowsPoolSet(copierSet, resources)) {
		throw new Error(
			`POOL_COPIER_SCALE_SET is ${
				JSON.stringify(copierSet)
			}, which isn't under CHOPIN_POOL_ATTESTATION_RESOURCES, so its machines couldn't pair`,
		);
	}
	return {
		poolAttestation: {
			tenant: tenant!,
			audience: audience!,
			resources,
			...(windowsResources.length ? { windowsResources } : {}),
			principals: new Set(principals),
			identities: new Set(identities),
			...(copierSet ? { copierSet } : {}),
		},
	};
}
