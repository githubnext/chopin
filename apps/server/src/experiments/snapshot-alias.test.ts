import { describe, expect, test } from "bun:test";

import type {
	SnapshotGeneration,
	SnapshotState,
	SnapshotView,
	StoredMachine,
} from "../storage/model";
import { runnerKey } from "./runner-key";
import { beginSnapshotAlias, canPublishAlias, finishSnapshotAlias } from "./snapshot-alias";

const NOW = Date.parse("2026-01-01T12:00:00Z");
const CHAIN = "planner-0";
const HASH = "c".repeat(64);

let machine: StoredMachine = {
	id: "current",
	owner: { kind: "pool" },
	label: "machine",
	repositories: [],
	autoRun: false,
	tokenHash: new Uint8Array(32),
	createdAt: new Date(NOW),
	lastSeenAt: new Date(NOW),
	helperPublicKey: "k".repeat(43),
	snapshotMode: { chain: CHAIN, kind: "image" },
	lease: { key: runnerKey("doc", "alice"), document: "doc", userId: "alice", at: new Date(NOW) },
};
let head: SnapshotGeneration = {
	generation: 1,
	baseId: "base",
	digest: "d".repeat(64),
	turn: "turn-1",
	signerKeyId: "0123456789abcdef",
	signerMachineId: "current",
	recordedAt: NOW,
	attestationFingerprint: "f".repeat(64),
	snapshotId: `snap-${"1".repeat(32)}`,
	manifestSha256: "9".repeat(64),
};
let state: SnapshotState = { chain: CHAIN, machineId: "current", baseId: "base", head };
let view = (changes: Partial<SnapshotView> = {}): SnapshotView => ({
	chain: CHAIN,
	state,
	machine,
	priorLeaseActive: false,
	signerRevoked: false,
	...changes,
});
/** The state as it stands once this machine began publishing an alias of the head. */
let begun: SnapshotState = {
	...state,
	alias: { fromGeneration: 1, generation: 3, machineId: "current", contentHash: HASH },
};
let candidate = {
	kind: "candidate" as const,
	snapshotId: `snap-${"2".repeat(32)}`,
	manifestSha256: "8".repeat(64),
};

