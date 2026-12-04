import { describe, expect, it } from "bun:test";

import { holds, runnerHoldsOf } from "./runner-holds";
import { runnerKey } from "./runner-key";
import { spareRunner } from "./runner-machine";

import type { RunnerState } from "./runner-machine";

describe("whether a machine holds a launch's credentials", () => {
	let pool = (over: Partial<{ revoked: boolean; spent: boolean; leaseKey: string }> = {}) => ({
		pool: true,
		revoked: false,
		spent: false,
		leaseKey: undefined as string | undefined,
		...over,
	});

	it("is no for a machine Chopin doesn't know", () => {
		expect(runnerHoldsOf(undefined, "d1", "u1")).toBe(false);
	});

	it("leaves a person's machine to its own checks", () => {
		expect(
			runnerHoldsOf({ pool: false, revoked: false, spent: false, leaseKey: undefined }, "d1", "u1"),
		)
			.toBe(true);
	});

	it("is no for a spare", () => {
		expect(runnerHoldsOf(pool(), "d1", "u1")).toBe(false);
	});

	it("is yes on its document's runner for every launch of the document, whoever asked", () => {
		for (let user of ["u1", "u2"]) {
			expect(runnerHoldsOf(pool({ leaseKey: runnerKey("d1", "u1") }), "d1", user)).toBe(true);
		}
	});

	it("is no once the runner is spent or revoked", () => {
		expect(runnerHoldsOf(pool({ leaseKey: runnerKey("d1", "u1"), spent: true }), "d1", "u1"))
			.toBe(false);
		expect(runnerHoldsOf(pool({ leaseKey: runnerKey("d1", "u1"), revoked: true }), "d1", "u1"))
			.toBe(false);
	});

	it("is no on another document's runner, whatever its id looks like", () => {
		for (let other of ["d2", "d1 ", "document:d1", ""]) {
			expect(runnerHoldsOf(pool({ leaseKey: runnerKey(other, "u1") }), "d1", "u1")).toBe(false);
		}
	});
});

describe("whether a pool VM's runner state holds a launch", () => {
	let key = runnerKey("d1", "u1");
	let runner = (over: Partial<RunnerState>): RunnerState => ({
		...spareRunner(true),
		lease: { key, document: "d1", userId: "u1", at: 0 },
		...over,
	});

	it("is yes on its document's runner while it is open or closing", () => {
		expect(holds(runner({ vm: "open" }), key)).toBe(true);
		expect(holds(runner({ vm: "closing", closeWhy: "idle" }), key)).toBe(true);
	});

	it("is no for a spare, a spent runner, or one gone, however it went", () => {
		expect(holds(spareRunner(true), key)).toBe(false);
		expect(holds(runner({ vm: "spent" }), key)).toBe(false);
		for (let gone of ["lost", "revoked", "away"] as const) {
			expect(holds(runner({ vm: "closing", closeWhy: "gone", gone }), key)).toBe(false);
		}
	});

	it("is no on another document's runner", () => {
		expect(holds(runner({ vm: "open" }), runnerKey("d2", "u1"))).toBe(false);
	});
});
