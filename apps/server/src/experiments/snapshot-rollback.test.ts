import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import type {
	SnapshotGeneration,
	SnapshotMemory,
	SnapshotState,
	SnapshotView,
	StoredMachine,
} from "../storage/model";
import { signer } from "./pool-signed";
import { runnerKey } from "./runner-key";
import { prepareSnapshotWake } from "./snapshot-generations";
import { finishRollback, requestRollback } from "./snapshot-rollback";

let now = Date.parse("2026-12-06T10:00:00Z");

function saved(generation: number): SnapshotGeneration {
	return {
		generation,
		baseId: "base",
		digest: String(generation).repeat(64),
		turn: `turn-${generation}`,
		signerKeyId: "key",
		signerMachineId: "signer",
		recordedAt: now + generation * 60_000,
		attestationFingerprint: `print-${generation}`,
		snapshotId: `snap-${String(generation).repeat(32)}`,
		manifestSha256: String(generation).repeat(64),
	};
}

let state: SnapshotState = {
	chain: "planner-0",
	machineId: "runner",
	baseId: "base",
	head: saved(3),
};
let runner = {
	id: "runner",
	owner: { kind: "pool" },
	label: "pool",
	repositories: [],
	autoRun: false,
	tokenHash: new Uint8Array(32),
	createdAt: new Date(now),
	lastSeenAt: new Date(now),
	helperPublicKey: signer(
		generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
	).publicKey,
	snapshotMode: { chain: "planner-0", kind: "image" },
	lease: { key: runnerKey("doc", "alice"), document: "doc", userId: "alice", at: new Date(now) },
} satisfies StoredMachine;
let view: SnapshotView = {
	chain: "planner-0",
	state,
	machine: undefined,
	priorLeaseActive: false,
	signerRevoked: false,
};

describe("asking to restore a saved point", () => {
	test("records the saved point for the next wake, and a later ask replaces it", () => {
		let first = requestRollback(view, "planner-0", saved(1));
		expect(first).toEqual({
			result: "requested",
			state: { ...state, rollback: { record: saved(1) } },
		});
		let second = requestRollback({ ...view, state: first.state }, "planner-0", saved(2));
		expect(second.state?.rollback).toEqual({ record: saved(2) });
	});

	test("asking for the latest saved point changes nothing, and withdraws a restore that waited", () => {
		expect(requestRollback(view, "planner-0", saved(3))).toEqual({ result: "current" });
		let waiting = { ...view, state: { ...state, rollback: { record: saved(1) } } };
		expect(requestRollback(waiting, "planner-0", saved(3))).toEqual({ result: "current", state });
	});

	test("knows no saved point newer than the latest, of another chain, or of a Planner that saved nothing", () => {
		expect(requestRollback(view, "planner-0", saved(4)).result).toBe("unknown");
		expect(requestRollback(view, "planner-9", saved(1)).result).toBe("unknown");
		expect(requestRollback({ ...view, chain: "planner-9" }, "planner-9", saved(1)).result).toBe(
			"unknown",
		);
		let { head: _, ...fresh } = state;
		expect(requestRollback({ ...view, state: fresh }, "planner-0", saved(1)).result).toBe(
			"unknown",
		);
	});

	test("waits while a collection, a lost machine's last save or a restore over an unaccepted save is under way", () => {
		for (
			let busy of [
				{ ...view, collecting: true as const },
				{ ...view, state: { ...state, loss: { at: now } } },
				{
					...view,
					state: {
						...state,
						alias: { fromGeneration: 3, generation: 5, machineId: "runner", contentHash: "h" },
					},
				},
				{ ...view, state: { ...state, aliasBlocked: true as const } },
			]
		) {
			expect(requestRollback(busy, "planner-0", saved(1))).toEqual({ result: "busy" });
		}
		// A lost machine's save that settled holds nothing back.
		expect(
			requestRollback(
				{ ...view, state: { ...state, loss: { at: now, settled: true } } },
				"planner-0",
				saved(1),
			).result,
		).toBe("requested");
	});
});

