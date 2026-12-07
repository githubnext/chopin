import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { SnapshotState, SnapshotView, StoredMachine } from "../storage/model";
import { signer } from "./pool-signed";
import { runnerKey } from "./runner-key";
import {
	acknowledgeSnapshot,
	decideSnapshotStart,
	prepareSnapshotWake,
	resolveSnapshotLoss,
} from "./snapshot-generations";

let now = Date.parse("2026-01-01T12:00:00Z");
let helper = signer(
	generateKeyPairSync("ed25519").privateKey.export({
		format: "pem",
		type: "pkcs8",
	}).toString(),
);
let vm: StoredMachine = {
	id: "current",
	owner: { kind: "pool" },
	label: "machine",
	repositories: [],
	autoRun: false,
	tokenHash: new Uint8Array(32),
	createdAt: new Date(now),
	lastSeenAt: new Date(now),
	helperPublicKey: helper.publicKey,
	snapshotMode: { chain: "planner-0", kind: "image" },
	lease: { key: runnerKey("doc", "alice"), document: "doc", userId: "alice", at: new Date(now) },
	plannerTurn: 1,
	plannerTurnId: "first-turn",
};
let state: SnapshotState = { chain: "planner-0", machineId: "current", baseId: "base" };
let view: SnapshotView = {
	chain: "planner-0",
	state,
	machine: vm,
	priorLeaseActive: false,
	signerRevoked: false,
};
/** The view once Chopin has given the lease its first turn. */
let issued: SnapshotView = { ...view, state: { ...state, issuedTurns: [{ turn: "first-turn" }] } };
let snapshotId = "snap-" + "1".repeat(32);
let manifestSha256 = "9".repeat(64);
let attestation = helper.sign("checkpoint", now + 60_000, {
	document: "doc",
	chain: "planner-0",
	baseId: "base",
	generation: 1,
	digest: "d".repeat(64),
	turn: "first-turn",
});

test("a leased machine saves the latest turn with its own next checkpoint", () => {
	let report = {
		turn: "first-turn",
		generation: 1,
		attestation,
		snapshot: snapshotId,
		manifestSha256,
	};
	let saved = acknowledgeSnapshot(issued, "doc", report, now);
	expect(saved.result).toBe(true);
	expect(saved.state?.head).toMatchObject({
		generation: 1,
		signerMachineId: vm.id,
		turn: report.turn,
		snapshotId,
		manifestSha256,
	});
	expect(saved.planner?.plannerSaved).toBe(true);
	let stale = { ...view, machine: { ...vm, plannerTurnId: "second-turn" } };
	expect(acknowledgeSnapshot(stale, "doc", report, now)).toEqual({ result: false });
	let ended = { ...view, state: { ...state, loss: { at: now } } };
	expect(acknowledgeSnapshot(ended, "doc", report, now)).toEqual({ result: false });
});

test("a new head needs a turn Chopin gave this lease and the manifest Chopin read for it", () => {
	let report = {
		turn: "first-turn",
		generation: 1,
		attestation,
		snapshot: snapshotId,
		manifestSha256,
	};
	// The machine's latest turn, but one Chopin never recorded as given to this lease.
	expect(acknowledgeSnapshot(view, "doc", report, now)).toMatchObject({
		result: false,
		planner: { plannerSaved: false },
	});
	expect(acknowledgeSnapshot(view, "doc", report, now).state).toBeUndefined();
	let { manifestSha256: _, ...unread } = report;
	expect(acknowledgeSnapshot(issued, "doc", unread, now)).toMatchObject({ result: false });
	expect(acknowledgeSnapshot(issued, "doc", { ...report, snapshot: "elsewhere" }, now))
		.toMatchObject({ result: false });
	// Once accepted, the same report again is still saved, and changes nothing.
	let saved = acknowledgeSnapshot(issued, "doc", report, now);
	let again = acknowledgeSnapshot({ ...view, state: saved.state }, "doc", report, now);
	expect(again.result).toBe(true);
	expect(again.state).toBeUndefined();
});

