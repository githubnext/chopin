import { describe, expect, test } from "bun:test";
import { isRunnerCores } from "./pool-size";

// A LemmaScript proof of the ladder shows:
// Linux takes exactly 2, 4, 8, 16 and 32 cores; Windows exactly 4, 8, 16 and 32.
describe("isRunnerCores", () => {
	const ladder = { linux: [2, 4, 8, 16, 32], windows: [4, 8, 16, 32] } as const;

	test("takes exactly each OS's ladder", () => {
		for (let os of ["linux", "windows"] as const) {
			for (let cores = -2; cores <= 130; cores++) {
				expect(isRunnerCores(os, cores)).toBe((ladder[os] as readonly number[]).includes(cores));
			}
			for (let cores of [2.5, 7.999, Number.NaN, Number.POSITIVE_INFINITY, -0]) {
				expect(isRunnerCores(os, cores)).toBe(false);
			}
		}
	});
});