describe("a wake with a restore asked for", () => {
	test("restores the saved point asked for, says the head it goes after, and keeps the ask on a new machine", () => {
		let waiting: SnapshotState = { ...state, machineId: "earlier", rollback: { record: saved(1) } };
		let woken = prepareSnapshotWake(
			{ ...view, state: waiting, machine: runner },
			"doc",
			{
				id: "base",
				repositoryId: "repo",
				digest: "b".repeat(64),
				machineId: "builder",
				contentId: "base-" + "a".repeat(32),
				rawSha256: "1".repeat(64),
				compactSha256: "2".repeat(64),
			},
		);
		expect(woken.result).toMatchObject({
			kind: "ready",
			generation: 1,
			digest: saved(1).digest,
			turn: "turn-1",
			rollback: { head: 3 },
		});
		expect(woken.state).toMatchObject({
			machineId: "runner",
			head: saved(3),
			rollback: { record: saved(1) },
		});
	});
});

describe("recording a restore", () => {
	let waiting: SnapshotState = { ...state, rollback: { record: saved(1) } };
	let ready: SnapshotView = { ...view, state: waiting, machine: runner };
	let candidate = {
		kind: "candidate" as const,
		generation: 4,
		snapshotId: "snap-" + "4".repeat(32),
		manifestSha256: "4".repeat(64),
	};

	test("records the restored saved point as the newest generation, keeping its record, and says so in Chat", () => {
		let recorded = finishRollback(ready, "doc", waiting, candidate, now + 600_000);
		expect(recorded.result).toBe("recorded");
		expect(recorded.state?.head).toEqual({
			...saved(1),
			generation: 4,
			aliasedFrom: 1,
			snapshotId: candidate.snapshotId,
			manifestSha256: candidate.manifestSha256,
			recordedAt: now + 600_000,
		});
		expect(recorded.state?.rollback).toBeUndefined();
		expect(recorded.state?.notices).toEqual([{
			id: "snapshot-rollback:doc:planner-0:4",
			text:
				"chopin's files were restored to saved point 1, from 2026-12-06 10:01 UTC. Later saved points are kept.",
		}]);
	});

	test("records the restored saved point without its memory image, so no later wake resumes the old processes", () => {
		let image: SnapshotMemory = {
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
		};
		let asked: SnapshotState = { ...state, rollback: { record: { ...saved(1), memory: image } } };
		let recorded = finishRollback(
			{ ...view, state: asked, machine: runner },
			"doc",
			asked,
			candidate,
			now,
		);
		expect(recorded.result).toBe("recorded");
		expect(recorded.state?.head?.aliasedFrom).toBe(1);
		expect(recorded.state?.head).not.toHaveProperty("memory");
		// The next wake, rollback done, finds no memory to resume.
		let woken = prepareSnapshotWake(
			{ ...view, state: { ...recorded.state!, machineId: "earlier" }, machine: runner },
			"doc",
			{
				id: "base",
				repositoryId: "repo",
				digest: "b".repeat(64),
				machineId: "builder",
				contentId: "base-" + "a".repeat(32),
				rawSha256: "1".repeat(64),
				compactSha256: "2".repeat(64),
			},
			{ runner: image.compatibility, authority: image.authority },
		);
		expect(woken.consume).toBeUndefined();
		expect(woken.result).toMatchObject({
			kind: "ready",
			memory: { resume: "disk", reason: { code: "no-memory" } },
		});
	});

	test("ends the ask with a notice where the store holds something else", () => {
		let skipped = finishRollback(ready, "doc", waiting, { kind: "skipped" }, now);
		expect(skipped.result).toBe("skipped");
		expect(skipped.state?.head).toEqual(saved(3));
		expect(skipped.state?.rollback).toBeUndefined();
		expect(skipped.state?.notices?.[0]?.text).toContain("couldn't verify the restored files");
	});

	test("records nothing where the ask, the head or the machine moved since it was read", () => {
		let other = { ...waiting, rollback: { record: saved(2) } };
		for (
			let moved of [
				{ ...ready, state: other },
				{ ...ready, state: { ...waiting, head: saved(4) } },
				{
					...ready,
					machine: { ...runner, snapshotMode: { chain: "planner-1", kind: "image" as const } },
				},
				{ ...ready, collecting: true as const },
				{ ...ready, signerRevoked: true },
			]
		) {
			expect(finishRollback(moved, "doc", waiting, candidate, now).result).toBe("changed");
		}
		expect(finishRollback(ready, "doc", waiting, { kind: "unreachable" }, now).result).toBe(
			"unreachable",
		);
	});
});
