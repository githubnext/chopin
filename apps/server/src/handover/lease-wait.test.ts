import { expect, test } from "bun:test";

import {
	acquireWhenFree,
	leaseReadFailure,
	notifyWithin,
	outlastStoppedHolder,
	writerRefusal,
} from "./lease-wait";
import { unavailable } from "../storage/errors";

import type { Lease, LeasePeek } from "../storage/model";
import type { LeaseStore } from "../storage/port";

function lease(owner: string, fencing = 1): Lease {
	return { name: "chopin:writer", owner, fencing, expiresAt: new Date(Date.now() + 30_000) };
}

/** A lease store whose lease is held until `free()`, counting what each call would have cost. */
function store() {
	let state = { held: true, missing: false };
	let calls = { peek: 0, acquire: 0 };
	let contested = 0;
	let value: LeaseStore = {
		async peek(): Promise<LeasePeek | undefined> {
			calls.peek++;
			if (state.missing) return undefined;
			return { lease: lease("old"), free: !state.held, leftMs: state.held ? 30_000 : 0 };
		},
		async acquire(_name, owner) {
			calls.acquire++;
			if (contested > 0) {
				contested--;
				return undefined;
			}
			return state.held ? undefined : lease(owner, 2);
		},
		async renew() {
			throw new Error("a waiting process renews nothing");
		},
		async release() {
			throw new Error("a waiting process releases nothing");
		},
	};
	return {
		value,
		calls,
		free: () => (state.held = false),
		never: () => (state.missing = true, state.held = false),
		contest: (times: number) => (contested = times),
	};
}

const WAIT = { name: "chopin:writer", owner: "new", ttlMs: 30_000, pollMs: 10 };

test("it reads the lease with plain reads, and takes it only once a read shows it free", async () => {
	let leases = store();
	let controller = new AbortController();
	let acquiring = acquireWhenFree(leases.value, { ...WAIT, signal: controller.signal });
	await Bun.sleep(100);
	expect(leases.calls.peek).toBeGreaterThanOrEqual(5);
	expect(leases.calls.acquire).toBe(0);
	leases.free();
	let taken = await acquiring;
	expect(taken).toMatchObject({ owner: "new", fencing: 2 });
	expect(leases.calls.acquire).toBe(1);
});

test("it sees a release within one poll interval", async () => {
	let leases = store();
	let acquiring = acquireWhenFree(leases.value, {
		...WAIT,
		pollMs: 100,
		signal: new AbortController().signal,
	});
	await Bun.sleep(150);
	let released = performance.now();
	leases.free();
	await acquiring;
	expect(performance.now() - released).toBeLessThan(150);
});

test("a lease that was never taken is taken at once", async () => {
	let leases = store();
	leases.never();
	expect(await acquireWhenFree(leases.value, { ...WAIT, signal: new AbortController().signal }))
		.toMatchObject({ owner: "new" });
	expect(leases.calls.peek).toBe(1);
});

test("when another process wins the race the wait goes on", async () => {
	let leases = store();
	leases.free();
	leases.contest(2);
	let taken = await acquireWhenFree(leases.value, {
		...WAIT,
		signal: new AbortController().signal,
	});
	expect(taken).toBeDefined();
	expect(leases.calls.acquire).toBe(3);
});

test("it says once who holds the lease, and keeps waiting through a failed read", async () => {
	let leases = store();
	let announced: Lease[] = [];
	let failures: unknown[] = [];
	let fail = true;
	let peek = leases.value.peek.bind(leases.value);
	leases.value.peek = async name => {
		if (fail) {
			fail = false;
			throw new Error("connection reset");
		}
		return peek(name);
	};
	let acquiring = acquireWhenFree(leases.value, {
		...WAIT,
		signal: new AbortController().signal,
		waiting: holder => announced.push(holder),
		failed: error => failures.push(error),
	});
	await Bun.sleep(80);
	leases.free();
	await acquiring;
	expect(failures).toHaveLength(1);
	expect(announced).toHaveLength(1);
	expect(announced[0]).toMatchObject({ owner: "old" });
});

