/**
 * What a lost socket and a refused probe mean for reconnecting, as plain decisions.
 *
 * Kept apart from `Wire` so they can be tested without a socket: the rules are the point, and
 * a deploy that went wrong because one of them was misread is not a failure to reproduce in a
 * browser.
 */

import { RESTART_QUIET_MS, SERVICE_RESTART } from "@chopin/protocol/restart";

/** The document was deleted, the server is restarting, or the connection was simply lost. */
export type Loss = "deleted" | "restart" | "lost";

/**
 * How the socket's close code reads. 1012 is the server saying it is restarting, so the client
 * comes back quietly; 4404 is a document that no longer exists, which no retry can reach. A
 * restart the server announced with `session:restarting` (`announced`) is one whatever code the
 * close carries, as a proxy in between may change it.
 */
export function lossOf(code: number, announced = false): Loss {
	if (code === 4404) return "deleted";
	return code === SERVICE_RESTART || announced ? "restart" : "lost";
}

/**
 * The build the running page came from: the entry script its HTML loads, which the socket's URL
 * names so that a server of another build can tell. Undefined where there is no page to ask.
 */
export function runningBuild(
	page:
		| { querySelector(selectors: string): { getAttribute(name: string): string | null } | null }
		| undefined,
): string | undefined {
	return page?.querySelector('script[type="module"][src]')?.getAttribute("src") ?? undefined;
}

/**
 * Spread over this long so every tab of a restarted server does not return in the same instant.
 * The zero-downtime upgrades design (Stage 1, `apps/web` `wire.ts`) says to add no restart jitter,
 * as its proxy holds the first attempt until the new process is ready. It is added here on purpose:
 * a restart with no such proxy would have every tab return in the same instant.
 */
export const RESTART_JITTER_MS = 1000;

/**
 * How long a restart waits before its first attempt, for a `random` in [0, 1): spread over what its
 * notice said (`reconnectSpreadMs`, `said`), none at all for 0, as a proxy that holds the attempt
 * until the next process is ready makes waiting only a delay. A notice that says nothing it can use
 * leaves `RESTART_JITTER_MS`, which it never lengthens.
 */
export function restartDelay(random: number, said?: unknown): number {
	let spread = typeof said === "number" && Number.isFinite(said) && said >= 0
		? Math.min(said, RESTART_JITTER_MS)
		: RESTART_JITTER_MS;
	return Math.floor(random * spread);
}

/**
 * How long a client that has not got back in waits for its next attempt while a restart is
 * quiet, for a `random` in [0, 1): about a second, spread, instead of the ladder's wait, which
 * grows to several seconds and would find a server that is already back long after it was.
 */
export function restartRetryDelay(random: number): number {
	return 250 + Math.floor(random * 750);
}

/**
 * How much of a restart's quiet period is left, `now` and `lostAt` being `Date.now()` readings.
 * None for a loss that was not announced as a restart, none for a connection that is not lost, and
 * none once the period has passed, which is when the ordinary rules take over: the backoff, and
 * the outage the connection reports.
 */
export function quietLeft(restarting: boolean, lostAt: number | undefined, now: number): number {
	if (!restarting || lostAt === undefined) return 0;
	return Math.max(0, lostAt + RESTART_QUIET_MS - now);
}

/**
 * Whether the page reads the connection as there, for what it draws and not for what it sends: it
 * is, or the server said it is restarting and the page is still waiting that out in silence
 * (`quiet`, before the one notice would speak). A restart that ends in moments changes nothing a
 * person sees, so Build plan, the editors' controls and the rest stay as they were; whatever has
 * to send still reads the connection itself. Any other loss reads as it is.
 */
export function readsConnected(status: string, restarting: boolean, quiet: boolean): boolean {
	return status === "connected" || (restarting && quiet);
}

export type Denial = "authentication" | "denied";

/** The sole supported same-origin WebSocket path for make-before-break handover pre-connects. */
export const HANDOVER_PATH = "/ws/handover" as const;

/**
 * How long a client waits for a speculative `/ws/handover` socket after the old socket has closed
 * before discarding it and falling back to ordinary `/ws` reconnect (`RESCUE_AT`, 1200 ms).
 */
export const HANDOVER_FALLBACK_MS = 1200;

/**
 * Bounds the post-close wait for a speculative `/ws/handover` socket by `HANDOVER_FALLBACK_MS`
 * and the server's `reconnectWithinMs` hint (`said`).
 */
export function handoverFallbackDelay(said?: unknown): number {
	if (typeof said !== "number" || !Number.isFinite(said) || said <= 0) {
		return HANDOVER_FALLBACK_MS;
	}
	if (said >= HANDOVER_FALLBACK_MS) return HANDOVER_FALLBACK_MS;
	return Math.ceil(said);
}

/**
 * Validates `session:restarting`'s optional `nextPath`: accepts only the literal `"/ws/handover"`.
 * Any other path, full URL, protocol-relative string, query string, or non-string is rejected.
 */
export function handoverPath(value: unknown): typeof HANDOVER_PATH | undefined {
	return value === HANDOVER_PATH ? HANDOVER_PATH : undefined;
}

/**
 * Whether the probe's answer is a refusal, and which.
 *
 * A 401 always asks for a sign-in, even from a server that predates the marker. Any other 4xx
 * is Chopin refusing only if it says so: a proxy with no upstream answers 4xx too, and reading
 * that as a refusal would stop every open tab from ever reconnecting.
 */
export function refusalOf(status: number, marked: boolean): Denial | undefined {
	if (status === 401) return "authentication";
	return status >= 400 && status < 500 && marked ? "denied" : undefined;
}