test("an unassigned launch cannot report saved on a chain with recorded files", () => {
	let saved = acknowledgeSnapshot(
		issued,
		"doc",
		{ turn: "first-turn", generation: 1, attestation, snapshot: snapshotId, manifestSha256 },
		now,
	);
	let { snapshotMode: _, ...machine } = vm;
	let unassigned = { ...view, state: saved.state, machine };
	expect(acknowledgeSnapshot(unassigned, "doc", { turn: "first-turn", flushed: true }, now))
		.toEqual({ result: false });
});

test("reset starts a new chain on the same machine without accepting a turn from the old chain", () => {
	let report = {
		turn: "first-turn",
		generation: 1,
		attestation,
		snapshot: snapshotId,
		manifestSha256,
	};
	let saved = acknowledgeSnapshot(issued, "doc", report, now);
	expect(saved.result).toBe(true);
	let afterReset = { ...view, state: saved.state, chain: "planner-1800000000001" };
	let base = {
		id: "base",
		repositoryId: "repo",
		digest: "3".repeat(64),
		machineId: "builder",
		contentId: "base-" + "a".repeat(32),
		rawSha256: "1".repeat(64),
		compactSha256: "2".repeat(64),
	};
	let prepared = prepareSnapshotWake(afterReset, "doc", base);
	expect(prepared.result).toMatchObject({ kind: "ready", generation: 0, digest: base.digest });
	let fresh = {
		...afterReset,
		state: prepared.state,
		machine: { ...vm, snapshotMode: { chain: afterReset.chain, kind: prepared.mode! } },
	};
	expect(acknowledgeSnapshot(fresh, "doc", report, now).result).toBe(false);
	let loss = { ...prepared.state!, loss: { at: now, turn: report.turn } };
	expect(
		resolveSnapshotLoss({ ...fresh, state: loss }, "doc", loss, {
			kind: "candidate",
			attestation,
			snapshotId,
			manifestSha256,
		}, now).result,
	).toBe("skipped");
});

test("a wake refuses files a revoked machine signed, and tells a runner whose own signature is revoked apart", () => {
	let base = {
		id: "base",
		repositoryId: "repo",
		digest: "3".repeat(64),
		machineId: "builder",
		contentId: "base-" + "a".repeat(32),
		rawSha256: "1".repeat(64),
		compactSha256: "2".repeat(64),
	};
	let runnerRevoked = { ...view, machine: { ...vm, snapshotSignerRevokedAt: new Date(now) } };
	expect(prepareSnapshotWake(runnerRevoked, "doc", base).result).toEqual({
		kind: "runner-revoked",
	});
	// The files' signer revoked as well: the files aren't restored, whoever wakes.
	expect(prepareSnapshotWake({ ...runnerRevoked, signerRevoked: true }, "doc", base).result)
		.toEqual({
			kind: "revoked",
		});
});

test("a wake names every machine whose signature what it restores rests on, to be read again before it answers", () => {
	let base = {
		id: "base",
		repositoryId: "repo",
		digest: "3".repeat(64),
		machineId: "builder",
		contentId: "base-" + "a".repeat(32),
		rawSha256: "1".repeat(64),
		compactSha256: "2".repeat(64),
	};
	let saved = acknowledgeSnapshot(issued, "doc", {
		turn: "first-turn",
		generation: 1,
		attestation,
		snapshot: snapshotId,
		manifestSha256,
	}, now).state!;
	let wake = (at: SnapshotState | undefined) =>
		prepareSnapshotWake({ ...view, state: at }, "doc", base).result;
	// From the base alone, from a head another machine signed, and restoring an earlier saved point.
	expect(wake(undefined)).toMatchObject({ kind: "ready", signers: ["builder"] });
	let other = { ...saved, head: { ...saved.head!, signerMachineId: "other" } };
	expect(wake(other)).toMatchObject({ kind: "ready", signers: ["builder", "other"] });
	expect(
		wake({
			...other,
			rollback: { record: { ...saved.head!, generation: 1, signerMachineId: "earlier" } },
		}),
	).toMatchObject({
		kind: "ready",
		rollback: { head: 1 },
		signers: ["builder", "other", "earlier"],
	});
	// A fork's first wake, from another document's saved point another machine signed.
	let { head: _, ...unsaved } = saved;
	expect(
		wake({
			...unsaved,
			fork: {
				document: "source-doc",
				chain: "planner-0",
				record: { ...saved.head!, generation: 1, signerMachineId: "source" },
			},
		}),
	).toMatchObject({ kind: "ready", generation: 0, signers: ["builder", "source"] });
});

