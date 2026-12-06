import { describe, expect, it } from "bun:test";

import { runClaim, runClaimValue, sameAttempt } from "./launch-token-read";

describe("a token's run claim", () => {
	it("names a run, and the attempt of it the token was minted for", () => {
		expect(runClaim("run-1")).toEqual({ runId: "run-1" });
		expect(runClaim("run-1#1")).toEqual({ runId: "run-1", attempt: 1 });
		expect(runClaim("run-1#12")).toEqual({ runId: "run-1", attempt: 12 });
		expect(runClaimValue("run-1")).toBe("run-1");
		expect(runClaimValue("run-1", 3)).toBe("run-1#3");
		expect(runClaim(runClaimValue("run-1", 3))).toEqual({ runId: "run-1", attempt: 3 });
	});

	it("names nothing when its attempt is malformed, rather than the run's first attempt", () => {
		for (
			let value of [
				"",
				"#2",
				"run-1#",
				"run-1#x",
				"run-1#-1",
				"run-1#0",
				"run-1#01",
				"run-1#1.5",
				"run-1#2#3",
				"run-1##2",
				"run-1# 2",
				"run-1#99999999999999999",
			]
		) {
			expect(runClaim(value)).toBeUndefined();
		}
	});

	it("is honored only for the run's attempt it names, one that names none only on the first", () => {
		// Every pairing of what a token says and what the run is at now.
		let said = [undefined, 1, 2, 3];
		let now = [undefined, 1, 2, 3];
		let honored: string[] = [];
		for (let claim of said) {
			for (let run of now) if (sameAttempt(claim, run)) honored.push(`${claim}->${run}`);
		}
		expect(honored).toEqual([
			// A build's, which never starts again, and a token minted before attempts were kept, while the
			// run is on its first attempt.
			"undefined->undefined",
			"undefined->1",
			"1->1",
			"2->2",
			"3->3",
		]);
	});
});
