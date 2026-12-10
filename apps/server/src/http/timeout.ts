import { AI_PROXY_PATH } from "@chopin/protocol/ai-credentials";

import type { Server } from "bun";

const MIN_IDLE_TIMEOUT_SECONDS = 60;
const MAX_IDLE_TIMEOUT_SECONDS = 255;
const HANDOVER_IDLE_MARGIN_SECONDS = 10;

const UNLIMITED_EXACT_PATHS = new Set(["/mcp", "/connector/mcp"]);

/**
 * How long a builder's report of its base may go unanswered before its connection is closed: with
 * snapshot encryption on, Chopin reads a sealed base's compact image whole before it answers, which
 * it does within this (see the report's route). Every other route keeps the server's idle timeout.
 */
export const BASE_REPORT_SECONDS = 240;
/** Where a builder reports its base. */
export const BASE_REPORT_PATH = "/api/connector/base-build/result";
const BOUNDED_EXACT_PATHS = new Map([[BASE_REPORT_PATH, BASE_REPORT_SECONDS]]);

/**
 * When each request a route bounds arrived, on this process's monotonic clock: its limit runs from
 * then, whatever holds it before its route runs, as a handover does.
 */
const arrivals = new WeakMap<Request, number>();

/**
 * When `request` arrived, where its route has a limit of its own (`applyRequestTimeout`); else now,
 * as for a request handed to the router directly.
 */
export function arrivedAt(request: Request): number {
	return arrivals.get(request) ?? performance.now();
}

/** `request`, which stands for `original`, as arrived when `original` did. */
export function arrivedAs(request: Request, original: Request): Request {
	let at = arrivals.get(original);
	if (at !== undefined) arrivals.set(request, at);
	return request;
}
const AI_PROXY_PREFIX = `${AI_PROXY_PATH}/`;

export function serverIdleTimeoutSeconds(holdMs: number): number {
	let handoverSeconds = Math.ceil(Math.max(0, holdMs) / 1_000) + HANDOVER_IDLE_MARGIN_SECONDS;
	return Math.min(MAX_IDLE_TIMEOUT_SECONDS, Math.max(MIN_IDLE_TIMEOUT_SECONDS, handoverSeconds));
}

export function isUnlimitedTimeoutPath(pathname: string): boolean {
	return pathname.startsWith(AI_PROXY_PREFIX) || UNLIMITED_EXACT_PATHS.has(pathname);
}

export function applyRequestTimeout(
	request: Request,
	server: Pick<Server<unknown>, "timeout">,
): void {
	let pathname: string;
	try {
		pathname = new URL(request.url).pathname;
	} catch {
		return;
	}
	if (isUnlimitedTimeoutPath(pathname)) server.timeout(request, 0);
	let bounded = BOUNDED_EXACT_PATHS.get(pathname);
	if (bounded !== undefined) {
		arrivals.set(request, performance.now());
		server.timeout(request, bounded);
	}
}
