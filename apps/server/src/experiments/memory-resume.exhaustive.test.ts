import { describe, expect, it } from "bun:test";

import {
	memoryResume,
	PLANNER_AUTHORITY_FIELDS,
	type PlannerAuthority,
	RESTORE_COMPATIBILITY_FIELDS,
	type RestoreCompatibility,
} from "./memory-resume";

import type { SnapshotGeneration, SnapshotMemory } from "../storage/model";

const RUNNER: RestoreCompatibility = {
	cpuFeatures: "f".repeat(64),
	vmm: "a".repeat(64),
	snapshotFormat: 1,
	firmware: "b".repeat(64),
	toolsDisk: "d".repeat(64),
	devices: "e".repeat(64),
	memoryBytes: 24 * 2 ** 30,
};

const AUTHORITY: PlannerAuthority = {
	requester: "U_1",
	repositoryId: "R_1",
	credentialSet: "planner-v1",
};

function saved(change: Partial<SnapshotMemory> = {}): SnapshotGeneration {
	return {
		generation: 4,
		baseId: "base-1",
		digest: "4".repeat(64),
		turn: "turn-4",
		signerKeyId: "0123456789abcdef",
		signerMachineId: "M_saver",
		recordedAt: 0,
		attestationFingerprint: "f".repeat(64),
		snapshotId: "snap-4",
		manifestSha256: "5".repeat(64),
		memory: {
			memory: { digest: "6".repeat(64), bytes: 24 * 2 ** 30 },
			state: { digest: "7".repeat(64), bytes: 2_000_000 },
			config: { digest: "8".repeat(64), bytes: 4_096 },
			parent: 3,
			document: "D_1",
			terminal: true,
			compatibility: RUNNER,
			reseeds: true,
			authority: AUTHORITY,
			keyVersion: 2,
			...change,
		},
	};
}

function another(value: string | number | null): string | number {
	return typeof value === "number" ? value + 1 : `${value ?? "none"}-other`;
}

describe("whether a waking Planner resumes its memory", () => {
	it("resumes the memory its own document saved, on a runner built the same way, under the same authority", () => {
		expect(memoryResume({
			document: "D_1",
			head: saved(),
			runner: RUNNER,
			authority: AUTHORITY,
			quarantinedMachines: new Set(),
			retiredKeyVersions: new Set([1]),
		})).toEqual({ resume: "memory" });
	});

	it("boots the disk, naming the field, when any one compatibility field or authority field differs", () => {
		for (let field of RESTORE_COMPATIBILITY_FIELDS) {
			let runner = { ...RUNNER, [field]: another(RUNNER[field]) };
			expect(memoryResume({
				document: "D_1",
				head: saved(),
				runner,
				authority: AUTHORITY,
				quarantinedMachines: new Set(),
				retiredKeyVersions: new Set(),
			})).toEqual({ resume: "disk", reason: { code: "different-runner", field } });
		}
		for (let field of PLANNER_AUTHORITY_FIELDS) {
			let authority = { ...AUTHORITY, [field]: another(AUTHORITY[field]) };
			expect(memoryResume({
				document: "D_1",
				head: saved(),
				runner: RUNNER,
				authority,
				quarantinedMachines: new Set(),
				retiredKeyVersions: new Set(),
			})).toEqual({ resume: "disk", reason: { code: "authority-changed", field } });
		}
	});

	it("boots the disk while no CPU profile is pinned, on either side", () => {
		let input = {
			document: "D_1",
			authority: AUTHORITY,
			quarantinedMachines: new Set<string>(),
			retiredKeyVersions: new Set<number>(),
		};
		let unpinned = { ...RUNNER, cpuFeatures: null };
		for (let [saver, runner] of [[unpinned, unpinned], [unpinned, RUNNER], [RUNNER, unpinned]]) {
			expect(memoryResume({ ...input, head: saved({ compatibility: saver! }), runner: runner! }))
				.toEqual({
					resume: "disk",
					reason: { code: "different-runner", field: "cpuFeatures" },
				});
		}
	});

	it("boots the disk when the image's attested document is another, or its image isn't terminal", () => {
		let input = {
			runner: RUNNER,
			authority: AUTHORITY,
			quarantinedMachines: new Set<string>(),
			retiredKeyVersions: new Set<number>(),
		};
		// A record copied into document D_2's chain from D_1's still names D_1, as the helper signed it.
		expect(memoryResume({ ...input, document: "D_2", head: saved() })).toEqual({
			resume: "disk",
			reason: { code: "other-document" },
		});
		// A turn-end image: its VM ran on after the snapshot.
		expect(memoryResume({ ...input, document: "D_1", head: saved({ terminal: false }) })).toEqual({
			resume: "disk",
			reason: { code: "not-terminal" },
		});
		// A pre-129 head without a valid positive integer config.bytes fails closed.
		for (
			let badConfig of [{ digest: "8".repeat(64) }, { digest: "8".repeat(64), bytes: 0 }, {
				digest: "8".repeat(64),
				bytes: -1,
			}]
		) {
			expect(
				memoryResume({
					...input,
					document: "D_1",
					head: saved({ config: badConfig as never }),
				}),
			).toEqual({
				resume: "disk",
				reason: { code: "no-memory" },
			});
		}
	});

	/**
	 * Every combination of the eight conditions: memory resumes exactly when all hold, and otherwise the
	 * reason is the first that fails, in the documented order.
	 */
	it("on every combination of the conditions, resumes exactly when all hold and names the first that fails", () => {
		let cases = 0;
		for (let hasMemory of [false, true]) {
			for (let otherDocument of [false, true]) {
				for (let terminal of [false, true]) {
					for (let quarantined of [false, true]) {
						for (let reseeds of [false, true]) {
							for (let retired of [false, true]) {
								for (let sameRunner of [false, true]) {
									for (let authority of ["same", "changed", "unknown"] as const) {
										let head = saved({ reseeds, terminal });
										let decision = memoryResume({
											document: otherDocument ? "D_2" : "D_1",
											head: hasMemory ? head : { ...head, memory: undefined },
											runner: sameRunner ? RUNNER : { ...RUNNER, cpuFeatures: "9".repeat(64) },
											authority: authority === "unknown"
												? undefined
												: authority === "same"
												? AUTHORITY
												: { ...AUTHORITY, requester: "U_2" },
											quarantinedMachines: new Set(quarantined ? ["M_saver"] : []),
											retiredKeyVersions: new Set(retired ? [2] : []),
										});
										let expected = !hasMemory
											? "no-memory"
											: otherDocument
											? "other-document"
											: !terminal
											? "not-terminal"
											: quarantined
											? "quarantined"
											: !reseeds
											? "no-reseed"
											: retired
											? "key-retired"
											: !sameRunner
											? "different-runner"
											: authority === "unknown"
											? "authority-unknown"
											: authority === "changed"
											? "authority-changed"
											: "memory";
										expect(decision.resume === "memory" ? "memory" : decision.reason.code).toBe(
											expected,
										);
										cases++;
									}
								}
							}
						}
					}
				}
			}
		}
		expect(cases).toBe(384);
	});
});