describe("a restore alias", () => {
	test("is published only by the document's own leased image machine, on the current chain, while nothing blocks it", () => {
		expect(canPublishAlias(view(), "doc")).toBe(true);
		for (
			let [why, changed] of [
				["a signer was revoked", view({ signerRevoked: true })],
				["no machine", view({ machine: undefined })],
				[
					"another document's runner",
					view({
						machine: {
							...machine,
							lease: { ...machine.lease!, key: runnerKey("other", "alice"), document: "other" },
						},
					}),
				],
				[
					"the machine's own signer revoked",
					view({ machine: { ...machine, snapshotSignerRevokedAt: new Date(NOW) } }),
				],
				[
					"an image mode for another chain",
					view({ machine: { ...machine, snapshotMode: { chain: "planner-1", kind: "image" } } }),
				],
				["no image mode", view({ machine: { ...machine, snapshotMode: undefined } })],
				[
					"a launch without images",
					view({ machine: { ...machine, snapshotMode: { chain: CHAIN, kind: "legacy" } } }),
				],
				["no record", view({ state: undefined })],
				["another machine's record", view({ state: { ...state, machineId: "other" } })],
				["another chain's record", view({ state: { ...state, chain: "planner-1" } })],
				["a loss being settled", view({ state: { ...state, loss: { at: NOW } } })],
				["a blocked alias", view({ state: { ...state, aliasBlocked: true } })],
			] as const
		) {
			expect(canPublishAlias(changed, "doc"), why).toBe(false);
		}
	});

	test("begins only from the exact head the machine read, and keeps one content hash", () => {
		expect(beginSnapshotAlias(view(), "doc", state, HASH)).toMatchObject({
			result: true,
			state: {
				alias: { fromGeneration: 1, generation: 3, machineId: "current", contentHash: HASH },
			},
		});
		for (
			let [why, expected] of [
				["no head read", { ...state, head: undefined }],
				["another generation", { ...state, head: { ...head, generation: 2 } }],
				["another snapshot", { ...state, head: { ...head, snapshotId: `snap-${"3".repeat(32)}` } }],
				["another manifest", { ...state, head: { ...head, manifestSha256: "7".repeat(64) } }],
				["another signature", {
					...state,
					head: { ...head, attestationFingerprint: "e".repeat(64) },
				}],
				["another chain", { ...state, chain: "planner-1" }],
			] as const
		) {
			expect(beginSnapshotAlias(view(), "doc", expected, HASH).result, why).toBe(false);
		}
		expect(
			beginSnapshotAlias(view({ state: { ...state, head: undefined } }), "doc", state, HASH).result,
		)
			.toBe(false);
		// Begun with one content hash, it doesn't begin again with another.
		expect(beginSnapshotAlias(view({ state: begun }), "doc", begun, HASH).result).toBe(true);
		expect(beginSnapshotAlias(view({ state: begun }), "doc", begun, "b".repeat(64)).result).toBe(
			false,
		);
	});

	test("finishes only as begun, and records the candidate as the new head, from the generation it aliases", () => {
		let finished = finishSnapshotAlias(view({ state: begun }), "doc", begun, candidate, NOW + 1);
		expect(finished.result).toBe("recorded");
		expect(finished.state?.alias).toBeUndefined();
		expect(finished.state?.head).toMatchObject({
			generation: 3,
			aliasedFrom: 1,
			snapshotId: candidate.snapshotId,
			manifestSha256: candidate.manifestSha256,
			recordedAt: NOW + 1,
			attestationFingerprint: head.attestationFingerprint,
		});
		for (
			let [why, current, expected, from] of [
				["no head", view({ state: { ...begun, head: undefined } }), begun, undefined],
				["no alias begun", view({ state }), begun, undefined],
				["a signer revoked", view({ state: begun, signerRevoked: true }), begun, undefined],
				[
					"the record on another chain",
					view({ state: { ...begun, chain: "planner-1" } }),
					begun,
					undefined,
				],
				[
					"read on another chain",
					view({ state: begun }),
					{ ...begun, chain: "planner-1" },
					undefined,
				],
				[
					"a loss not yet settled",
					view({ state: { ...begun, loss: { at: NOW } } }),
					begun,
					undefined,
				],
				["another head read", view({ state: begun }), {
					...begun,
					head: { ...head, generation: 2 },
				}, undefined],
				["another machine began it", view({ state: begun }), {
					...begun,
					alias: { ...begun.alias!, machineId: "other" },
				}, undefined],
				["another content", view({ state: begun }), {
					...begun,
					alias: { ...begun.alias!, contentHash: "b".repeat(64) },
				}, undefined],
				["another generation", view({ state: begun }), {
					...begun,
					alias: { ...begun.alias!, generation: 5 },
				}, undefined],
				["finished by a machine that didn't begin it", view({ state: begun }), begun, "other"],
				[
					"finished by its machine, no longer able to publish",
					view({ state: begun, machine: { ...machine, snapshotSignerRevokedAt: new Date(NOW) } }),
					begun,
					"current",
				],
			] as const
		) {
			expect(finishSnapshotAlias(current, "doc", expected, candidate, NOW, from).result, why).toBe(
				"changed",
			);
		}
		// A settled loss doesn't stop the server's own finish, but its machine may publish no more.
		let settled = view({ state: { ...begun, loss: { at: NOW, settled: true } } });
		expect(finishSnapshotAlias(settled, "doc", begun, candidate, NOW).result).toBe("recorded");
		expect(finishSnapshotAlias(settled, "doc", begun, candidate, NOW, "current").result).toBe(
			"changed",
		);
		// The machine that began it finishes it while it still may publish.
		expect(
			finishSnapshotAlias(view({ state: begun }), "doc", begun, candidate, NOW, "current").result,
		)
			.toBe("recorded");
	});

	test("records the head's files again without its memory image, which stays with the generation it was saved with", () => {
		let withMemory: SnapshotState = {
			...begun,
			head: {
				...head,
				memory: {
					memory: { digest: "6".repeat(64), bytes: 1 << 30 },
					state: { digest: "7".repeat(64), bytes: 1 << 20 },
					config: { digest: "8".repeat(64) },
					document: "doc",
					terminal: true,
					compatibility: {
						cpuModel: "genoa-turin-1",
						cpuFeatures: "a".repeat(64),
						vmm: "b".repeat(64),
						snapshotFormat: 1,
						firmware: "c".repeat(64),
						toolsDisk: null,
						devices: "f".repeat(64),
						memoryBytes: 1 << 30,
					},
					reseeds: true,
					authority: { requester: "alice", repositoryId: "repo", credentialSet: "planner-v1" },
					keyVersion: 1,
				},
			},
		};
		let finished = finishSnapshotAlias(
			view({ state: withMemory }),
			"doc",
			withMemory,
			candidate,
			NOW + 1,
		);
		expect(finished.result).toBe("recorded");
		expect(finished.state?.head?.aliasedFrom).toBe(1);
		expect(finished.state?.head).not.toHaveProperty("memory");
	});

	test("waits on a read that found the prior files or couldn't reach the store, and blocks one it couldn't verify", () => {
		for (let kind of ["prior", "unreachable"] as const) {
			let waited = finishSnapshotAlias(
				view({ state: begun }),
				"doc",
				begun,
				{ kind } as never,
				NOW,
			);
			expect(waited).toEqual({ result: kind });
		}
		let skipped = finishSnapshotAlias(
			view({ state: begun }),
			"doc",
			begun,
			{ kind: "skipped" } as never,
			NOW,
		);
		expect(skipped.result).toBe("skipped");
		expect(skipped.state).toMatchObject({ aliasBlocked: true, head });
		expect(skipped.state?.alias).toBeUndefined();
		expect(skipped.state?.notices).toEqual([{
			id: "snapshot-alias:doc:planner-0:3",
			text:
				"Chopin couldn't verify the restored files. It won't start the Planner without them. Reset the Planner to start again from the repository's base.",
		}]);
	});
});
