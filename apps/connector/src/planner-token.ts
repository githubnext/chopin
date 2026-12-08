import { rename, rm, writeFile } from "node:fs/promises";
import { classifyConnectorError, plannerCredential } from "./machine";
import { transient } from "./reconnect";
import { later, removeQuietly } from "./background";
import { formatRelayProxySidecar, relayProxySidecarPath } from "./credential-relay";
import { ConnectorError } from "./mcp";

/** A Planner credential opens links for 15 minutes; this one is replaced 5 before that ends. */
export const RENEW_PLANNER_BEFORE_MS = 5 * 60_000;
/** How soon a renewal that failed for want of a connection is tried again. */
const RETRY_MS = 30_000;
/** How long Chopin issues a credential for, at most, whatever the machine's clock says. */
const LIFETIME_MS = 15 * 60_000;
/** The soonest the next renewal is asked for: a clock far ahead of Chopin's must not spin. */
const FLOOR_MS = 60_000;
/** How long one request for a credential may go unanswered. */
const REQUEST_MS = 15_000;
/** How many of the credentials handed out are remembered, to mask wherever one is printed. */
const REMEMBERED = 8;

export type PlannerTokenFile = {
	/** The 0600 file that always holds the newest credential and a newline. */
	file: string;
	/** Every credential handed out so far, to mask wherever the backend might print one. */
	secrets(): string[];
	/** Stops renewing and deletes the file. */
	stop(): Promise<void>;
	/**
	 * Aborts once the backend must stop: Chopin renewed it as another kind of launch than it
	 * started as (a guest's, for someone other than the machine's owner, or the owner's), or, for a
	 * guest's, refused its renewal for good.
	 */
	ended: AbortSignal;
};

export type MemoryPlannerToken = {
	/** The current real Planner credential in connector memory, or undefined once withdrawn or stopped. */
	current(): string | undefined;
	/** Refreshes the credential on demand (e.g. after an upstream 401), coalescing concurrent callers. */
	refresh(signal?: AbortSignal): Promise<string | undefined>;
	/** Every real credential handed out so far, for in-memory log redaction only (never scan.json). */
	secrets(): string[];
	/** Stops renewing, clears memory, and deletes the stand-in file. */
	stop(): Promise<void>;
	/**
	 * Aborts once the backend must stop: Chopin renewed it as another kind of launch than it
	 * started as (`guest` flip), or, for a guest's, refused its renewal for good.
	 */
	ended: AbortSignal;
};

/**
 * Keeps a running Planner backend's real credential strictly in connector memory for the launch
 * relay, writing only a mode-0600 stand-in file (never the real credential) into the launch's
 * token folder. Fails closed by throwing if the stand-in file can't be written, and stops the
 * launch + removes the stand-in file on a guest-kind flip or permanent refusal.
 */