test("an unreachable store defers the decision, but a settled loss cannot adopt late writes", () => {
	let pending = { ...state, loss: { at: now } };
	let lost = { ...view, state: pending };
	expect(resolveSnapshotLoss(lost, "doc", pending, { kind: "unreachable" }, now).state)
		.toBeUndefined();
	let rejected = resolveSnapshotLoss(lost, "doc", pending, { kind: "skipped" }, now);
	expect(rejected.state?.loss).toMatchObject({ settled: true });
	expect(rejected.state?.notices?.[0]?.text).toContain("couldn't be recovered");
	let later = { kind: "candidate", attestation, snapshotId, manifestSha256 } as const;
	expect(resolveSnapshotLoss({ ...view, state: rejected.state }, "doc", pending, later, now).state)
		.toBeUndefined();
});

test("a late valid checkpoint is recovered, but a later turn's loss is still told", () => {
	let pending = {
		...state,
		issuedTurns: [{ turn: "first-turn" }, { turn: "second-turn" }],
		loss: { at: now, turn: "first-turn" },
	};
	let lost = { ...view, state: pending };
	let candidate = { kind: "candidate", attestation, snapshotId, manifestSha256 } as const;
	let kept = resolveSnapshotLoss(lost, "doc", pending, candidate, now);
	expect(kept.state?.head).toMatchObject({ generation: 1, turn: "first-turn" });
	expect(kept.state?.notices).toBeUndefined();
	let later = { ...lost, state: { ...pending, loss: { at: now, turn: "second-turn" } } };
	let partial = resolveSnapshotLoss(later, "doc", later.state, candidate, now);
	expect(partial.state?.head).toEqual(kept.state?.head);
	expect(partial.state?.notices?.[0]?.text).toContain("couldn't be recovered");
	let revoked = { ...lost, machine: { ...vm, snapshotSignerRevokedAt: new Date(now) } };
	expect(resolveSnapshotLoss(revoked, "doc", pending, candidate, now).state?.head).toBeUndefined();
});

test("a lost lease's checkpoint for a turn Chopin never gave it is not adopted, and the loss is told", () => {
	let pending = { ...state, issuedTurns: [{ turn: "other-turn" }], loss: { at: now } };
	let lost = { ...view, state: pending };
	let candidate = { kind: "candidate", attestation, snapshotId, manifestSha256 } as const;
	let settled = resolveSnapshotLoss(lost, "doc", pending, candidate, now);
	expect(settled.result).toBe("skipped");
	expect(settled.state?.head).toBeUndefined();
	expect(settled.state?.notices?.[0]?.text).toContain("couldn't be recovered");
	let none = { ...pending, issuedTurns: [] };
	expect(resolveSnapshotLoss({ ...view, state: none }, "doc", none, candidate, now).result)
		.toBe("skipped");
});

test("what a Planner said it couldn't save is replaced by its latest turn's word, cleared by its save, and kept through a job's or a late report", () => {
	let aFile = [{ reason: "uncommitted", path: "a.ts", bytes: 12 }];
	let bFile = [{ reason: "uncommitted", path: "b.ts", bytes: 3 }];
	let said = {
		...issued,
		machine: { ...vm, plannerUnsaved: aFile, plannerJobs: { job: "job-turn" } },
	};
	// Its latest turn, not saved: its own word replaces the earlier one, or clears it if it names none.
	let unsaved = acknowledgeSnapshot(said, "doc", {
		turn: "first-turn",
		flushed: false,
		omitted: bFile,
	}, now);
	expect(unsaved.planner).toMatchObject({ plannerSaved: false, plannerUnsaved: bFile });
	expect(acknowledgeSnapshot(said, "doc", { turn: "first-turn", flushed: false }, now).planner)
		.not.toHaveProperty("plannerUnsaved");
	// Its latest turn saved: nothing is left unsaved.
	let saved = acknowledgeSnapshot(said, "doc", {
		turn: "first-turn",
		generation: 1,
		attestation,
		snapshot: snapshotId,
		manifestSha256,
	}, now);
	expect(saved.result).toBe(true);
	expect(saved.planner).not.toHaveProperty("plannerUnsaved");
	// A job's word on its own turn keeps the Planner's list, whatever it names.
	let job = acknowledgeSnapshot(said, "doc", {
		turn: "job-turn",
		session: "job",
		flushed: false,
		omitted: bFile,
	}, now);
	expect(job.planner?.plannerUnsaved ?? aFile).toEqual(aFile);
	// A late report of an older turn changes none of it.
	let late = acknowledgeSnapshot(said, "doc", {
		turn: "older-turn",
		flushed: false,
		omitted: bFile,
		late: true,
	}, now);
	expect(late.planner?.plannerUnsaved ?? aFile).toEqual(aFile);
});

