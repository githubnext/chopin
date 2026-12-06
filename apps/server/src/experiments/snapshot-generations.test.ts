import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { SnapshotState, SnapshotView, StoredMachine } from "../storage/model";
import { signer } from "./pool-signed";
import { runnerKey } from "./runner-key";
import {
	acknowledgeSnapshot,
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
