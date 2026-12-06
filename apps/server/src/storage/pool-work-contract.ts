import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { Experiments } from "../experiments/service";
import { runnerKey } from "../experiments/runner-key";
import { contractId as id, openedStorage, testLease, userAndChannel } from "./contract-support";
import { machine, owner } from "./machine-contract";

import { StorageError } from "./errors";

import type { StorageFactory } from "./contract-support";
import type { PlannerHeldSession } from "./model";
import type { StorageAdapter } from "./port";

const AT = new Date("2026-01-04T05:06:07.891Z");

function bytes(): Uint8Array {
	return crypto.getRandomValues(new Uint8Array(32));
}

/** How an operator's inventory names a digest: the first 16 hex digits of its bytes' SHA-256. */
function prefix(digest: Uint8Array) {
	return createHash("sha256").update(digest).digest("hex").slice(0, 16);
}

/** A pool machine leased to a document's runner, with one instance of each kind of work on it. */
async function busy(storage: StorageAdapter) {
	let { channelId, userId, lease } = await userAndChannel(storage);
	let machineId = crypto.randomUUID();
	let tokenHash = bytes();
	await storage.machines.create({
		id: machineId,
		owner: { kind: "pool" },
		label: "pool-linux-1",
		repositories: [],
		autoRun: false,
		tokenHash,
		createdAt: AT,
		lastSeenAt: AT,
	});
	expect(
		await storage.machines.lease(
			lease,
			machineId,
			{ key: runnerKey(channelId, userId), document: channelId, userId },
			AT,
		),
	).toBe(true);
	let credential = bytes();
	await storage.plannerCredentials.put({
		digest: credential,
		machineId,
		channelId,
		expiresAt: new Date("2026-01-04T06:06:07.891Z"),
	});
	let launch = id("launch");
	let placeholder = bytes();
	await storage.aiPlaceholders.put([{
		digest: placeholder,
		launchId: launch,
		launchDigest: bytes(),
		userId,
		provider: "openai",
		machineId,
		channelId,
		generation: 0,
		expiresAt: new Date("2026-01-04T06:06:07.891Z"),
	}]);
	await storage.plannerHolds.put(lease, {
		channelId,
		userId,
		login: "octocat",
		generation: 4,
		sessions: [],
		suspendedAt: AT,
		machineId,
		machine: "pool-linux-1",
	});
	// An investigation asked for at AT, queued and claimed by the machine.
	let experiments = new Experiments(storage.experiments, () => lease, () => {}, () => AT.getTime());
	let draft = await experiments.create(channelId, userId, "Measure startup");
	expect(
		await storage.experiments.save(
			{ ...draft, state: "queued", connectionId: "initial", revision: 1 },
			draft.revision,
			lease,
		),
	).toBe(true);
	await experiments.claim(draft.id, "initial", {
		machineId,
		tokenHash: Buffer.from(tokenHash).toString("hex"),
	});
	// A build still running there, one that ended there, and one running elsewhere.
	await storage.collaboration.commit({
		channelId,
		lease,
		expectedRevision: 0,
		operationId: id("builds"),
		epoch: "epoch-builds",
		sidecar: {
			builds: [
				{ id: "build-ended", state: "stopped", machineId },
				{ id: "build-elsewhere", state: "running", machineId: crypto.randomUUID() },
				{ id: "build-running", state: "running", machineId },
			],
		},
		events: [],
		now: AT,
	});
	let active = [
		`credential:${channelId}:${prefix(credential)}`,
		`launch:${launch}:openai:${prefix(placeholder)}`,
		`investigation:${draft.id}@2026-01-04T05:06:07.891000`,
		// Its sessions, none, as PostgreSQL writes them ("[]"), hashed.
		`hold:${channelId}:4:${lease.fencing}:4f53cda18c2baa0c`,
		`build:${channelId}:build-running`,
		`lease:${channelId}@2026-01-04T05:06:07.891000`,
	].sort();
	let work = [...active, `build:${channelId}:build-ended`].sort();
	return {
		machineId,
		channelId,
		userId,
		lease,
		work,
		active,
		workHash: createHash("sha256").update(JSON.stringify(work)).digest("hex"),
	};
}