test("a save is taken only from the document's own machine, on its current chain, with its Planner's turn on record", () => {
	let report = {
		turn: "first-turn",
		generation: 1,
		attestation,
		snapshot: snapshotId,
		manifestSha256,
	};
	expect(acknowledgeSnapshot(issued, "doc", report, now).result).toBe(true);
	let { plannerTurn: _, ...noTurn } = vm;
	for (
		let [why, changed] of [
			["no machine", { ...issued, machine: undefined }],
			["another document's runner", {
				...issued,
				machine: {
					...vm,
					lease: {
						key: runnerKey("other", "alice"),
						document: "other",
						userId: "alice",
						at: new Date(now),
					},
				},
			}],
			["no Planner turn on record", { ...issued, machine: noTurn }],
			["launched for another chain", {
				...issued,
				machine: { ...vm, snapshotMode: { chain: "planner-1", kind: "image" as const } },
			}],
		] as const
	) {
		expect(acknowledgeSnapshot(changed as SnapshotView, "doc", report, now), why).toEqual({
			result: false,
		});
	}
});

test("an image save is refused, with nothing marked unsaved, while its machine's key or the chain's record doesn't let it publish", () => {
	let report = {
		turn: "first-turn",
		generation: 1,
		attestation,
		snapshot: snapshotId,
		manifestSha256,
	};
	let { helperPublicKey: _, ...keyless } = vm;
	for (
		let [why, changed] of [
			["no helper key", { ...issued, machine: keyless }],
			["its signer revoked", {
				...issued,
				machine: { ...vm, snapshotSignerRevokedAt: new Date(now) },
			}],
			["the record is another machine's", {
				...issued,
				state: { ...issued.state!, machineId: "other" },
			}],
			["the record is another chain's", {
				...issued,
				state: { ...issued.state!, chain: "planner-1" },
			}],
			["a loss being settled", { ...issued, state: { ...issued.state!, loss: { at: now } } }],
			["an alias being published", {
				...issued,
				state: {
					...issued.state!,
					alias: {
						fromGeneration: 1,
						generation: 3,
						machineId: "current",
						contentHash: "c".repeat(64),
					},
				},
			}],
			["an alias blocked", { ...issued, state: { ...issued.state!, aliasBlocked: true as const } }],
		] as const
	) {
		expect(acknowledgeSnapshot(changed as SnapshotView, "doc", report, now), why).toEqual({
			result: false,
		});
	}
});

test("a saved head keeps only the turns Chopin gave after the one it saved", () => {
	let given: SnapshotView = {
		...view,
		state: {
			...state,
			issuedTurns: [{ turn: "zero-turn" }, { turn: "first-turn" }, { turn: "third-turn" }],
		},
	};
	let saved = acknowledgeSnapshot(given, "doc", {
		turn: "first-turn",
		generation: 1,
		attestation,
		snapshot: snapshotId,
		manifestSha256,
	}, now);
	expect(saved.state?.issuedTurns).toEqual([{ turn: "third-turn" }]);
});