test("aborting ends the wait without a lease and without ever locking", async () => {
	let leases = store();
	let controller = new AbortController();
	let acquiring = acquireWhenFree(leases.value, { ...WAIT, signal: controller.signal });
	await Bun.sleep(30);
	controller.abort();
	expect(await acquiring).toBeUndefined();
	expect(leases.calls.acquire).toBe(0);
});

/**
 * A lease held by "old" until `expiresAt` on storage's clock, which runs `behindMs` behind this
 * process's; `renew` moves it on, and a holder that stopped lets it lapse.
 */
function heldUntil(leftMs: number, behindMs = 0) {
	let storageNow = () => Date.now() - behindMs;
	let held = { expiresAt: new Date(storageNow() + leftMs) };
	let calls = { acquire: 0 };
	let value: LeaseStore = {
		async peek() {
			let left = Math.max(0, held.expiresAt.getTime() - storageNow());
			return {
				lease: { ...lease("old"), expiresAt: held.expiresAt },
				free: left === 0,
				leftMs: left,
			};
		},
		async acquire(_name, owner) {
			calls.acquire++;
			return held.expiresAt.getTime() <= storageNow() ? lease(owner, 2) : undefined;
		},
		async renew() {
			throw new Error("unused");
		},
		async release() {
			throw new Error("unused");
		},
	};
	return { value, calls, renew: (ms: number) => (held.expiresAt = new Date(storageNow() + ms)) };
}

const OUTLAST = { name: "chopin:writer", owner: "new", ttlMs: 30_000, pollMs: 10, graceMs: 50 };

test("a lease a stopped holder left is waited out, saying how long at most, and then taken", async () => {
	let leases = heldUntil(200);
	let waited: number[] = [];
	let started = performance.now();
	let holders: Lease[] = [];
	let taken = await outlastStoppedHolder(leases.value, {
		...OUTLAST,
		waiting: (left, holder) => {
			waited.push(left);
			holders.push(holder);
		},
	});
	expect(taken).toMatchObject({ owner: "new", fencing: 2 });
	expect(waited).toHaveLength(1);
	expect(holders.map(holder => holder.owner)).toEqual(["old"]);
	expect(waited[0]).toBeGreaterThan(100);
	expect(waited[0]).toBeLessThanOrEqual(200);
	expect(performance.now() - started).toBeGreaterThanOrEqual(150);
});

test("a lease its holder keeps renewing is still held after the wait, and isn't taken", async () => {
	let leases = heldUntil(100);
	let renewing = setInterval(() => leases.renew(100), 40);
	try {
		expect(await outlastStoppedHolder(leases.value, OUTLAST)).toBeUndefined();
	} finally {
		clearInterval(renewing);
	}
});

test("a lease that is free is taken at once, with no wait", async () => {
	let leases = heldUntil(0);
	let waited: number[] = [];
	expect(
		await outlastStoppedHolder(leases.value, { ...OUTLAST, waiting: left => waited.push(left) }),
	)
		.toMatchObject({ owner: "new" });
	expect(waited).toEqual([]);
});

test("the wait is never longer than the lease lives, whatever the clocks say", async () => {
	let leases = heldUntil(10 * 60_000);
	let waited: number[] = [];
	let controller = { ...OUTLAST, ttlMs: 100, waiting: (left: number) => waited.push(left) };
	expect(await outlastStoppedHolder(leases.value, controller)).toBeUndefined();
	expect(waited).toEqual([100]);
});

test("the wait goes by storage's clock: a process whose own runs ahead still waits a stopped holder out", async () => {
	// Storage's clock is 10 seconds behind this process's: by this one's, the lease ran out long ago.
	let leases = heldUntil(200, 10_000);
	let waited: number[] = [];
	expect(
		await outlastStoppedHolder(leases.value, { ...OUTLAST, waiting: left => waited.push(left) }),
	)
		.toMatchObject({ owner: "new" });
	expect(waited[0]).toBeGreaterThan(100);
});

