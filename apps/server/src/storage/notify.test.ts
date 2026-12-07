import { expect, test } from "bun:test";

import { notifyWithin } from "./notify";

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
