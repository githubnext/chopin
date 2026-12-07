/**
 * The git proxy's process: `bun apps/server/src/git-proxy/main.ts`. It is given
 * only what it needs (see `docs/git-proxy.md`): the public origin, Chopin's server's address, the
 * secret the two share, and where it listens. It reads the git audience's public keys from Chopin's
 * server and refreshes them, so a rotated key verifies without a restart. It refuses to start with
 * any of the server's own secrets in its environment, so a deployment can't hand it one by mistake.
 */

import { createPublicKey, type KeyObject } from "node:crypto";

import { RemoteGitAccess } from "./access";
import { InternalClient } from "./internal";
import { ProxyInstallationTokens } from "./installation-tokens";
import { createLfsBatchHandler } from "./lfs";
import { createReceivePackHandlers } from "./receive-pack";
import { MAX_PUSH_BYTES } from "./receive-pack-wire";
import { RemoteDocumentRefs } from "./refs-client";
import { createGitProxy } from "./server";
import { GitHubUpstream } from "./upstream";
import { RestGitHubPushApi } from "./workflows";
import { KEY_ID_LENGTH } from "../auth/launch-token-read";
import { signingKeyId } from "../auth/signing-keys";

/** What Chopin's server holds and the proxy must never be given. */
export const FORBIDDEN_ENV = [
	"SESSION_ENCRYPTION_KEY",
	"DATABASE_URL",
	"GITHUB_APP_PRIVATE_KEY",
	"GITHUB_APP_PRIVATE_KEY_FILE",
	"GITHUB_APP_CLIENT_SECRET",
	"POOL_SIGNING_KEY",
	"POOL_SIGNING_KEY_FILE",
] as const;

/** How often the public keys are read again. */
const KEYS_EVERY_MS = 5 * 60_000;
/** How often stale staging refs left by crashed pushes are swept. */
const STAGING_SWEEP_EVERY_MS = 5 * 60_000;
/** Age past which a periodic sweep deletes a stale staging ref with no active hold. */
const STAGING_SWEEP_AGE_MS = 10 * 60_000;

export type ProxySettings = {
	origin: string;
	server: string;
	signer: string;
	secret: string;
	host: string;
	port: number;
	drainMs: number;
};

/**
 * `value` if it is an `http:` or `https:` address with no user name, password, query or fragment,
 * which is all a log line may repeat of it.
 */
function plainAddress(value: string | undefined): string | undefined {
	if (!value) return undefined;
	let url;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
	if (url.username || url.password || url.search || url.hash) return undefined;
	return value;
}

/** The proxy's settings from `env`, or an error that names what to set. */
export function proxySettings(env: Record<string, string | undefined>): ProxySettings {
	// An old GIT_PROXY=off meant the proxy didn't run: one still given it doesn't start unsaid.
	if (env.GIT_PROXY) {
		throw new Error(
			"GIT_PROXY is removed: give the git proxy GIT_PROXY_SECRET and start it, or don't start it. Remove GIT_PROXY.",
		);
	}
	let given = FORBIDDEN_ENV.filter(name => env[name] !== undefined && env[name] !== "");
	if (given.length) {
		throw new Error(
			`The git proxy must not be given ${given.join(", ")}: it holds no key that signs and opens `
				+ `no session store. Remove ${given.length === 1 ? "it" : "them"} from its environment.`,
		);
	}
	let origin = env.APP_ORIGIN;
	if (!origin || new URL(origin).origin !== origin) {
		throw new Error("Set APP_ORIGIN to Chopin's public origin, as its server has it.");
	}
	let server = plainAddress(env.GIT_PROXY_SERVER);
	if (!server) {
		throw new Error(
			"Set GIT_PROXY_SERVER to the address the proxy reaches Chopin's server at, such as "
				+ "http://chopin:8787, with no user name, password, query or fragment.",
		);
	}
	let signer = env.GIT_PROXY_SIGNER ? plainAddress(env.GIT_PROXY_SIGNER) : server;
	if (!signer) {
		throw new Error(
			"Set GIT_PROXY_SIGNER to the signer's address, such as http://signer:8789, with no user "
				+ "name, password, query or fragment.",
		);
	}
	let secret = env.GIT_PROXY_SECRET ?? "";
	if (secret.length < 32) {
		throw new Error(
			"Set GIT_PROXY_SECRET to the same random value as Chopin's server, at least 32 characters "
				+ "(for example `openssl rand -hex 32`).",
		);
	}
	let port = Number(env.GIT_PROXY_PORT ?? "8788");
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error("GIT_PROXY_PORT must be a port number.");
	}
	let drainMs = Number(env.GIT_PROXY_DRAIN_MS ?? 5 * 60_000);
	if (!Number.isInteger(drainMs) || drainMs < 0) {
		throw new Error("GIT_PROXY_DRAIN_MS must be a whole number of milliseconds.");
	}
	return {
		origin,
		server,
		signer,
		secret,
		host: env.GIT_PROXY_HOST ?? "127.0.0.1",
		port,
		drainMs,
	};
}

/** The keys in Chopin's server's answer to `GET /api/internal/git/keys`, each checked by its ID. */
export function publicKeysOf(body: unknown): Map<string, KeyObject> {
	let keys = new Map<string, KeyObject>();
	let listed = (body as { keys?: unknown } | undefined)?.keys;
	if (!Array.isArray(listed)) throw new Error("no keys in Chopin's server's answer");
	for (let entry of listed) {
		let { id, x } = (entry ?? {}) as Record<string, unknown>;
		if (typeof id !== "string" || id.length !== KEY_ID_LENGTH || typeof x !== "string") {
			throw new Error("a malformed key in Chopin's server's answer");
		}
		let key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
		if (signingKeyId(key) !== id) throw new Error("a key whose ID doesn't match it");
		keys.set(id, key);
	}
	return keys;
}

