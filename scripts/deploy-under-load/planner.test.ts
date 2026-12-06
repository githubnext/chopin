import { describe, expect, it } from "bun:test";

import { renewedCredential } from "./planner";

import type { IssuedCredential } from "./planner";

/**
 * Credentials Chopin issues in turn, each made as it is answered (so its end counts from then), or
 * `undefined` for a request it didn't answer.
 */
function issuer(answers: Array<(() => IssuedCredential) | undefined>, answerAfterMs = 0) {
	let asked: number[] = [];
	return {
		get asked() {
			return asked.length;
		},
		/** When each request was made (`performance.now()`). */
		at: asked,
		issue: async () => {
			asked.push(performance.now());
			if (answerAfterMs) await Bun.sleep(answerAfterMs);
			return answers.shift()?.();
		},
	};
}

/** A credential that ends `ms` from now. */
const endingIn = (token: string, ms: number): IssuedCredential => ({
	token,
	expiresAt: Date.now() + ms,
});

async function until(check: () => boolean, ms = 2_000): Promise<void> {
	for (let waited = 0; !check(); waited += 5) {
		if (waited > ms) throw new Error("timed out");
		await Bun.sleep(5);
	}
}

/** Renewed `renewBeforeMs` before each ends, at once if that has passed; asked again after `retryMs`. */
const QUICK = { renewBeforeMs: 40, retryMs: 10, floorMs: 0 };

describe("a load backend's Planner credential", () => {
	it("is renewed before the one it holds ends, by when Chopin said it ends, and the renewed one is current", async () => {
		let chopin = issuer([() => endingIn("second", 300), () => endingIn("third", 1_000)]);
		let credential = renewedCredential(chopin.issue, endingIn("first", 60), QUICK);
		try {
			expect(credential.current()).toBe("first");
			await until(() => credential.current() === "second");
			await until(() => credential.current() === "third");
			expect(credential.report()).toEqual({ renewed: 2, retried: 0, lapses: 0 });
		} finally {
			credential.stop();
		}
	});

	it("keeps the one it has when a renewal isn't answered, and asks again soon, still in time", async () => {
		let chopin = issuer([undefined, () => endingIn("second", 1_000)]);
		let credential = renewedCredential(chopin.issue, endingIn("first", 200), QUICK);
		try {
			await until(() => chopin.asked === 1);
			expect(credential.current()).toBe("first");
			await until(() => credential.current() === "second");
			expect(credential.report()).toEqual({ renewed: 1, retried: 1, lapses: 0 });
		} finally {
			credential.stop();
		}
	});

	it("counts a credential that ended while its renewal, asked in time, was still being answered", async () => {
		// Asked 10 ms in, answered 100 ms later: the first ended at 50 ms meanwhile.
		let chopin = issuer([() => endingIn("second", 1_000)], 100);
		let credential = renewedCredential(chopin.issue, endingIn("first", 50), QUICK);
		try {
			await Bun.sleep(70);
			expect(credential.report().lapses).toBe(1);
			await until(() => credential.current() === "second");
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
			await until(() => credential.current() === "second");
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
			await until(() => chopin.asked === 2);
			expect(chopin.at[1]! - chopin.at[0]!).toBeLessThan(200);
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
		await Bun.sleep(60);
		expect(chopin.asked).toBe(0);
		expect(credential.current()).toBe("first");
	});
});
