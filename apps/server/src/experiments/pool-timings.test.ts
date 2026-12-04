import { expect, test } from "bun:test";

import { BUILD_CLAIM_MS } from "../tasks/builds";
import { PLANNER_PATIENCE_MS, SWEEP_MS } from "./routes";
import { POOL_RUNNER_MAX_LIFE_MS, POOL_RUNNER_START_DEADLINE_MS } from "./runner-machine";
import { CLAIM_MS } from "./service";

test("what a pool runner waits on is short beside its life: a Planner's start, a build's claim and the sweep that renews it, and an investigation's claim", () => {
	let bound = POOL_RUNNER_MAX_LIFE_MS / 100;
	expect(POOL_RUNNER_START_DEADLINE_MS).toBe(5 * PLANNER_PATIENCE_MS);
	expect(POOL_RUNNER_START_DEADLINE_MS).toBeLessThanOrEqual(bound);
	expect(BUILD_CLAIM_MS + SWEEP_MS).toBeLessThanOrEqual(bound);
	expect(CLAIM_MS).toBeLessThanOrEqual(bound);
});
