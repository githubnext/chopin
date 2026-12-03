import { expect, test } from "bun:test";
import { configured } from "./config-conversation.test-fixtures";

test("caps default to one Planner and two builds or investigations at once", () => {
	expect(configured().caps).toEqual({ planners: 1, runs: 2 });
	expect(configured({ POOL_PLANNERS_PER_USER: "3", POOL_RUNS_PER_USER: "5" }).caps)
		.toEqual({ planners: 3, runs: 5 });
});

test("caps refuse anything but a whole number from 1 to 100", () => {
	for (let name of ["POOL_PLANNERS_PER_USER", "POOL_RUNS_PER_USER"]) {
		for (let value of ["", "0", "101", "-1", "2.5", "two"]) {
			expect(() => configured({ [name]: value })).toThrow(
				`${name} must be a whole number from 1 to 100`,
			);
		}
	}
});