test("the recorded head reported again is saved only as it was: same generation, signer, turn and files", () => {
	let report = {
		turn: "first-turn",
		generation: 1,
		attestation,
		snapshot: snapshotId,
		manifestSha256,
	};
	let recorded: SnapshotView = {
		...view,
		state: acknowledgeSnapshot(issued, "doc", report, now).state,
	};
	expect(acknowledgeSnapshot(recorded, "doc", report, now).result).toBe(true);
	let otherFiles = helper.sign("checkpoint", now + 60_000, {
		document: "doc",
		chain: "planner-0",
		baseId: "base",
		generation: 1,
		digest: "e".repeat(64),
		turn: "first-turn",
	});
	expect(acknowledgeSnapshot(recorded, "doc", { ...report, attestation: otherFiles }, now))
		.toMatchObject({ result: false, planner: { plannerSaved: false } });
	let otherSigner = {
		...recorded,
		state: { ...recorded.state!, head: { ...recorded.state!.head!, signerMachineId: "other" } },
	};
	expect(acknowledgeSnapshot(otherSigner, "doc", report, now))
		.toMatchObject({ result: false, planner: { plannerSaved: false } });
	let otherTurn = {
		...recorded,
		state: { ...recorded.state!, head: { ...recorded.state!.head!, turn: "zero-turn" } },
	};
	expect(acknowledgeSnapshot(otherTurn, "doc", report, now))
		.toMatchObject({ result: false, planner: { plannerSaved: false } });
	// Neither a generation past the next, nor an older one, is taken, though each is signed as it says.
	let third = helper.sign("checkpoint", now + 60_000, {
		document: "doc",
		chain: "planner-0",
		baseId: "base",
		generation: 3,
		digest: "d".repeat(64),
		turn: "first-turn",
	});
	expect(
		acknowledgeSnapshot(recorded, "doc", { ...report, generation: 3, attestation: third }, now),
	)
		.toMatchObject({ result: false, planner: { plannerSaved: false } });
	let second = {
		...recorded,
		state: { ...recorded.state!, head: { ...recorded.state!.head!, generation: 2 } },
	};
	expect(acknowledgeSnapshot(second, "doc", report, now))
		.toMatchObject({ result: false, planner: { plannerSaved: false } });
});

test("a job's save clears only that job's turn, and leaves the Planner's own saved state as it was", () => {
	let jobView: SnapshotView = {
		...view,
		machine: { ...vm, plannerSaved: false, plannerJobs: { job: "job-turn", other: "other-turn" } },
		state: { ...state, issuedTurns: [{ turn: "job-turn", session: "job" }] },
	};
	let jobAttestation = helper.sign("checkpoint", now + 60_000, {
		document: "doc",
		chain: "planner-0",
		baseId: "base",
		generation: 1,
		digest: "d".repeat(64),
		turn: "job-turn",
	});
	let saved = acknowledgeSnapshot(jobView, "doc", {
		turn: "job-turn",
		session: "job",
		generation: 1,
		attestation: jobAttestation,
		snapshot: snapshotId,
		manifestSha256,
	}, now);
	expect(saved.result).toBe(true);
	expect(saved.planner).toMatchObject({
		plannerSaved: false,
		plannerJobs: { other: "other-turn" },
	});
	expect(saved.planner?.plannerJobs).not.toHaveProperty("job");
	expect(saved.state?.head).toMatchObject({ generation: 1, turn: "job-turn" });
	// A job's unsaved turn marks nothing of the Planner unsaved.
	expect(
		acknowledgeSnapshot(jobView, "doc", { turn: "job-turn", session: "job", flushed: false }, now),
	)
		.toEqual({ result: false });
});

test("on a machine that saves no images, a flushed turn is saved by the Planner's or a job's own word", () => {
	let plain: SnapshotView = {
		...view,
		machine: {
			...vm,
			snapshotMode: { chain: "planner-0", kind: "legacy" },
			plannerSaved: false,
			plannerUnsaved: [{ reason: "uncommitted", path: "a.ts", bytes: 12 }],
			plannerJobs: { job: "job-turn" },
		},
	};
	let own = acknowledgeSnapshot(plain, "doc", { turn: "first-turn" }, now);
	expect(own.result).toBe(true);
	expect(own.planner).toMatchObject({ plannerSaved: true, plannerJobs: { job: "job-turn" } });
	expect(own.planner).not.toHaveProperty("plannerUnsaved");
	expect(own.state).toBeUndefined();
	let job = acknowledgeSnapshot(plain, "doc", { turn: "job-turn", session: "job" }, now);
	expect(job.result).toBe(true);
	expect(job.planner).toMatchObject({ plannerSaved: false, plannerJobs: {} });
	// Not its latest turn: nothing is taken.
	expect(acknowledgeSnapshot(plain, "doc", { turn: "older-turn" }, now)).toEqual({ result: false });
});

