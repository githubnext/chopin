import { rename, rm, writeFile } from "node:fs/promises";
import { classifyConnectorError, errorCode, machineMcpToken } from "./machine";
import { renewalDelay, retryDelay, transient } from "./reconnect";
import { background, later, removeQuietly } from "./background";
import { formatRelayProxySidecar, relayProxySidecarPath } from "./credential-relay";

/** A run's token for Chopin's tools lasts an hour; it is replaced 10 minutes before that ends. */
export const RENEW_MCP_BEFORE_MS = 10 * 60_000;
/**
 * How soon a renewal that failed for want of a connection is tried again, and the soonest one is
 * asked after a renewal was answered.
 */
const RETRY_MS = 30_000;
/**
 * How soon a run asks again after Chopin refused its token for a reason that isn't the run being
 * over: a run lasts as long as its work does, and its tools come back once Chopin hands one out.
 */
const REFUSED_RETRY_MS = 5 * 60_000;
/** Refusals that mean the run asking is over, so nothing it asks again could change them. */
const OVER = new Set([
	"run-unknown",
	"credential-invalid",
	"machine-revoked",
	"machine-reauthorize",
]);
/** How long one request for a token may go unanswered. */
const REQUEST_MS = 15_000;
/** How many of the tokens handed out are remembered, to mask wherever one is printed. */
const REMEMBERED = 8;

/** What a launch shows Chopin to get its token for Chopin's tools: its own credential. */
export type McpCredential = { planner: string } | { run: string };

export type McpTokenFile = {
	/** The 0600 file that holds the current token and a newline, while there is one. */
	file: string;
	/** Asks for a new token with the launch's credential as it is now, as a Planner's is renewed. */
	renew(credential: McpCredential): Promise<void>;
	/** Every token handed out so far, to mask wherever the launch might print one. */
	secrets(): string[];
	/** Stops renewing and deletes the file. */
	stop(): Promise<void>;
};

export type MemoryMcpToken = {
	/** The current real MCP token and its expiry in connector memory, or undefined once expired or ended. */
	current(): { token: string; expiresAt: number } | undefined;
	/** Asks for a new token with the launch's credential as it is now, as a Planner's is renewed. */
	renew(credential: McpCredential): Promise<void>;
	/** Refreshes the token on demand (e.g. after an upstream 401), coalescing concurrent callers. */
	refresh(signal?: AbortSignal): Promise<{ token: string; expiresAt: number } | undefined>;
	/** Every real token handed out so far, for in-memory log redaction only (never host disk scan files). */
	secrets(): string[];
	/** Synchronously clears memory and cancels scheduled/in-flight renewals without waiting on disk. */
	revokeNow(): void;
	/** Stops renewing, clears memory, and deletes the stand-in file if one was configured. */
	stop(): Promise<void>;
};

export type StandInFileSpec = {
	file: string;
	contents: string;
	proxy?: string;
};

/**
 * Keeps a launch's real `/mcp` token strictly in connector memory so the launch relay can inject
 * it upstream, writing only an optional mode-0600 stand-in file (never the real token) into the
 * launch's token folder. Fails closed by throwing when the initial mint or stand-in file write
 * fails, so a declaring launch never falls back to placing a real token in the sandbox.
 */