export async function memoryPlannerToken(options: {
	url: string;
	machine: string;
	document: string;
	first: { token: string; expiresAt: number; guest?: true };
	standIn: { file: string; contents: string; proxy?: string };
	renewed?: (token: string) => Promise<void>;
	onEnded?: () => void;
	renewBeforeMs?: number;
	retryMs?: number;
	floorMs?: number;
}): Promise<MemoryPlannerToken> {
	let { file, contents, proxy } = options.standIn;
	let proxyFile = relayProxySidecarPath(file);
	let active: string | undefined = options.first.token;
	let seen = [options.first.token];
	let saveStandIn = async () => {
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
		} catch (error) {
			await removeQuietly(temporary);
			await removeQuietly(proxyFile);
			throw error;
		}
	};
	let removeStandIn = async () => {
		await removeQuietly(file);
		await removeQuietly(proxyFile);
	};
	await saveStandIn();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let renewing: Promise<void> | undefined;
	let inFlightRefresh: Promise<void> | undefined;
	let stopped = false;
	let asking = new AbortController();
	let ending = new AbortController();
	let guest = options.first.guest === true;
	let currentExpiresAt = options.first.expiresAt;
	let pendingRemoval: Promise<unknown> = Promise.resolve();
	let terminate = async (reason?: Error) => {
		stopped = true;
		active = undefined;
		clearTimeout(timer);
		asking.abort();
		options.onEnded?.();
		if (reason) ending.abort(reason);
		pendingRemoval = removeStandIn();
		await pendingRemoval;
	};
	let schedule = (expiresAt: number, delay?: number, floor = options.floorMs ?? FLOOR_MS) => {
		if (stopped) return;
		clearTimeout(timer);
		let wait = delay ?? Math.max(
			Math.min(expiresAt - Date.now(), LIFETIME_MS)
				- (options.renewBeforeMs ?? RENEW_PLANNER_BEFORE_MS),
			floor,
		);
		timer = later(
			"renew a relay Planner's credential",
			Math.min(Math.max(wait, 0), 2 ** 31 - 1),
			() => {
				renewing = renew(expiresAt);
			},
		);
		timer.unref?.();
	};
	let renew = async (expiresAt: number) => {
		try {
			let next = await plannerCredential(
				options.url,
				options.machine,
				options.document,
				AbortSignal.any([asking.signal, AbortSignal.timeout(REQUEST_MS)]),
			);
			if (stopped) return;
			if ((next.guest === true) !== guest) {
				await terminate(
					new Error(
						guest
							? "Chopin no longer runs this Planner here for whoever it started for, so it stopped."
							: "Chopin now runs this Planner here for someone other than this machine's owner, so it "
								+ "stopped and starts again as theirs.",
					),
				);
				return;
			}
			active = next.token;
			currentExpiresAt = next.expiresAt;
			seen.push(next.token);
			if (seen.length > REMEMBERED) seen.shift();
			schedule(next.expiresAt);
			await options.renewed?.(next.token).catch(() => {});
		} catch (error) {
			if (stopped) return;
			if (transient(classifyConnectorError(error))) {
				schedule(expiresAt, options.retryMs ?? RETRY_MS);
			} else {
				let reason = guest
					? new Error(
						`Chopin refused this Planner's new credential (${
							error instanceof ConnectorError
								? error.said ?? error.code
								: error instanceof Error
								? error.message
								: String(error)
						}), so it stopped.`,
					)
					: undefined;
				await terminate(reason);
			}
		}
	};
	schedule(options.first.expiresAt, undefined, 0);
	return {
		current: () => stopped ? undefined : active,
		async refresh(signal) {
			if (stopped || signal?.aborted) return undefined;
			if (inFlightRefresh) {
				await inFlightRefresh;
				return stopped ? undefined : active;
			}
			let run: Promise<void> | undefined;
			run = (async () => {
				try {
					await renewing;
					if (!stopped && !signal?.aborted) {
						let next = renew(currentExpiresAt);
						renewing = next;
						await next;
					}
				} finally {
					if (inFlightRefresh === run) inFlightRefresh = undefined;
				}
			})();
			inFlightRefresh = run;
			await run;
			return stopped ? undefined : active;
		},
		ended: ending.signal,
		secrets: () => [...seen],
		async stop() {
			stopped = true;
			active = undefined;
			clearTimeout(timer);
			asking.abort();
			await renewing;
			await pendingRemoval;
			await removeStandIn();
		},
	};
}

/**
 * A running Planner backend's current credential, for as long as it runs. A backend whose link
 * dropped keeps its sessions and attaches again when it can, which may be hours later, when the
 * credential it was launched with is long expired, so the connector writes a fresh one to `file`
 * (mode 0600) before each expires and the backend reads it again whenever Chopin refuses its
 * upgrade. A renewal that fails for want of a connection is tried again and leaves the old file,
 * as a sleeping machine wakes to it; one Chopin refuses for good, such as a revoked machine or
 * a document it no longer lets this machine run, deletes the file and stops renewing. A renewal
 * for another kind of launch than the backend started as (`guest`) is never handed to it: the file
 * goes and `ended` aborts, as it does when a guest's renewal is refused for good.
 */