test("a late report of a turn Chopin gave saves it as the next head, though it isn't the Planner's latest", () => {
	let later: SnapshotView = {
		...view,
		machine: { ...vm, plannerTurnId: "second-turn" },
		state: { ...state, issuedTurns: [{ turn: "first-turn" }, { turn: "second-turn" }] },
	};
	let report = {
		turn: "first-turn",
		generation: 1,
		attestation,
		snapshot: snapshotId,
		manifestSha256,
		late: true as const,
	};
	let saved = acknowledgeSnapshot(later, "doc", report, now);
	expect(saved.result).toBe(true);
	expect(saved.state?.head).toMatchObject({ generation: 1, turn: "first-turn" });
	expect(saved.state?.issuedTurns).toEqual([{ turn: "second-turn" }]);
	// Not the Planner's latest: its own saved state isn't touched.
	expect(saved.planner).toBeUndefined();
	// A late report of a turn Chopin never gave is not taken.
	let { issuedTurns: _, ...ungiven } = later.state!;
	expect(acknowledgeSnapshot({ ...later, state: ungiven }, "doc", report, now)).toEqual({
		result: false,
	});
});

test("a save records its memory image only when the helper signed it terminal, written with the key version issued to that runner, as that version's one image", () => {
	let image = {
		memory: { digest: "6".repeat(64), bytes: 24 * 2 ** 30 },
		state: { digest: "7".repeat(64), bytes: 2_000_000 },
		config: { digest: "8".repeat(64), bytes: 4_096 },
		parent: null,
		compat: {
			cpuFeatures: "a".repeat(64),
			vmm: "b".repeat(64),
			firmware: "c".repeat(64),
			toolsDisk: null,
			memoryBytes: 24 * 2 ** 30,
			snapshotFormat: 1,
			devices: "f".repeat(64),
		},
		terminal: true,
	};
	let sleep = (change: Partial<typeof image> = {}) =>
		helper.sign("checkpoint", now + 60_000, {
			document: "doc",
			chain: "planner-0",
			baseId: "base",
			generation: 1,
			digest: "d".repeat(64),
			turn: "first-turn",
			...image,
			...change,
		});
	let place = `mem-${"3".repeat(32)}`;
	let keyId = "a".repeat(16);
	let save = (
		signed: unknown,
		memory?: { reseeds: boolean; keyVersion: number; snapshotId: string; keyId: string },
		memoryKey: SnapshotView["memoryKey"] | null = { version: 3, snapshotId: place, keyId },
	) =>
		acknowledgeSnapshot({ ...issued, ...(memoryKey ? { memoryKey } : {}) }, "doc", {
			turn: "first-turn",
			generation: 1,
			attestation: signed,
			snapshot: snapshotId,
			manifestSha256,
			...(memory ? { memory: { ...memory, repositoryId: "repo" } } : {}),
		}, now);
	let said = { reseeds: true, keyVersion: 3, snapshotId: place, keyId };
	let recorded = save(sleep(), said);
	expect(recorded.result).toBe(true);
	expect(recorded.state?.head?.memory).toEqual({
		memory: image.memory,
		state: image.state,
		config: image.config,
		document: "doc",
		terminal: true,
		compatibility: image.compat,
		reseeds: true,
		authority: { requester: "alice", repositoryId: "repo", credentialSet: "planner-v1" },
		keyVersion: 3,
	});
	// The same image again under its version, as a retry or a later generation would report it: recorded.
	expect(
		save(sleep(), said, { version: 3, snapshotId: place, keyId, image: image.memory.digest })
			.state?.head,
	)
		.toHaveProperty("memory");
	// Saved as files alone: a turn-end image, a key version not this runner's, or none issued to it, a place or a key
	// ID other than the ones issued with its version, an image other than the one its version was first recorded
	// with, or no memory said with the report.
	for (
		let [why, change, memory, memoryKey] of [
			["turn-end", { terminal: false }, said, { version: 3, snapshotId: place, keyId }],
			["another runner's key", {}, said, { version: 4, snapshotId: place, keyId }],
			["no key issued", {}, said, null],
			[
				"a place not issued with its version",
				{},
				{ ...said, snapshotId: `mem-${"4".repeat(32)}` },
				{ version: 3, snapshotId: place, keyId },
			],
			[
				"written with another key than the one issued with its version",
				{},
				{ ...said, keyId: "b".repeat(16) },
				{ version: 3, snapshotId: place, keyId },
			],
			[
				"a second image under one version",
				{ memory: { digest: "5".repeat(64), bytes: 24 * 2 ** 30 } },
				said,
				{ version: 3, snapshotId: place, keyId, image: image.memory.digest },
			],
			["nothing said", {}, undefined, { version: 3, snapshotId: place, keyId }],
		] as const
	) {
		let saved = save(sleep(change), memory, memoryKey);
		expect(saved.result, why).toBe(true);
		expect(saved.state?.head, why).toBeDefined();
		expect(saved.state?.head, why).not.toHaveProperty("memory");
	}
});

