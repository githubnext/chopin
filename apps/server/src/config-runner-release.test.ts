import { expect, test } from "bun:test";
import { configured } from "./config-conversation.test-fixtures";

test("POOL_RUNNER_RELEASE_MINUTES defaults to half an hour", () => {
	expect(configured().poolRunnerReleaseMs).toBe(1_800_000);
});

test("POOL_RUNNER_RELEASE_MINUTES takes whole minutes from 1 to 240", () => {
	for (let [value, ms] of [["1", 60_000], ["10", 600_000], ["240", 14_400_000]] as const) {
		expect(configured({ POOL_RUNNER_RELEASE_MINUTES: value }).poolRunnerReleaseMs).toBe(ms);
	}
});

test("POOL_RUNNER_RELEASE_MINUTES refuses anything else", () => {
	for (let value of ["", "0", "241", "-1", "1.5", "30m", "1e1", " 30"]) {
		expect(() => configured({ POOL_RUNNER_RELEASE_MINUTES: value }), value).toThrow(
			"POOL_RUNNER_RELEASE_MINUTES must be a whole number of minutes from 1 to 240",
		);
	}
});