export function poolWorkContract(name: string, factory: StorageFactory) {
	describe(`${name} pool machine work`, () => {
		test("lists the work recorded on a pool machine as an operator's inventory names it", async () => {
			let storage = await openedStorage(factory);
			try {
				let { machineId, work, active, workHash } = await busy(storage);
				expect(await storage.machines.poolWork(machineId)).toEqual({
					work,
					ended: active,
					workHash,
				});
				// A person's machine, or none, has no pool work to list.
				let theirs = machine(await owner(storage));
				await storage.machines.create(theirs);
				expect(await storage.machines.poolWork(theirs.id)).toBeUndefined();
				expect(await storage.machines.poolWork(crypto.randomUUID())).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("revokes a pool machine only while its work is what the operator saw, and answers what it ended", async () => {
			let storage = await openedStorage(factory);
			try {
				let { machineId, work, active, workHash } = await busy(storage);
				let now = new Date("2026-01-04T05:07:00.000Z");
				// Work that isn't what was seen: nothing is revoked, and the work as it is now is answered.
				let stale = createHash("sha256").update(JSON.stringify(work.slice(1))).digest("hex");
				expect(
					await storage.machines.revokePoolIfWork(
						await testLease(storage),
						machineId,
						now,
						stale,
						true,
					),
				).toEqual({ revoked: false, reason: "work-changed", work, ended: active, workHash });
				let kept = await storage.machines.get(machineId);
				expect(kept?.revokedAt).toBeUndefined();
				expect(kept?.snapshotSignerRevokedAt).toBeUndefined();
				// As seen: revoked, its snapshot signer with it, and what that ended answered.
				expect(
					await storage.machines.revokePoolIfWork(
						await testLease(storage),
						machineId,
						now,
						workHash,
						true,
					),
				).toEqual({ revoked: true, work, ended: active, workHash });
				let revoked = await storage.machines.get(machineId);
				expect(revoked?.revokedAt).toEqual(now);
				expect(revoked?.snapshotSignerRevokedAt).toEqual(now);
				expect(await storage.machines.poolWork(machineId)).toBeUndefined();
				// Once revoked, there is nothing live to revoke.
				expect(
					await storage.machines.revokePoolIfWork(
						await testLease(storage),
						machineId,
						now,
						workHash,
						true,
					),
				).toEqual({ revoked: false, reason: "not-found" });
			} finally {
				await storage.close();
			}
		});

		test("a link hold that gains work at the same generation and writer lease is another instance, so the work read before it no longer matches", async () => {
			let storage = await openedStorage(factory);
			try {
				let { machineId, channelId, userId, lease } = await busy(storage);
				let hold = (sessions: PlannerHeldSession[]) =>
					storage.plannerHolds.put(lease, {
						channelId,
						userId,
						login: "octocat",
						generation: 4,
						sessions,
						suspendedAt: AT,
						machineId,
						machine: "pool-linux-1",
					});
				let holdOf = async () =>
					(await storage.machines.poolWork(machineId))!.work.find(item => item.startsWith("hold:"));
				let session = { id: "session-1", waiting: ["request-1"], owed: [], stops: [] };
				await hold([session]);
				// The sessions as PostgreSQL writes them from jsonb, hashed:
				// [{"id": "session-1", "owed": [], "stops": [], "waiting": ["request-1"]}]
				expect(await holdOf()).toBe(`hold:${channelId}:4:${lease.fencing}:d5e1d30117e1d292`);
				let seen = (await storage.machines.poolWork(machineId))!;
				// The session takes up an AI launch: the same hold, generation and writer lease.
				await hold([{ ...session, aiLaunchId: "launch-2" }]);
				expect(await holdOf()).toBe(`hold:${channelId}:4:${lease.fencing}:6cdb668ab33e38f1`);
				let now = new Date("2026-01-04T05:07:00.000Z");
				let refused = await storage.machines.revokePoolIfWork(
					await testLease(storage),
					machineId,
					now,
					seen.workHash,
					false,
				);
				expect(refused.revoked).toBe(false);
				expect((await storage.machines.get(machineId))?.revokedAt).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("a link hold's sessions are named as PostgreSQL writes them, numbers with exponents included", async () => {
			let storage = await openedStorage(factory);
			try {
				let { machineId, channelId, userId, lease } = await busy(storage);
				await storage.plannerHolds.put(lease, {
					channelId,
					userId,
					login: "octocat",
					generation: 4,
					sessions: [{
						id: "session-1",
						waiting: [],
						owed: [{ measurement: 1e-7, large: 1.5e+22, mid: -2.5e-7, plain: 0.1 }],
						stops: [],
					}],
					suspendedAt: AT,
					machineId,
					machine: "pool-linux-1",
				});
				// PostgreSQL writes them [{"id": "session-1", "owed": [{"mid": -0.00000025, "large":
				// 15000000000000000000000, "plain": 0.1, "measurement": 0.0000001}], "stops": [], "waiting": []}].
				expect((await storage.machines.poolWork(machineId))!.work).toContain(
					`hold:${channelId}:4:${lease.fencing}:8192d2c22585f63a`,
				);
			} finally {
				await storage.close();
			}
		});

		test("no link hold is written for a machine once it is revoked", async () => {
			let storage = await openedStorage(factory);
			try {
				let { machineId, channelId, userId, lease, workHash } = await busy(storage);
				let now = new Date("2026-01-04T05:07:00.000Z");
				expect(
					(await storage.machines.revokePoolIfWork(
						await testLease(storage),
						machineId,
						now,
						workHash,
						false,
					))
						.revoked,
				).toBe(true);
				let before = await storage.plannerHolds.get(channelId);
				let refused = await storage.plannerHolds.put(lease, {
					channelId,
					userId,
					login: "octocat",
					generation: 5,
					sessions: [],
					suspendedAt: now,
					machineId,
					machine: "pool-linux-1",
				}).then(() => undefined, (error: unknown) => error);
				expect(refused).toBeInstanceOf(StorageError);
				expect((refused as StorageError).failure).toBe("conflict");
				expect(await storage.plannerHolds.get(channelId)).toEqual(before);
			} finally {
				await storage.close();
			}
		});

		test("leaves the snapshot signer alone where it isn't asked to revoke it, and a person's machine unrevoked", async () => {
			let storage = await openedStorage(factory);
			try {
				let { machineId, workHash } = await busy(storage);
				let now = new Date("2026-01-04T05:07:00.000Z");
				expect(
					(await storage.machines.revokePoolIfWork(
						await testLease(storage),
						machineId,
						now,
						workHash,
						false,
					))
						.revoked,
				).toBe(true);
				let revoked = await storage.machines.get(machineId);
				expect(revoked?.revokedAt).toEqual(now);
				expect(revoked?.snapshotSignerRevokedAt).toBeUndefined();
				let theirs = machine(await owner(storage));
				await storage.machines.create(theirs);
				let empty = createHash("sha256").update("[]").digest("hex");
				expect(
					await storage.machines.revokePoolIfWork(
						await testLease(storage),
						theirs.id,
						now,
						empty,
						false,
					),
				).toEqual({ revoked: false, reason: "not-found" });
				expect((await storage.machines.get(theirs.id))?.revokedAt).toBeUndefined();
			} finally {
				await storage.close();
			}
		});
	});
}