export async function plannerTokenFile(options: {
	url: string;
	machine: string;
	document: string;
	file: string;
	first: { token: string; expiresAt: number; guest?: true };
	/** Hears each renewed credential once it is in the file, as what is minted from it is renewed. */
	renewed?: (token: string) => Promise<void>;
	/** Called synchronously when a guest-kind flip or permanent refusal ends this Planner's renewal. */
	onEnded?: () => void;
	/** How long before it expires a credential is replaced, and how soon a failed renewal is retried; for tests. */
	renewBeforeMs?: number;
	retryMs?: number;
	floorMs?: number;
}): Promise<PlannerTokenFile | undefined> {
	let { file } = options;
	let seen = [options.first.token];
	let save = async (token: string) => {
		let temporary = `${file}.${process.pid}.tmp`;
		// A leftover file would keep the mode it was made with, and the credential file its mode.
		await rm(temporary, { force: true });
		await writeFile(temporary, `${token}\n`, { mode: 0o600, flag: "wx" });
		await rename(temporary, file);
	};
	try {
		await save(options.first.token);
	} catch {
		return undefined;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	let renewing: Promise<void> | undefined;
	let stopped = false;
	let asking = new AbortController();
	let ending = new AbortController();
	let guest = options.first.guest === true;
	let schedule = (expiresAt: number, delay?: number, floor = options.floorMs ?? FLOOR_MS) => {
		if (stopped) return;
		// The expiry is on Chopin's clock; a machine's clock that is ahead must not make the next
		// renewal due at once, nor one that is behind make it late.
		let wait = delay ?? Math.max(
			Math.min(expiresAt - Date.now(), LIFETIME_MS)
				- (options.renewBeforeMs ?? RENEW_PLANNER_BEFORE_MS),
			floor,
		);
		timer = later(
			"renew a Planner's credential",
			Math.min(Math.max(wait, 0), 2 ** 31 - 1),
			() => renewing = renew(expiresAt),
		);
		timer.unref?.();
	};
	let renew = async (expiresAt: number) => {
		try {
			let next = await plannerCredential(
				options.url,
				options.machine,
				options.document,
				AbortSignal.any([asking.signal, AbortSignal.timeout(REQUEST_MS)]),
			);
			if (stopped) return;
			if ((next.guest === true) !== guest) {
				stopped = true;
				clearTimeout(timer);
				asking.abort();
				options.onEnded?.();
				await removeQuietly(file);
				ending.abort(
					new Error(
						guest
							? "Chopin no longer runs this Planner here for whoever it started for, so it stopped."
							: "Chopin now runs this Planner here for someone other than this machine's owner, so it "
								+ "stopped and starts again as theirs.",
					),
				);
				return;
			}
			seen.push(next.token);
			if (seen.length > REMEMBERED) seen.shift();
			await save(next.token);
			schedule(next.expiresAt);
			await options.renewed?.(next.token).catch(() => {});
		} catch (error) {
			if (stopped) return;
			if (transient(classifyConnectorError(error))) {
				schedule(expiresAt, options.retryMs ?? RETRY_MS);
			} else {
				stopped = true;
				clearTimeout(timer);
				asking.abort();
				options.onEnded?.();
				await removeQuietly(file);
				if (guest) {
					// Said as Chopin refused it: a refusal that isn't the Planner leaving would otherwise
					// read as one, and the backend that starts again would be stopped again unseen.
					let why = error instanceof ConnectorError
						? error.said ?? error.code
						: error instanceof Error
						? error.message
						: String(error);
					ending.abort(
						new Error(`Chopin refused this Planner's new credential (${why}), so it stopped.`),
					);
				}
			}
		}
	};
	// The launch's own credential may already be old, which is the one renewal due at once.
	schedule(options.first.expiresAt, undefined, 0);
	return {
		file,
		ended: ending.signal,
		secrets: () => [...seen],
		async stop() {
			stopped = true;
			clearTimeout(timer);
			asking.abort();
			// A renewal still writing the file finishes before it goes.
			await renewing;
			await removeQuietly(file);
		},
	};
}