test("a wake on a new machine keeps every chain-level SnapshotState field and resets every machine-level one", () => {
	let head = {
		generation: 2,
		baseId: "base",
		digest: "2".repeat(64),
		turn: "second-turn",
		signerKeyId: "signer-key",
		signerMachineId: "old-machine",
		recordedAt: now - 10_000,
		attestationFingerprint: "3".repeat(64),
		snapshotId,
		manifestSha256,
	};
	let full = {
		chain: "planner-0",
		machineId: "old-machine",
		baseId: "base",
		baseContent: { id: "base-content", rawSha256: "4".repeat(64), compactSha256: "5".repeat(64) },
		head,
		alias: {
			fromGeneration: 1,
			generation: 3,
			machineId: "old-machine",
			contentHash: "6".repeat(64),
		},
		aliasBlocked: true as const,
		issuedTurns: [{ turn: "pending-turn" }],
		notices: [{ id: "notice-1", text: "kept notice" }],
		rollback: { record: { ...head, generation: 1 } },
		sealed: true as const,
		fork: { document: "source-doc", chain: "planner-0", record: { ...head, generation: 1 } },
		forkedFrom: { document: "source-doc", generation: 1 },
		loss: { at: now - 2_000, settled: true as const },
	} satisfies Required<SnapshotState>;

	const CHAIN_FIELDS = [
		"chain",
		"baseId",
		"baseContent",
		"head",
		"notices",
		"rollback",
		"sealed",
		"aliasBlocked",
		"fork",
		"forkedFrom",
	] as const satisfies readonly (keyof SnapshotState)[];
	const MACHINE_FIELDS = [
		"machineId",
		"issuedTurns",
		"alias",
		"loss",
	] as const satisfies readonly (keyof SnapshotState)[];

	expect(([...CHAIN_FIELDS, ...MACHINE_FIELDS] as string[]).toSorted()).toEqual(
		Object.keys(full).toSorted(),
	);

	let woken = prepareSnapshotWake(
		{ ...view, state: full, machine: { ...vm, id: "next-machine" } },
		"doc",
		{
			id: "base",
			repositoryId: "repo",
			digest: "0".repeat(64),
			machineId: "builder",
			contentId: full.baseContent.id,
			rawSha256: full.baseContent.rawSha256,
			compactSha256: full.baseContent.compactSha256,
		},
	);
	expect(woken.result.kind).toBe("ready");
	expect(woken.state).toBeDefined();
	for (let key of CHAIN_FIELDS) {
		expect(woken.state![key], `chain field ${key}`).toEqual(full[key]);
	}
	expect(woken.state!.machineId).toBe("next-machine");
	for (let key of MACHINE_FIELDS) {
		if (key === "machineId") continue;
		expect(woken.state![key], `machine field ${key}`).toBeUndefined();
	}
});

/** Reference implementation: the pre-fast-path fenced editSnapshots callback in runnerSnapshotStart. */
function fencedSnapshotStartReference(
	input: { chain: string; state: SnapshotState | undefined; machine: StoredMachine | undefined },
	documentId: string,
	enabled: boolean,
) {
	let { chain, state, machine } = input;
	let mode = machine?.snapshotMode?.chain === chain ? machine.snapshotMode.kind : undefined;
	if (
		state?.chain === chain
		&& (state.head || state.fork || (state.loss && !state.loss.settled))
	) {
		return {
			result: {
				chain,
				blocked: state.aliasBlocked,
				alias: !!state.alias,
				image: mode === "image",
				saved: !!state.head,
				fork: !state.head && !!state.fork,
			},
			mode: undefined as "legacy" | undefined,
		};
	}
	let may = !!machine && !machine.revokedAt && machine.owner.kind === "pool" && !machine.spentAt
		&& machine.lease?.document === documentId;
	return {
		result: undefined,
		mode: enabled && !mode && may ? ("legacy" as const) : undefined,
	};
}

