import { expect, test } from "bun:test";
import { configured } from "./config-conversation.test-fixtures";

test("POOL_RUNS_PER_USER defaults to two builds or investigations at once", () => {
	expect(configured().caps.runs).toBe(2);
	expect(configured({ POOL_RUNS_PER_USER: "5" }).caps.runs).toBe(5);
});

test("POOL_RUNS_PER_USER refuses anything but a whole number from 1 to 100", () => {
	for (let value of ["", "0", "101", "-1", "2.5", "two"]) {
		expect(() => configured({ POOL_RUNS_PER_USER: value })).toThrow(
			"POOL_RUNS_PER_USER must be a whole number from 1 to 100",
		);
	}
});
