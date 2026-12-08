import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";

import { renewedCredential } from "./planner";

import type { IssuedCredential } from "./planner";

/**
 * Credentials Chopin issues in turn, each made as it is answered (so its end counts from then), or
 * `undefined` for a request it didn't answer.
 */
function issuer(
	answers: Array<(() => IssuedCredential | Promise<IssuedCredential | undefined>) | undefined>,
) {
	let asked: number[] = [];
	return {
		get asked() {
			return asked.length;
		},
		/** When each request was made (`Date.now()` under fake timers). */
		at: asked,
		issue: async () => {
			asked.push(Date.now());
			return await answers.shift()?.();
		},
	};
}

/** A credential that ends `ms` from now. */
const endingIn = (token: string, ms: number): IssuedCredential => ({
	token,
	expiresAt: Date.now() + ms,
});

/** Flush microtasks after an async renewal resolves. */
async function flush(): Promise<void> {
	for (let i = 0; i < 6; i++) await Promise.resolve();
}

/** Advance fake timers by `ms` and drain the microtasks any fired async renewal queued. */
async function advance(ms: number): Promise<void> {
	jest.advanceTimersByTime(ms);
	await flush();
}

/** Renewed `renewBeforeMs` before each ends, at once if that has passed; asked again after `retryMs`. */
const QUICK = { renewBeforeMs: 40, retryMs: 10, floorMs: 0 };

describe("a load backend's Planner credential", () => {
	beforeEach(() => {
		jest.useFakeTimers();
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	it("is renewed before the one it holds ends, by when Chopin said it ends, and the renewed one is current", async () => {
		let chopin = issuer([() => endingIn("second", 300), () => endingIn("third", 1_000)]);
		let credential = renewedCredential(chopin.issue, endingIn("first", 60), QUICK);
		try {
			expect(credential.current()).toBe("first");
			await advance(19);
			expect(credential.current()).toBe("first");
			await advance(1);
			expect(credential.current()).toBe("second");
			await advance(259);
			expect(credential.current()).toBe("second");
			await advance(1);
			expect(credential.current()).toBe("third");
			expect(credential.report()).toEqual({ renewed: 2, retried: 0, lapses: 0 });
		} finally {
			credential.stop();
		}
	});

	it("keeps the one it has when a renewal isn't answered, and asks again soon, still in time", async () => {
		let chopin = issuer([undefined, () => endingIn("second", 1_000)]);
		let credential = renewedCredential(chopin.issue, endingIn("first", 200), QUICK);
		try {
			await advance(159);
			expect(chopin.asked).toBe(0);
			await advance(1);
			expect(chopin.asked).toBe(1);
			expect(credential.current()).toBe("first");
			await advance(9);
			expect(chopin.asked).toBe(1);
			expect(credential.current()).toBe("first");
			await advance(1);
			expect(chopin.asked).toBe(2);
			expect(credential.current()).toBe("second");
			expect(credential.report()).toEqual({ renewed: 1, retried: 1, lapses: 0 });
		} finally {
			credential.stop();
		}
	});

	it("counts a credential that ended while its renewal, asked in time, was still being answered", async () => {
		let answer = Promise.withResolvers<IssuedCredential>();
		let chopin = issuer([() => answer.promise]);
		let credential = renewedCredential(chopin.issue, endingIn("first", 50), QUICK);
		try {
			await advance(10);
			expect(chopin.asked).toBe(1);
			expect(credential.report().lapses).toBe(0);
			await advance(60);
			expect(credential.report().lapses).toBe(1);
			// Reading again does not double-count the same expired credential.
			expect(credential.current()).toBe("first");
			expect(credential.report().lapses).toBe(1);
			answer.resolve(endingIn("second", 1_000));
			await flush();
			expect(credential.current()).toBe("second");
			expect(credential.report()).toEqual({ renewed: 1, retried: 0, lapses: 1 });
		} finally {
			credential.stop();
		}
	});

	it("counts one that ended between a renewal that wasn't answered and one that was", async () => {
		let chopin = issuer([undefined, () => endingIn("second", 1_000)]);
		let credential = renewedCredential(chopin.issue, endingIn("first", 50), {
			...QUICK,
			retryMs: 60,
		});
		try {
			await advance(10);
			expect(chopin.asked).toBe(1);
			expect(credential.current()).toBe("first");
			await advance(60);
			expect(chopin.asked).toBe(2);
			expect(credential.current()).toBe("second");
			expect(credential.report()).toEqual({ renewed: 1, retried: 1, lapses: 1 });
		} finally {
			credential.stop();
		}
	});

	it("asks again for a renewal that wasn't answered after its retry time, not the floor kept for one just issued", async () => {
		let chopin = issuer([undefined, () => endingIn("second", 10_000)]);
		// Its renewal is due at once, so it waits the floor (300 ms) for the first; the retry is 20 ms.
		let credential = renewedCredential(chopin.issue, endingIn("first", 10), {
			renewBeforeMs: 40,
			retryMs: 20,
			floorMs: 300,
		});
		try {
			await advance(299);
			expect(chopin.asked).toBe(0);
			await advance(1);
			expect(chopin.asked).toBe(1);
			await advance(19);
			expect(chopin.asked).toBe(1);
			await advance(1);
			expect(chopin.asked).toBe(2);
			expect(chopin.at[1]! - chopin.at[0]!).toBe(20);
		} finally {
			credential.stop();
		}
	});

	it("asks for nothing once stopped", async () => {
		let chopin = issuer([() => endingIn("second", 1_000)]);
		let credential = renewedCredential(chopin.issue, endingIn("first", 1_000), {
			...QUICK,
			renewBeforeMs: 980,
		});
		credential.stop();
		await advance(1_000);
		expect(chopin.asked).toBe(0);
		expect(credential.current()).toBe("first");

		// An in-flight renewal that resolves (or fails unanswered) after stop() neither replaces the credential nor schedules again.
		let pending = Promise.withResolvers<IssuedCredential | undefined>();
		let late = issuer([() => pending.promise, () => endingIn("third", 1_000)]);
		let stoppedInFlight = renewedCredential(late.issue, endingIn("first", 100), QUICK);
		await advance(60);
		expect(late.asked).toBe(1);
		stoppedInFlight.stop();
		pending.resolve(endingIn("second", 100));
		await flush();
		await advance(1_000);
		expect(late.asked).toBe(1);
		expect(stoppedInFlight.current()).toBe("first");
		expect(stoppedInFlight.report().renewed).toBe(0);
		expect(stoppedInFlight.report().retried).toBe(0);

		let unanswered = Promise.withResolvers<IssuedCredential | undefined>();
		let lateRetry = issuer([() => unanswered.promise, () => endingIn("third", 1_000)]);
		let stoppedBeforeRetry = renewedCredential(lateRetry.issue, endingIn("first", 100), QUICK);
		await advance(60);
		expect(lateRetry.asked).toBe(1);
		stoppedBeforeRetry.stop();
		unanswered.resolve(undefined);
		await flush();
		await advance(1_000);
		expect(lateRetry.asked).toBe(1);
		expect(stoppedBeforeRetry.current()).toBe("first");
		expect(stoppedBeforeRetry.report().renewed).toBe(0);
		expect(stoppedBeforeRetry.report().retried).toBe(0);
	});
});
