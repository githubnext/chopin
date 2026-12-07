import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";

import { WriterLease } from "./writer-lease";

import type { Lease } from "./model";
import type { LeaseStore } from "./port";

/** A lease as the database gives it: its expiry by the database's clock, a minute from now. */
function lease(expiresAt = new Date(Date.now() + 60_000)): Lease {
	return { name: "chopin:writer", owner: "writer", fencing: 1, expiresAt };
}

function leases(renew: LeaseStore["renew"]): LeaseStore {
	return {
		peek: async () => undefined,
		acquire: async () => undefined,
		renew,
		release: async () => true,
	};
}

describe("WriterLease", () => {
	let quiet: ReturnType<typeof spyOn>[] = [];
	beforeEach(() => {
		quiet = [
			spyOn(console, "error").mockImplementation(() => {}),
			spyOn(console, "warn").mockImplementation(() => {}),
		];
	});
	afterEach(() => {
		for (let spy of quiet) spy.mockRestore();
	});

	it("holds the lease only while it is held, before its deadline and until it is stopped to be released", async () => {
		let writer = new WriterLease(
			leases(async () => undefined),
			{ ttlMs: 80, renewMs: 1_000, safetyMs: 20, retryMs: 1_000 },
			() => {},
		);
		expect(writer.holds()).toBe(false);
		writer.hold(lease());
		expect(writer.holds()).toBe(true);
		await Bun.sleep(70);
		expect(writer.holds()).toBe(false);

		writer.hold(lease());
		expect(writer.holds()).toBe(true);
		await writer.stop();
		expect(writer.held).toBeDefined();
		expect(writer.holds()).toBe(false);
	});

	it("ends its hold at the deadline even when the wall clock steps back meanwhile", async () => {
		let writer = new WriterLease(
			leases(async () => undefined),
			{ ttlMs: 80, renewMs: 1_000, safetyMs: 20, retryMs: 1_000 },
			() => {},
		);
		writer.hold(lease());
		// The machine's clock is set back an hour, as a time sync can.
		setSystemTime(new Date(Date.now() - 3_600_000));
		try {
			await Bun.sleep(70);
			expect(writer.holds()).toBe(false);
		} finally {
			setSystemTime();
		}
	});

	it("ends its hold at its deadline by the wall clock after a suspend, though the monotonic clock says there's time left and the database's clock runs ahead", async () => {
		let writer = new WriterLease(
			leases(async () => undefined),
			{ ttlMs: 60_000, renewMs: 60_000, safetyMs: 5_000, retryMs: 60_000 },
			() => {},
		);
		// The database's clock is two minutes ahead of this machine's, so its expiry reads three minutes away.
		writer.hold(lease(new Date(Date.now() + 180_000)));
		expect(writer.holds()).toBe(true);
		// The machine was suspended for a minute: the wall clock moved on, the monotonic didn't.
		setSystemTime(new Date(Date.now() + 60_000));
		try {
			expect(writer.holds()).toBe(false);
		} finally {
			setSystemTime();
		}
	});

	it("counts a suspend while it reads its clocks toward the deadline, so it never holds a lease the database has let go", () => {
		let writer = new WriterLease(
			leases(async () => undefined),
			{ ttlMs: 60_000, renewMs: 60_000, safetyMs: 5_000, retryMs: 60_000 },
			() => {},
		);
		let acquired = lease();
		// The machine is suspended for a minute while hold() reads its two clocks, after the database
		// granted the lease: the wall clock moves on, the monotonic clock doesn't.
		let suspended = spyOn(performance, "now");
		let steady = performance.now();
		suspended.mockImplementationOnce(() => {
			setSystemTime(new Date(Date.now() + 60_000));
			return steady;
		});
		try {
			writer.hold(acquired);
			expect(writer.holds()).toBe(false);
		} finally {
			suspended.mockRestore();
			setSystemTime();
		}
	});

	it("counts a suspend while it checks its deadline, so a held lease past its time isn't held", () => {
		let writer = new WriterLease(
			leases(async () => undefined),
			{ ttlMs: 60_000, renewMs: 60_000, safetyMs: 5_000, retryMs: 60_000 },
			() => {},
		);
		writer.hold(lease());
		expect(writer.holds()).toBe(true);
		// The machine is suspended for a minute while holds() reads its two clocks: the wall clock moves
		// on, the monotonic clock doesn't.
		let suspended = spyOn(performance, "now");
		let steady = performance.now();
		suspended.mockImplementationOnce(() => {
			setSystemTime(new Date(Date.now() + 60_000));
			return steady;
		});
		try {
			expect(writer.holds()).toBe(false);
		} finally {
			suspended.mockRestore();
			setSystemTime();
		}
	});

	it("holds the lease by its own clocks, whatever the database's clock says its expiry is", () => {
		let writer = new WriterLease(
			leases(async () => undefined),
			{ ttlMs: 60_000, renewMs: 60_000, safetyMs: 5_000, retryMs: 60_000 },
			() => {},
		);
		// The database's clock is two minutes behind this machine's.
		writer.hold(lease(new Date(Date.now() - 60_000)));
		expect(writer.holds()).toBe(true);
	});

	it("does not arm a new safety deadline when a renewal succeeds after stopping", async () => {
		let renewal = Promise.withResolvers<Lease | undefined>();
		let sent = Promise.withResolvers<void>();
		let lost = 0;
		let writer = new WriterLease(
			leases(() => {
				sent.resolve();
				return renewal.promise;
			}),
			{ ttlMs: 80, renewMs: 10, safetyMs: 20, retryMs: 10 },
			() => lost++,
		);
		writer.hold(lease());
		writer.start();
		await sent.promise;

		let stopping = writer.stop();
		renewal.resolve(lease());
		await stopping;
		await Bun.sleep(160);

		expect(lost).toBe(0);
		expect(writer.held).toBeDefined();
	});

	it("makes no further renewal attempt once stopped while a failed renewal waits to retry", async () => {
		let attempts = 0;
		let sent = Promise.withResolvers<void>();
		let renewal = Promise.withResolvers<Lease | undefined>();
		let writer = new WriterLease(
			leases(() => {
				attempts++;
				sent.resolve();
				return renewal.promise;
			}),
			{ ttlMs: 10_000, renewMs: 20, safetyMs: 100, retryMs: 30 },
			() => {},
		);
		writer.hold(lease());
		writer.start();
		await sent.promise;
		// Rejecting here lets WriterLease's rejection handler arm its retry timer in the microtask
		// queue before stop() runs, with no timer macrotask able to interleave under load.
		renewal.reject(new Error("unavailable"));
		await renewal.promise.catch(() => {});
		await Promise.resolve();

		await writer.stop();
		await Bun.sleep(100);

		expect(attempts).toBe(1);
	});

	it("does not retry a renewal that fails while stopping", async () => {
		let attempts = 0;
		let renewal = Promise.withResolvers<Lease | undefined>();
		let sent = Promise.withResolvers<void>();
		let writer = new WriterLease(
			leases(() => {
				attempts++;
				sent.resolve();
				return renewal.promise;
			}),
			{ ttlMs: 1_000, renewMs: 20, safetyMs: 100, retryMs: 10 },
			() => {},
		);
		writer.hold(lease());
		writer.start();
		await sent.promise;

		let stopping = writer.stop();
		renewal.reject(new Error("unavailable"));
		await stopping;
		await Bun.sleep(100);

		expect(attempts).toBe(1);
	});
});
