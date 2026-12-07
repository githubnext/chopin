import { expect, spyOn, test } from "bun:test";

import { DeferredWarm } from "./deferred-warm";

test("warms immediately when not deferring", () => {
	let warmed: string[] = [];
	let gate = new DeferredWarm(key => warmed.push(key));
	gate.request("u1");
	gate.request("u2");
	expect(warmed).toEqual(["u1", "u2"]);
});

test("defers, deduplicates, and flushes queued warms after delayMs", async () => {
	let warmed: string[] = [];
	let gate = new DeferredWarm(key => warmed.push(key));
	gate.defer(40);
	gate.request("u1");
	gate.request("u2");
	gate.request("u1");
	expect(warmed).toEqual([]);
	await Bun.sleep(60);
	expect(warmed).toEqual(["u1", "u2"]);
	// Subsequent requests warm immediately once deferral ends.
	gate.request("u3");
	expect(warmed).toEqual(["u1", "u2", "u3"]);
});

test("drains queued warms one per stepMs when paced, and stops immediately on cancel()", async () => {
	let warmed: Array<{ key: string; at: number }> = [];
	let t0 = performance.now();
	let gate = new DeferredWarm(key => warmed.push({ key, at: performance.now() - t0 }));
	gate.defer(30, 35);
	gate.request("u1");
	gate.request("u2");
	gate.request("u3");
	await Bun.sleep(45);
	expect(warmed.map(w => w.key)).toEqual(["u1"]);
	await Bun.sleep(90);
	expect(warmed.map(w => w.key)).toEqual(["u1", "u2", "u3"]);
	expect(warmed[2]!.at - warmed[0]!.at).toBeGreaterThanOrEqual(50);

	// Cancelling mid-drain stops remaining keys from warming.
	warmed.length = 0;
	gate.defer(20, 40);
	gate.request("u4");
	gate.request("u5");
	await Bun.sleep(30);
	expect(warmed.map(w => w.key)).toEqual(["u4"]);
	gate.cancel();
	await Bun.sleep(60);
	expect(warmed.map(w => w.key)).toEqual(["u4"]);
});

test("caps queued keys while deferring and clears without warming on cancel()", async () => {
	let warmed: string[] = [];
	let gate = new DeferredWarm(key => warmed.push(key), 2);
	gate.defer(40);
	gate.request("u1");
	gate.request("u2");
	gate.request("u3");
	gate.flush();
	expect(warmed).toEqual(["u1", "u2"]);

	warmed.length = 0;
	gate.defer(40);
	gate.request("u4");
	gate.cancel();
	await Bun.sleep(60);
	expect(warmed).toEqual([]);
});

test("continues timer-driven paced draining and clears deferring when a warm callback throws", async () => {
	let seen: string[] = [];
	let done = Promise.withResolvers<void>();
	let logged: unknown[][] = [];
	let errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
		logged.push(args);
	});
	try {
		let gate = new DeferredWarm(key => {
			seen.push(key);
			if (key === "boom") throw new Error("timer boom");
			if (key === "ok") done.resolve();
		});
		gate.defer(10, 15);
		gate.request("boom");
		gate.request("ok");
		let outcome = await Promise.race([
			done.promise.then(() => "drained" as const),
			Bun.sleep(2_000).then(() => "timed-out" as const),
		]);
		expect(outcome).toBe("drained");
		expect(seen).toEqual(["boom", "ok"]);
		expect(logged).toHaveLength(1);
		expect(logged[0]![0]).toBe("chopin: deferred warm failed -");
		expect(logged[0]![1]).toBeInstanceOf(Error);
		// Deferring has cleared, so a later request warms immediately.
		gate.request("after");
		expect(seen).toEqual(["boom", "ok", "after"]);
	} finally {
		errorSpy.mockRestore();
	}
});

test("clears deferring and keeps flushing safe even if a warm callback throws", () => {
	let seen: string[] = [];
	let throwing = new DeferredWarm(key => {
		seen.push(key);
		if (key === "bad") throw new Error("sync throw");
	});
	throwing.defer(100, 10);
	throwing.request("bad");
	throwing.request("after");
	expect(() => throwing.flush()).toThrow("sync throw");
	// After flush exits, deferring is cleared and new requests run immediately.
	throwing.request("next");
	expect(seen).toEqual(["bad", "next"]);
});
