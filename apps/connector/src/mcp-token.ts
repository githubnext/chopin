import { rename, rm, writeFile } from "node:fs/promises";
import { classifyConnectorError, errorCode, machineMcpToken } from "./machine";
import { renewalDelay, retryDelay, transient } from "./reconnect";
import { later, removeQuietly } from "./background";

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