/**
 * The git audience's public keys, read from Chopin's server at `base` (`GIT_PROXY_SERVER`). A
 * refusal or an address it can't reach is said with what to change.
 */
export async function readGitKeys(
	server: InternalClient,
	base: string,
): Promise<Map<string, KeyObject>> {
	// Only the address's scheme, host and port, whatever else it holds.
	let at = URL.canParse(base) ? new URL(base).origin : "GIT_PROXY_SERVER";
	let answer;
	try {
		answer = await server.get("/api/internal/git/keys");
	} catch (error) {
		throw new Error(`can't reach Chopin's server at ${at} (GIT_PROXY_SERVER): ${transport(error)}`);
	}
	if (answer.status === 404) {
		throw new Error(
			`Chopin's server at ${at} (GIT_PROXY_SERVER) doesn't serve the git proxy's routes. Set `
				+ "GIT_PROXY_SECRET on the server, and restart it.",
		);
	}
	if (answer.status === 403) {
		throw new Error(
			`Chopin's server at ${at} refused the git proxy: GIT_PROXY_SECRET doesn't match the `
				+ "server's.",
		);
	}
	if (answer.status !== 200) {
		throw new Error(`Chopin's server at ${at} answered ${answer.status} for the git keys`);
	}
	return publicKeysOf(answer.body);
}

/**
 * Why a request didn't reach its address, in words a log may hold: a system error's code, such as
 * `ConnectionRefused`, else that it took too long or that the connection failed. Never the error's
 * own message, which can repeat the address it was given.
 */
function transport(error: unknown): string {
	let code = (error as { code?: unknown } | undefined)?.code;
	if (typeof code === "string" && /^[A-Za-z_]{1,40}$/.test(code)) return code;
	if (error instanceof Error && error.name === "TimeoutError") return "it took too long to answer";
	return "the connection failed";
}

/** Bun.serve options for the standalone git proxy (supports pushes up to the 2 GiB wire cap). */
export function proxyServeOptions(
	settings: Pick<ProxySettings, "host" | "port">,
	fetch: (request: Request) => Promise<Response>,
) {
	return {
		hostname: settings.host,
		port: settings.port,
		// A large fetch can wait on GitHub for a while before its first byte.
		idleTimeout: 255,
		// Allow pushes up to the documented 2 GiB wire limit to reach the handler, which enforces
		// each route's separate raw and decoded limits (64 MiB fetch, 512 MiB gzip push, 2 MiB LFS).
		maxRequestBodySize: MAX_PUSH_BYTES,
		fetch,
	};
}

async function main() {
	let settings = proxySettings(process.env);
	let server = new InternalClient({ base: settings.server, secret: settings.secret });
	let signer = settings.signer === settings.server
		? server
		: new InternalClient({ base: settings.signer, secret: settings.secret });
	let keys = new Map<string, KeyObject>();
	async function readKeys() {
		keys = await readGitKeys(server, settings.server);
	}
	await readKeys();
	setInterval(() => {
		readKeys().catch(error =>
			console.error("chopin: the git proxy could not read the git keys again -", error)
		);
	}, KEYS_EVERY_MS);
	let access = new RemoteGitAccess(server);
	let tokens = new ProxyInstallationTokens(signer);
	let upstream = new GitHubUpstream();
	let refs = new RemoteDocumentRefs(server);
	let pushApi = new RestGitHubPushApi();
	let write = createReceivePackHandlers({
		access,
		tokens,
		upstream,
		refs,
		api: pushApi,
	});
	// Startup sweep: deletes staging refs from any earlier crashed proxy, skipping active holds.
	void refs.sweepStaging({ olderThanMs: 0 }).catch(error =>
		console.error("chopin: the git proxy startup staging sweep failed -", error)
	);
	let sweepTimer = setInterval(() => {
		void refs.sweepStaging({ olderThanMs: STAGING_SWEEP_AGE_MS }).catch(error =>
			console.error("chopin: the git proxy periodic staging sweep failed -", error)
		);
	}, STAGING_SWEEP_EVERY_MS);
	let proxy = createGitProxy({
		origin: settings.origin,
		keys: () => keys,
		access,
		tokens,
		upstream,
		write,
		lfs: {
			batch: createLfsBatchHandler({ access, tokens, upstream }),
		},
	});
	let listening = Bun.serve(proxyServeOptions(settings, request => proxy.fetch(request)));
	console.info(`chopin: the git proxy listens on ${settings.host}:${listening.port}`);
	let stopping = false;
	async function stop() {
		if (stopping) return;
		stopping = true;
		clearInterval(sweepTimer);
		console.info("chopin: the git proxy is finishing the requests it accepted");
		// No new connection is taken; those open finish what they asked for, up to the deadline.
		void listening.stop(false);
		await proxy.drain(settings.drainMs);
		await listening.stop(true);
		process.exit(0);
	}
	process.on("SIGTERM", () => void stop());
	process.on("SIGINT", () => void stop());
}

if (import.meta.main) {
	main().catch(error => {
		console.error(
			`chopin: the git proxy could not start - ${error instanceof Error ? error.message : error}`,
		);
		process.exit(1);
	});
}
