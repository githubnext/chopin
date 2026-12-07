import { StorageError } from "../storage/errors";

import type { Lease, LeasePeek } from "../storage/model";
import type { LeaseStore } from "../storage/port";

export type LeaseWait = {
	name: string;
	/** The owner the lease is taken under once it is free. */
	owner: string;
	ttlMs: number;
	/** How long between plain reads of the lease. */
	pollMs: number;
	/** Aborting it ends the wait without a lease. */
	signal: AbortSignal;
	/** Called once, with the lease as the first read found it, when it is not free yet. */
	waiting?: (holder: Lease) => void;
	/** Called with each failed read; the wait goes on. */
	failed?: (error: unknown) => void;
	/** Called once if the optional release watcher fails or drops; polling continues either way. */
	watchFailed?: (error: unknown) => void;
};

/**
 * Waits for the lease with plain reads, then takes it.
 *
 * A read takes no lock, so polling never queues behind the holder's writes or delays them. The
 * locking `acquire` runs only once a read shows the lease released or expired, or never taken.
 * Another process may win that race, and then the wait goes on. Nothing the holder of a lease
 * arms (renewal, a deadline) exists before this returns it.
 */
export async function acquireWhenFree(
	store: LeaseStore,
	wait: LeaseWait,
): Promise<Lease | undefined> {
	let announced = false;
	let woken = false;
	let finished = false;
	let watchFailureReported = false;
	let wakeSleep: (() => void) | undefined;
	let unwatch: (() => Promise<void>) | undefined;
	let wake = () => {
		if (finished) return;
		woken = true;
		let resolve = wakeSleep;
		wakeSleep = undefined;
		resolve?.();
	};
	let reportWatchFailure = (error: unknown) => {
		if (finished || watchFailureReported) return;
		watchFailureReported = true;
		wait.watchFailed?.(error);
	};
	// Start the optional release watcher asynchronously so neither the initial `peek` nor returning
	// a newly acquired lease ever waits on LISTEN setup or teardown.
	let watchController = new AbortController();
	let onWaitAbort = () => watchController.abort();
	wait.signal.addEventListener("abort", onWaitAbort, { once: true });
	if (store.watch && !wait.signal.aborted) {
		void store.watch(wait.name, wake, watchController.signal, reportWatchFailure).then(
			stop => {
				if (finished || watchController.signal.aborted) {
					void stop().catch(() => {});
					return;
				}
				unwatch = stop;
			},
			error => {
				reportWatchFailure(error);
			},
		);
	}
	let acquired: Lease | undefined;
	try {
		while (!wait.signal.aborted) {
			woken = false;
			try {
				let found = await store.peek(wait.name);
				// A wait that ended while the read was out takes nothing, whatever it found.
				if (wait.signal.aborted) break;
				if (!found || found.free) {
					let lease = await store.acquire(wait.name, wait.owner, wait.ttlMs);
					if (lease) {
						acquired = lease;
						return lease;
					}
				} else if (!announced) {
					announced = true;
					wait.waiting?.(found.lease);
				}
			} catch (error) {
				wait.failed?.(error);
			}
			// A notification that arrived while peek/acquire was in flight triggers an immediate re-check.
			if (woken || wait.signal.aborted) continue;
			await pause(wait.pollMs, wait.signal, resolve => {
				wakeSleep = resolve;
			});
			wakeSleep = undefined;
		}
		return undefined;
	} finally {
		finished = true;
		wakeSleep = undefined;
		wait.signal.removeEventListener("abort", onWaitAbort);
		watchController.abort();
		let stop = unwatch;
		unwatch = undefined;
		if (stop) {
			// Detach teardown when returning an owned lease so a stalled listener connection can never
			// strand a newly acquired lease before its caller tracks, renews, or releases it.
			if (acquired) void stop().catch(() => {});
			else await stop().catch(() => {});
		}
	}
}

