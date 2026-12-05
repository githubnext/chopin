import { expect, test } from "bun:test";
import { configured } from "./config-conversation.test-fixtures";

test("POOL_RUNNER_RELEASE_MINUTES defaults to half an hour", () => {
	expect(configured().poolRunnerReleaseMs).toBe(1_800_000);
});

test("POOL_RUNNER_RELEASE_MINUTES takes whole minutes from 5 to 120, as Devin's sleep timeout", () => {
	for (let [value, ms] of [["5", 300_000], ["10", 600_000], ["120", 7_200_000]] as const) {
		expect(configured({ POOL_RUNNER_RELEASE_MINUTES: value }).poolRunnerReleaseMs).toBe(ms);
	}
});

test("POOL_RUNNER_RELEASE_MINUTES refuses anything else", () => {
	for (let value of ["", "0", "1", "4", "121", "240", "-1", "1.5", "30m", "1e1", " 30"]) {
		expect(() => configured({ POOL_RUNNER_RELEASE_MINUTES: value }), value).toThrow(
			"POOL_RUNNER_RELEASE_MINUTES must be a whole number of minutes from 5 to 120",
		);
	}
});
