import { describe, expect, it } from "bun:test";

import { renewedCredential } from "./planner";

/** Credentials Chopin issues in turn, `undefined` for a request it didn't answer. */
function issuer(answers: Array<string | undefined>) {
	let asked = 0;
	return {
		get asked() {
			return asked;
		},
		issue: async () => {
			asked++;
			return answers.shift();
		},
	};
}

async function until(check: () => boolean, ms = 2_000): Promise<void> {
	for (let waited = 0; !check(); waited += 5) {
		if (waited > ms) throw new Error("timed out");
		await Bun.sleep(5);
	}
}

describe("a load backend's Planner credential", () => {
	it("is renewed before it would end, as the connector renews it, and the renewed one is current", async () => {
		let chopin = issuer(["second", "third"]);
		let credential = renewedCredential(chopin.issue, "first", { everyMs: 20 });
		try {
			expect(credential.current()).toBe("first");
			await until(() => credential.current() === "second");
			await until(() => credential.current() === "third");
			expect(credential.report()).toMatchObject({ renewed: 2, lapses: 0 });
		} finally {
			credential.stop();
		}
	});

	it("keeps the one it has when a renewal isn't answered, and asks again soon, still in time", async () => {
		let chopin = issuer([undefined, "second"]);
		let credential = renewedCredential(chopin.issue, "first", {
			everyMs: 20,
			retryMs: 20,
			lifeMs: 1_000,
		});
		try {
			await until(() => chopin.asked === 1);
			expect(credential.current()).toBe("first");
			await until(() => credential.current() === "second");
			expect(credential.report()).toEqual({ renewed: 1, retried: 1, lapses: 0 });
		} finally {
			credential.stop();
		}
	});

	it("counts a credential that ran out before a renewal was answered", async () => {
		let chopin = issuer([undefined, undefined, undefined, "second"]);
		let credential = renewedCredential(chopin.issue, "first", {
			everyMs: 20,
			retryMs: 20,
			lifeMs: 50,
		});
		try {
			await until(() => credential.current() === "second");
			expect(credential.report()).toMatchObject({ renewed: 1, retried: 3, lapses: 1 });
		} finally {
			credential.stop();
		}
	});

	it("asks for nothing once stopped", async () => {
		let chopin = issuer(["second"]);
		let credential = renewedCredential(chopin.issue, "first", { everyMs: 20 });
		credential.stop();
		await Bun.sleep(60);
		expect(chopin.asked).toBe(0);
		expect(credential.current()).toBe("first");
	});
});