test("a process refused the writer lease is told until when it's held, or that it's free now, and what to do", () => {
	let expiresAt = new Date("2026-12-06T10:45:31.204Z");
	let held = {
		lease: { name: "chopin:writer", owner: "old", fencing: 1, expiresAt },
		free: false,
		leftMs: 20_000,
	};
	expect(writerRefusal(held, 30_000)).toBe(
		"another Chopin instance is running and still renews the database's writer lease, held until 2026-12-06T10:45:31.204Z: stop it, or start this one with HANDOVER=wait to take over once it stops.",
	);
	// Let go of between the refusal and the read: whatever time storage keeps is not a holding.
	let released = {
		...held,
		lease: { ...held.lease, expiresAt: new Date(0) },
		free: true,
		leftMs: 0,
	};
	expect(writerRefusal(released, 30_000)).toBe(
		"another Chopin instance held the database's writer lease, and has let it go since: start this one again now.",
	);
	expect(writerRefusal(undefined, 30_000)).toBe(
		"another Chopin instance owns the database, and its writer lease couldn't be read: start this one again in 30 seconds, or start it with HANDOVER=wait to wait for the lease.",
	);
});

test("a read still in flight when the wait ends takes nothing, though it finds the lease free", async () => {
	let leases = store();
	leases.free();
	let peek = leases.value.peek.bind(leases.value);
	leases.value.peek = async name => {
		await Bun.sleep(40);
		return peek(name);
	};
	let controller = new AbortController();
	let acquiring = acquireWhenFree(leases.value, { ...WAIT, signal: controller.signal });
	await Bun.sleep(10);
	controller.abort();
	expect(await acquiring).toBeUndefined();
	expect(leases.calls.acquire).toBe(0);
});

test("a failed read of the lease is told in storage's own words, never the driver's", () => {
	let driver = new Error("connect ECONNREFUSED postgres://chopin:s3cret@db.internal:5432/chopin");
	expect(leaseReadFailure(unavailable("read storage lease", driver))).toBe(
		"unavailable: read storage lease",
	);
	expect(leaseReadFailure(driver)).toBe("Error");
});

test("wakes immediately on a release notification without waiting out a long poll interval, and tears down the watcher", async () => {
	let leases = store();
	let listeners = new Set<() => void>();
	let unwatched = 0;
	leases.value.watch = async (_name, onRelease) => {
		listeners.add(onRelease);
		return async () => {
			unwatched++;
			listeners.delete(onRelease);
		};
	};
	let acquiring = acquireWhenFree(leases.value, {
		...WAIT,
		pollMs: 5_000,
		signal: new AbortController().signal,
	});
	await Bun.sleep(30);
	let released = performance.now();
	leases.free();
	for (let notify of listeners) notify();
	let taken = await acquiring;
	expect(taken).toMatchObject({ owner: "new", fencing: 2 });
	expect(performance.now() - released).toBeLessThan(200);
	expect(unwatched).toBe(1);
	expect(listeners.size).toBe(0);
});

test("a wakeup while a writer still owns the lease never calls acquire or takes over", async () => {
	let leases = store();
	let listeners = new Set<() => void>();
	leases.value.watch = async (_name, onRelease) => {
		listeners.add(onRelease);
		return async () => {
			listeners.delete(onRelease);
		};
	};
	let controller = new AbortController();
	let acquiring = acquireWhenFree(leases.value, {
		...WAIT,
		pollMs: 5_000,
		signal: controller.signal,
	});
	await Bun.sleep(30);
	let peeksBefore = leases.calls.peek;
	// Spurious notification while the current writer still holds the lease.
	for (let notify of listeners) notify();
	await Bun.sleep(40);
	expect(leases.calls.peek).toBeGreaterThan(peeksBefore);
	expect(leases.calls.acquire).toBe(0);
	controller.abort();
	expect(await acquiring).toBeUndefined();
	expect(listeners.size).toBe(0);
});