function pause(
	ms: number,
	signal: AbortSignal,
	registerWake?: (resolve: () => void) => void,
): Promise<void> {
	return new Promise(resolve => {
		let settled = false;
		let done = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		registerWake?.(done);
		let timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

/** Taking a lease whose holder may have stopped without warning (`outlastStoppedHolder`). */
export type Outlasting = {
	name: string;
	owner: string;
	/** How long a lease lives unrenewed: the longest a stopped holder can keep it. */
	ttlMs: number;
	pollMs: number;
	/** Past the time the lease said it had left, for the clocks and the last read. */
	graceMs: number;
	/** Called once, with at most how long it waits and the lease as read, when it's held as it starts. */
	waiting?: (leftMs: number, holder: Lease) => void;
	failed?: (error: unknown) => void;
};

/**
 * Takes a lease whose holder may have stopped without warning, as a server started by hand right
 * after one was killed does. Nothing renews a stopped holder's lease, so it frees by the time it
 * had left, never more than `ttlMs`: this waits up to that, plus a grace, and takes it once it
 * frees. Still held after that, a running holder renewed it, and this gives up (undefined).
 */
export async function outlastStoppedHolder(
	store: LeaseStore,
	wait: Outlasting,
): Promise<Lease | undefined> {
	let found = await store.peek(wait.name);
	if (!found || found.free) {
		let lease = await store.acquire(wait.name, wait.owner, wait.ttlMs);
		if (lease) return lease;
		found = await store.peek(wait.name);
		if (!found || found.free) return undefined;
	}
	// On storage's clock, as it judges the lease free: this process's own may be ahead or behind.
	let left = Math.min(found.leftMs, wait.ttlMs);
	wait.waiting?.(left, found.lease);
	return acquireWhenFree(store, {
		name: wait.name,
		owner: wait.owner,
		ttlMs: wait.ttlMs,
		pollMs: wait.pollMs,
		signal: AbortSignal.timeout(left + wait.graceMs),
		...(wait.failed ? { failed: wait.failed } : {}),
	});
}

/**
 * Why a process that didn't wait in standby can't start, from a plain read of the writer lease
 * taken once it gave up: held still, past the time a stopped holder could keep it, by a running
 * one that renews it, until when; free again, when its holder let it go meanwhile (storage keeps
 * no meaningful time then); or unread.
 */
export function writerRefusal(found: LeasePeek | undefined, ttlMs: number): string {
	if (found?.free) {
		return "another Chopin instance held the database's writer lease, and has let it go since: "
			+ "start this one again now.";
	}
	if (found) {
		return "another Chopin instance is running and still renews the database's writer lease, held "
			+ `until ${found.lease.expiresAt.toISOString()}: stop it, or start this one with HANDOVER=wait `
			+ "to take over once it stops.";
	}
	return "another Chopin instance owns the database, and its writer lease couldn't be read: start "
		+ `this one again in ${
			ttlMs / 1000
		} seconds, or start it with HANDOVER=wait to wait for the lease.`;
}

/**
 * Runs an advisory best-effort notification after a durable lease release, waiting at most
 * `boundMs` so a stalled reply delays shutdown by at most `boundMs` and any rejection is swallowed.
 */
export async function notifyWithin(
	notify: () => Promise<unknown>,
	boundMs: number,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let sent = Promise.resolve().then(notify).then(
		() => {},
		() => {},
	);
	await Promise.race([
		sent,
		new Promise<void>(resolve => {
			timer = setTimeout(resolve, boundMs);
		}),
	]);
	clearTimeout(timer);
}

/**
 * A failed read of the lease as a log line gives it: storage's own words for what failed, never the
 * driver's error it wraps, which can name the database's address and user.
 */
export function leaseReadFailure(error: unknown): string {
	if (error instanceof StorageError) return `${error.failure}: ${error.message}`;
	return error instanceof Error ? error.name : typeof error;
}