test("decideSnapshotStart matches the fenced editSnapshots callback across all attach combinations", () => {
	let chain = "planner-0";
	let headRecord = {
		generation: 1,
		baseId: "base",
		digest: "1".repeat(64),
		turn: "t1",
		signerKeyId: "k1",
		signerMachineId: "current",
		attestationFingerprint: "f".repeat(64),
		snapshotId: `snap-${"1".repeat(32)}`,
		manifestSha256: "2".repeat(64),
		recordedAt: now,
	};
	let modes: Array<{ name: string; snapshotMode: StoredMachine["snapshotMode"] }> = [
		{ name: "unset", snapshotMode: undefined },
		{ name: "image", snapshotMode: { chain, kind: "image" } },
		{ name: "legacy", snapshotMode: { chain, kind: "legacy" } },
		{ name: "other-chain", snapshotMode: { chain: "planner-99", kind: "image" } },
	];
	let machines: Array<
		{ name: string; build: (mode: StoredMachine["snapshotMode"]) => StoredMachine | undefined }
	> = [
		{ name: "may", build: snapshotMode => ({ ...vm, snapshotMode }) },
		{ name: "revoked", build: snapshotMode => ({ ...vm, snapshotMode, revokedAt: new Date(now) }) },
		{ name: "spent", build: snapshotMode => ({ ...vm, snapshotMode, spentAt: new Date(now) }) },
		{
			name: "wrong-doc",
			build: snapshotMode => ({
				...vm,
				snapshotMode,
				lease: {
					key: runnerKey("other-doc", "alice"),
					document: "other-doc",
					userId: "alice",
					at: new Date(now),
				},
			}),
		},
		{ name: "missing", build: () => undefined },
	];
	let states: Array<{ name: string; value: SnapshotState | undefined }> = [
		{ name: "none", value: undefined },
		{
			name: "other-chain",
			value: { chain: "planner-99", machineId: "current", baseId: "base", head: headRecord },
		},
		{ name: "head", value: { chain, machineId: "current", baseId: "base", head: headRecord } },
		{
			name: "fork",
			value: {
				chain,
				machineId: "current",
				baseId: "base",
				fork: { document: "parent", chain: "planner-0", record: headRecord },
			},
		},
		{
			name: "unsettled-loss",
			value: { chain, machineId: "current", baseId: "base", loss: { at: now, turn: "t1" } },
		},
		{
			name: "settled-loss",
			value: {
				chain,
				machineId: "current",
				baseId: "base",
				loss: { at: now, turn: "t1", settled: true },
			},
		},
		{
			name: "alias",
			value: {
				chain,
				machineId: "current",
				baseId: "base",
				head: headRecord,
				alias: {
					fromGeneration: 1,
					generation: 2,
					machineId: "current",
					contentHash: "3".repeat(64),
				},
			},
		},
		{
			name: "alias-blocked",
			value: { chain, machineId: "current", baseId: "base", head: headRecord, aliasBlocked: true },
		},
	];

	let cases = 0;
	for (let enabled of [false, true]) {
		for (let m of modes) {
			for (let who of machines) {
				let currentMachine = who.build(m.snapshotMode);
				for (let st of states) {
					cases++;
					let label = `enabled=${enabled} mode=${m.name} machine=${who.name} state=${st.name}`;
					let expected = fencedSnapshotStartReference(
						{ chain, state: st.value, machine: currentMachine },
						"doc",
						enabled,
					);
					let actual = decideSnapshotStart(
						{ chain, state: st.value, machine: currentMachine },
						"doc",
						enabled,
					);
					expect(actual.startup, label).toEqual(expected.result);
					expect(actual.writeLegacy, label).toBe(expected.mode === "legacy");
				}
			}
		}
	}
	expect(cases).toBe(320);
});