export async function memoryMcpToken(options: {
	url: string;
	machine: string;
	credential: McpCredential;
	scheduled: boolean;
	standIn?: StandInFileSpec;
	renewBeforeMs?: number;
	retryMs?: number;
	refusedRetryMs?: number;
	floorMs?: number;
}): Promise<MemoryMcpToken> {
	let seen: string[] = [];
	let credential = options.credential;
	let active: { token: string; expiresAt: number } | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let expiry: ReturnType<typeof setTimeout> | undefined;
	let currentAsk: Promise<void> | undefined;
	let inFlightRefresh: Promise<void> | undefined;
	let stopped = false;
	let asking = new AbortController();
	let retryMs = options.retryMs ?? RETRY_MS;
	let writing: Promise<void> = Promise.resolve();
	let generation = 0;
	let published = false;
	let serially = (action: () => Promise<void>) => writing = writing.then(action, action);
	let writeStandIn = () =>
		options.standIn
			? serially(async () => {
				let { file, contents, proxy } = options.standIn!;
				let proxyFile = relayProxySidecarPath(file);
				if (proxy) {
					let proxyTmp = `${proxyFile}.${process.pid}.tmp`;
					try {
						await rm(proxyTmp, { force: true });
						await writeFile(proxyTmp, formatRelayProxySidecar(proxy), { mode: 0o600, flag: "wx" });
						await rename(proxyTmp, proxyFile);
					} catch (error) {
						await removeQuietly(proxyTmp);
						throw error;
					}
				} else {
					await removeQuietly(proxyFile);
				}
				let temporary = `${file}.${process.pid}.tmp`;
				try {
					await rm(temporary, { force: true });
					await writeFile(temporary, contents, { mode: 0o600, flag: "wx" });
					await rename(temporary, file);
					published = true;
				} catch (error) {
					await removeQuietly(temporary);
					if (!published) await removeQuietly(proxyFile);
					throw error;
				}
			})
			: Promise.resolve();
	let removeStandIn = (which?: number) =>
		options.standIn
			? serially(async () => {
				if (which === undefined || generation === which) {
					published = false;
					await removeQuietly(options.standIn!.file);
					await removeQuietly(relayProxySidecarPath(options.standIn!.file));
				}
			})
			: Promise.resolve();
	let schedule = (delay: number) => {
		if (stopped) return;
		clearTimeout(timer);
		timer = later(
			"renew a relay MCP token",
			Math.min(Math.max(delay, 0), 2 ** 31 - 1),
			() => ask(false),
		);
		timer.unref?.();
	};
	let clearActive = async (which?: number) => {
		if (which === undefined || generation === which) active = undefined;
		await removeStandIn(which);
	};
	let ask = (throwOnError: boolean) =>
		currentAsk = (async () => {
			try {
				let next = await machineMcpToken(
					options.url,
					options.machine,
					credential,
					AbortSignal.any([asking.signal, AbortSignal.timeout(REQUEST_MS)]),
				);
				if (stopped) return;
				seen.push(next.token);
				if (seen.length > REMEMBERED) seen.shift();
				let renewal = generation > 0;
				generation++;
				let which = generation;
				active = { token: next.token, expiresAt: next.expiresAt };
				await writeStandIn();
				if (stopped) {
					await clearActive();
					return;
				}
				clearTimeout(expiry);
				expiry = later(
					"remove an expired relay MCP token",
					Math.min(Math.max(next.expiresAt - Date.now(), 0), 2 ** 31 - 1),
					() => clearActive(which),
				);
				expiry.unref?.();
				if (options.scheduled) {
					let left = next.expiresAt - Date.now();
					schedule(renewalDelay(
						left - Math.min(options.renewBeforeMs ?? RENEW_MCP_BEFORE_MS, left / 2),
						renewal ? options.floorMs ?? retryMs : 0,
					));
				}
			} catch (error) {
				if (stopped) return;
				if (throwOnError) {
					active = undefined;
					clearTimeout(timer);
					clearTimeout(expiry);
					await removeStandIn();
					throw error;
				}
				if (transient(classifyConnectorError(error))) schedule(retryDelay(retryMs));
				else {
					clearTimeout(timer);
					let code = errorCode(error);
					if (options.scheduled && !(code && OVER.has(code))) {
						schedule(retryDelay(options.refusedRetryMs ?? REFUSED_RETRY_MS));
					} else {
						clearTimeout(expiry);
						await clearActive();
					}
				}
			}
		})();
	await ask(true);
	return {
		current: () => stopped ? undefined : active,
		async renew(next) {
			credential = next;
			await currentAsk;
			if (!stopped) await ask(false);
		},
		async refresh(signal) {
			if (stopped || signal?.aborted) return undefined;
			if (inFlightRefresh) {
				await inFlightRefresh;
				return stopped ? undefined : active;
			}
			let run: Promise<void> | undefined;
			run = (async () => {
				try {
					await currentAsk;
					if (!stopped && !signal?.aborted) await ask(false);
				} finally {
					if (inFlightRefresh === run) inFlightRefresh = undefined;
				}
			})();
			inFlightRefresh = run;
			await run;
			return stopped ? undefined : active;
		},
		secrets: () => [...seen],
		revokeNow() {
			stopped = true;
			active = undefined;
			clearTimeout(timer);
			clearTimeout(expiry);
			asking.abort();
			background("remove a revoked relay MCP stand-in file", removeStandIn());
		},
		async stop() {
			stopped = true;
			active = undefined;
			clearTimeout(timer);
			clearTimeout(expiry);
			asking.abort();
			await currentAsk?.catch(() => {});
			await removeStandIn();
		},
	};
}