test("a notification arriving while peek is in flight is not missed and triggers an immediate re-check", async () => {
	let leases = store();
	let listeners = new Set<() => void>();
	leases.value.watch = async (_name, onRelease) => {
		listeners.add(onRelease);
		return async () => {
			listeners.delete(onRelease);
		};
	};
	let releasePeek!: () => void;
	let firstPeekStarted = Promise.withResolvers<void>();
	let peekGate = new Promise<void>(resolve => {
		releasePeek = resolve;
	});
	let first = true;
	let origPeek = leases.value.peek.bind(leases.value);
	leases.value.peek = async name => {
		if (first) {
			first = false;
			firstPeekStarted.resolve();
			await peekGate;
			return { lease: lease("old"), free: false, leftMs: 30_000 };
		}
		return origPeek(name);
	};
	let acquiring = acquireWhenFree(leases.value, {
		...WAIT,
		pollMs: 5_000,
		signal: new AbortController().signal,
	});
	await firstPeekStarted.promise;
	// Lease is freed and notification fires BEFORE the stale first peek resolves!
	leases.free();
	for (let notify of listeners) notify();
	let started = performance.now();
	releasePeek();
	let taken = await acquiring;
	expect(taken).toMatchObject({ owner: "new", fencing: 2 });
	expect(performance.now() - started).toBeLessThan(200);
});

test("falls back to polling when setting up the release watcher fails", async () => {
	let leases = store();
	let watchFailures: unknown[] = [];
	leases.value.watch = async () => {
		throw new Error("listen unavailable");
	};
	let acquiring = acquireWhenFree(leases.value, {
		...WAIT,
		pollMs: 15,
		signal: new AbortController().signal,
		watchFailed: err => watchFailures.push(err),
	});
	await Bun.sleep(40);
	leases.free();
	expect(await acquiring).toMatchObject({ owner: "new", fencing: 2 });
	expect(watchFailures).toHaveLength(1);
});

test("a stalled release watcher setup never delays the initial peek or lease acquisition", async () => {
	let leases = store();
	leases.free();
	let stopCalled = 0;
	let resolveWatch = Promise.withResolvers<() => Promise<void>>();
	leases.value.watch = () => resolveWatch.promise;
	let started = performance.now();
	let taken = await acquireWhenFree(leases.value, {
		...WAIT,
		pollMs: 5_000,
		signal: new AbortController().signal,
	});
	expect(taken).toMatchObject({ owner: "new", fencing: 2 });
	expect(performance.now() - started).toBeLessThan(200);
	// Late watcher resolution after lease acquisition tears itself down cleanly.
	resolveWatch.resolve(async () => {
		stopCalled++;
	});
	await Bun.sleep(10);
	expect(stopCalled).toBe(1);
});

test("a stalled release watcher teardown never blocks returning a newly acquired lease", async () => {
	let leases = store();
	let listeners = new Set<() => void>();
	let teardownStarted = Promise.withResolvers<void>();
	let releaseTeardown = Promise.withResolvers<void>();
	leases.value.watch = async (_name, onRelease) => {
		listeners.add(onRelease);
		return async () => {
			teardownStarted.resolve();
			await releaseTeardown.promise;
		};
	};
	let acquiring = acquireWhenFree(leases.value, {
		...WAIT,
		pollMs: 5_000,
		signal: new AbortController().signal,
	});
	await Bun.sleep(30);
	let releasedAt = performance.now();
	leases.free();
	for (let notify of listeners) notify();
	let taken = await acquiring;
	expect(taken).toMatchObject({ owner: "new", fencing: 2 });
	expect(performance.now() - releasedAt).toBeLessThan(200);
	await teardownStarted.promise;
	releaseTeardown.resolve();
});

test("notifyWithin returns within its bound on a stalled notification and swallows late failures", async () => {
	let rejectLate!: (error: Error) => void;
	let stalled = new Promise<void>((_, reject) => {
		rejectLate = reject;
	});
	let started = performance.now();
	await notifyWithin(() => stalled, 40);
	let elapsed = performance.now() - started;
	expect(elapsed).toBeGreaterThanOrEqual(30);
	expect(elapsed).toBeLessThan(200);
	// Late rejection after the timeout bound must not become an unhandled rejection.
	rejectLate(new Error("stalled notify eventually failed"));
	await Bun.sleep(10);

	// Immediate rejection is also swallowed without blocking.
	let fastStart = performance.now();
	await notifyWithin(() => Promise.reject(new Error("queue full")), 200);
	expect(performance.now() - fastStart).toBeLessThan(100);
});
