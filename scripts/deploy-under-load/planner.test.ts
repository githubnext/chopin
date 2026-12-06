import { describe, expect, it } from "bun:test";

import { renewedCredential } from "./planner";

/** A machine whose credentials Chopin issues in turn, `undefined` for one it couldn't answer. */
function machine(answers: Array<string | undefined>) {
	let asked = 0;
	return {
		get asked() {
			return asked;
		},
		credential: async (_document: string) => {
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
		let issuing = machine(["second", "third"]);
		let credential = renewedCredential(issuing, "doc", "first", { everyMs: 20 });
		try {
			expect(credential.current()).toBe("first");
			await until(() => credential.current() === "second");
			await until(() => credential.current() === "third");
		} finally {
			credential.stop();
		}
	});

	it("keeps the one it has when a renewal isn't answered, and asks again soon", async () => {
		let issuing = machine([undefined, "second"]);
		let credential = renewedCredential(issuing, "doc", "first", { everyMs: 20, retryMs: 20 });
		try {
			await until(() => issuing.asked === 1);
			expect(credential.current()).toBe("first");
			await until(() => credential.current() === "second");
			expect(issuing.asked).toBe(2);
		} finally {
			credential.stop();
		}
	});

	it("asks for nothing once stopped", async () => {
		let issuing = machine(["second"]);
		let credential = renewedCredential(issuing, "doc", "first", { everyMs: 20 });
		credential.stop();
		await Bun.sleep(60);
		expect(issuing.asked).toBe(0);
		expect(credential.current()).toBe("first");
	});
});