/**
 * The token a launch's backend shows Chopin's own tools at `/mcp`: a Chopin credential that reaches
 * only those tools, only for the launch's documents and only while it lasts, never a GitHub token
 * or the launch's own credential. Minted from the launch's credential (`credential`), written to
 * `file` (mode 0600) and replaced before it expires: a run's on its own schedule, a Planner's
 * whenever its credential is renewed (`renew`), as it lasts no longer than that. Chopin refusing
 * one deletes the file, so the tools refuse too, but the launch goes on, and a run asks again later
 * unless the refusal says the run is over; one out of reach is tried again. A token is deleted the
 * moment it expires without a renewal.
 */
export async function mcpTokenFile(options: {
	url: string;
	machine: string;
	file: string;
	credential: McpCredential;
	/** Whether this launch renews its token on its own schedule: a run does, a Planner doesn't. */
	scheduled: boolean;
	renewBeforeMs?: number;
	retryMs?: number;
	refusedRetryMs?: number;
	/** The soonest a token is asked for after a renewal was answered; `retryMs` by default. */
	floorMs?: number;
}): Promise<McpTokenFile> {
	let { file } = options;
	let seen: string[] = [];
	let credential = options.credential;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let current: Promise<void> | undefined;
	let stopped = false;
	let asking = new AbortController();
	let retryMs = options.retryMs ?? RETRY_MS;
	/** Deletes the token the moment it expires without a renewal. */
	let expiry: ReturnType<typeof setTimeout> | undefined;
	/**
	 * Writes and deletions of the file go one at a time, each numbered: a deletion asked for an
	 * earlier token never takes away one written since.
	 */
	let writing: Promise<void> = Promise.resolve();
	let written = 0;
	let serially = (action: () => Promise<void>) => writing = writing.then(action, action);
	let save = (token: string) =>
		serially(async () => {
			let temporary = `${file}.${process.pid}.tmp`;
			await rm(temporary, { force: true });
			await writeFile(temporary, `${token}\n`, { mode: 0o600, flag: "wx" });
			await rename(temporary, file);
			written++;
		});
	/** Deletes the file: with `which`, only while the token in it is still the `which`th written. */
	let forget = (which?: number) =>
		serially(async () => {
			if (which === undefined || written === which) await removeQuietly(file);
		});
	let schedule = (delay: number) => {
		if (stopped) return;
		clearTimeout(timer);
		timer = later("renew a run's MCP token", Math.min(Math.max(delay, 0), 2 ** 31 - 1), ask);
		timer.unref?.();
	};
	let ask = () =>
		current = (async () => {
			try {
				let next = await machineMcpToken(
					options.url,
					options.machine,
					credential,
					AbortSignal.any([asking.signal, AbortSignal.timeout(REQUEST_MS)]),
				);
				if (stopped) return;
				seen.push(next.token);
				if (seen.length > REMEMBERED) seen.shift();
				let renewal = written > 0;
				await save(next.token);
				clearTimeout(expiry);
				let which = written;
				expiry = later(
					"remove an expired MCP token",
					Math.min(Math.max(next.expiresAt - Date.now(), 0), 2 ** 31 - 1),
					() => forget(which),
				);
				expiry.unref?.();
				if (options.scheduled) {
					// Renewed before it expires, or halfway through its life when that is sooner.
					let left = next.expiresAt - Date.now();
					schedule(renewalDelay(
						left - Math.min(options.renewBeforeMs ?? RENEW_MCP_BEFORE_MS, left / 2),
						renewal ? options.floorMs ?? retryMs : 0,
					));
				}
			} catch (error) {
				if (stopped) return;
				// A token held is kept until it expires; a stale one would only be refused.
				if (transient(classifyConnectorError(error))) schedule(retryDelay(retryMs));
				else {
					clearTimeout(timer);
					let code = errorCode(error);
					if (options.scheduled && !(code && OVER.has(code))) {
						// The token held still works while it lasts; the next one is asked for later.
						schedule(retryDelay(options.refusedRetryMs ?? REFUSED_RETRY_MS));
					} else {
						clearTimeout(expiry);
						await forget();
					}
				}
			}
		})();
	await ask();
	return {
		file,
		async renew(next) {
			credential = next;
			await current;
			if (!stopped) await ask();
		},
		secrets: () => [...seen],
		async stop() {
			stopped = true;
			clearTimeout(timer);
			clearTimeout(expiry);
			asking.abort();
			await current;
			await forget();
		},
	};
}
