import { describe, expect, it } from "bun:test";

import { runnerHoldsOf } from "./runner-holds";
import { runnerKey } from "./runner-key";
import { holds, PLANNER_COPY, spareRunner, VM_CREDENTIALS } from "./runner-machine";

import type { PendingEffect, RunnerState } from "./runner-machine";

/** A pool machine as `runnerHoldsOf` reads it: unrevoked, unspent and unleased, but where `over` says. */
function pool(over: Partial<{ revoked: boolean; spent: boolean; leaseKey: string }> = {}) {
	return {
		pool: true,
		revoked: false,
		spent: false,
		leaseKey: undefined as string | undefined,
		...over,
	};
}

describe("whether a machine holds a launch's credentials", () => {
	it("is no for a machine Chopin doesn't know", () => {
		expect(runnerHoldsOf(undefined, "d1", "u1")).toBe(false);
	});

	it("is no on a person's own machine, which Chopin runs nothing on", () => {
		expect(
			runnerHoldsOf({ pool: false, revoked: false, spent: false, leaseKey: undefined }, "d1", "u1"),
		)
			.toBe(false);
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

/**
 * The proofs of these two decisions are over each one's pure mirror; these tables tie the mirror to
 * the code: on every case of the finite domain, each gives exactly what the proved theorem says.
 */
describe("the credential gate's decisions, case by case as proved", () => {
	let key = runnerKey("d1", "u1");

	it("holds a launch on a pool VM leased under its key, open or closing, not gone, and not being spent", () => {
		let owed: PendingEffect[][] = [
			[],
			[{ type: "end-planner-copy", withdraw: PLANNER_COPY }],
			[{ type: "revoke-credentials", withdraw: VM_CREDENTIALS }, { type: "persist-spend" }],
			[{ type: "persist-spend" }],
		];
		let cases = 0;
		for (let vm of ["spare", "open", "closing", "spent"] as const) {
			for (let gone of [undefined, "lost", "revoked", "away"] as const) {
				for (let lease of [undefined, key, runnerKey("d2", "u1")]) {
					for (let pending of owed) {
						let state: RunnerState = {
							...spareRunner(true),
							vm,
							pending,
							...gone ? { gone } : {},
							...lease ? { lease: { key: lease, document: "d", userId: "u1", at: 0 } } : {},
						};
						let spendOwed = pending.some(effect => effect.type === "persist-spend");
						let proved = lease === key && (vm === "open" || vm === "closing") && gone === undefined
							&& !spendOwed;
						expect(holds(state, key)).toBe(proved);
						cases++;
					}
				}
			}
		}
		expect(cases).toBe(192);
	});

	it("is no on a person's own machine, and holds on a pool one exactly while unrevoked, unspent and leased under the key", () => {
		expect(runnerHoldsOf(undefined, "d1", "u1")).toBe(false);
		let cases = 1;
		for (let pool of [false, true]) {
			for (let revoked of [false, true]) {
				for (let spent of [false, true]) {
					for (let leaseKey of [undefined, key, runnerKey("d2", "u1")]) {
						for (let user of ["u1", "u2"]) {
							let proved = pool && !revoked && !spent && leaseKey === key;
							expect(runnerHoldsOf({ pool, revoked, spent, leaseKey }, "d1", user)).toBe(proved);
							cases++;
						}
					}
				}
			}
		}
		expect(cases).toBe(49);
	});
});
