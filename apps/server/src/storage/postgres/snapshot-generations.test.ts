import { expect, test } from "bun:test";
import { generateKeyPairSync, randomInt } from "node:crypto";
import { signer } from "../../experiments/pool-signed";
import { runnerKey } from "../../experiments/runner-key";
import {
	acknowledgeSnapshot,
	markSnapshotLoss,
	prepareSnapshotWake,
	resolveSnapshotLoss,
	storeIssuedSnapshotTurn,
} from "../../experiments/snapshot-generations";
import { userAndChannel } from "../contract-support";
import { machine } from "../machine-contract";
import { PostgresStorage } from "./adapter";

let url = process.env.TEST_DATABASE_URL;

test.skipIf(!url)(
	"two servers cannot record conflicting checkpoints or save against a spent lease",
	async () => {
		let one = new PostgresStorage(url!);
		let two = new PostgresStorage(url!);
		try {
			await one.migrate();
			let { channelId, repositoryId, userId, lease } = await userAndChannel(one);
			let userKey = signer(
				generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" })
					.toString(),
			);
			let now = new Date();
			let runner = machine(userId, {
				owner: { kind: "pool" },
				repositories: [],
				autoRun: false,
				vmId: crypto.randomUUID(),
			});
			delete runner.credentials;
			await one.machines.create(runner);
			let challenge = {
				nonce: String(randomInt(5_000_000_000, 10_000_000_000)),
				purpose: "register-key" as const,
				machineId: runner.id,
				payload: "test",
				issuedAt: now,
				expiresAt: new Date(+now + 60_000),
			};
			expect(await one.machines.reservePoolImageChallenge(challenge, now)).toBe("reserved");
			expect(
				await one.machines.bindPoolImageKey(runner, runner.vmId!, userKey.publicKey, {
					...challenge,
					documentExpiresAt: challenge.expiresAt,
				}, now),
			).toBe(true);
			expect(
				await one.machines.lease(lease, runner.id, {
					key: runnerKey(channelId, userId),
					document: channelId,
					userId,
				}, now),
			).toBe(true);
			let base = {
				id: "test-base",
				repositoryId,
				digest: "b".repeat(64),
				machineId: runner.id,
				contentId: "base-" + "a".repeat(32),
				rawSha256: "1".repeat(64),
				compactSha256: "2".repeat(64),
			};
			expect(
				(await one.machines.editSnapshots(
					lease,
					channelId,
					runner.id,
					view => prepareSnapshotWake(view, channelId, base),
					{ baseSignerId: base.machineId },
				))?.kind,
			).toBe("ready");
			expect(
				await one.machines.plannerRecord(lease, runner.id, {
					plannerTurn: 1,
					plannerTurnId: "turn-1",
				}, undefined),
			).toBe(true);
			// Chopin gave the lease its first turn, so a save of it can be recorded.
			await one.machines.editSnapshots(
				lease,
				channelId,
				runner.id,
				view => storeIssuedSnapshotTurn(view, channelId, { turn: "turn-1" }),
			);
			let save = (storage: PostgresStorage, generation: number, digest: string, turn: string) => {
				let attestation = userKey.sign("checkpoint", +now + 60_000, {
					document: channelId,
					chain: "planner-0",
					generation,
					baseId: base.id,
					digest,
					turn,
				});
				return storage.machines.editSnapshots(
					lease,
					channelId,
					runner.id,
					view =>
						acknowledgeSnapshot(view, channelId, {
							turn,
							generation,
							attestation,
							snapshot: "snap-" + String(generation).repeat(32),
							manifestSha256: digest,
						}, +now),
				);
			};
			// Not saved, the turn's own word names what it couldn't save, and storage keeps it.
			let aFile = [{ reason: "uncommitted", path: "a.ts", bytes: 12 }];
			expect(
				await one.machines.editSnapshots(
					lease,
					channelId,
					runner.id,
					view =>
						acknowledgeSnapshot(
							view,
							channelId,
							{ turn: "turn-1", flushed: false, omitted: aFile },
							+now,
						),
				),
			).toBe(false);
			expect((await two.machines.get(runner.id))?.plannerUnsaved).toEqual(aFile);
			// Asked with its Planner's credential, a change reads when it ends: the time storage's clock
			// gives it left, counted on this process's monotonic clock from before storage was asked.
			let digest = crypto.getRandomValues(new Uint8Array(32));
			let credential = {
				digest,
				machineId: runner.id,
				channelId,
				expiresAt: new Date(Date.now() + 10 * 60_000),
				machineTokenHash: runner.tokenHash,
			};
			expect(await one.plannerCredentials.put(credential)).toBe(true);
			let before = performance.now();
			let ends = await one.machines.editSnapshots(
				lease,
				channelId,
				runner.id,
				view => ({ result: view.credentialEnds }),
				{ credential },
			);
			expect(ends! - before).toBeGreaterThan(9 * 60_000);
			expect(ends! - before).toBeLessThanOrEqual(10 * 60_000);
			let [first, second] = await Promise.all([
				save(one, 1, "1".repeat(64), "turn-1"),
				save(two, 1, "2".repeat(64), "turn-1"),
			]);
			expect([first, second].filter(Boolean)).toHaveLength(1);
			expect((await two.machines.get(runner.id))?.plannerSaved).toBe(false);
			let state = () =>
				two.machines.editSnapshots(lease, channelId, undefined, view => ({ result: view.state }));
			let accepted = (first ? "1" : "2").repeat(64);
			expect((await state())?.head?.digest).toBe(accepted);
			let placement = await two.machines.snapshotPlacement();
			expect(placement.helpers).toContain(runner.id);
			expect(placement.documents).toContainEqual({ document: channelId, chain: "planner-0" });
			expect(await save(two, 1, accepted, "turn-1")).toBe(true);
			expect((await two.machines.get(runner.id))?.plannerSaved).toBe(true);
			// Saved, nothing is left unsaved.
			expect((await two.machines.get(runner.id))?.plannerUnsaved).toBeUndefined();
			expect(
				await one.machines.plannerRecord(lease, runner.id, {
					plannerTurn: 2,
					plannerTurnId: "turn-2",
				}, 1),
			)
				.toBe(true);
			expect(await one.machines.spend(lease, runner.id, now)).toBe(true);
			expect(await save(two, 2, "3".repeat(64), "turn-2")).toBe(false);
			expect((await state())?.head?.generation).toBe(1);
			expect((await two.machines.get(runner.id))?.plannerSaved).toBeUndefined();
			expect(
				await one.machines.editSnapshots(
					lease,
					channelId,
					runner.id,
					view => markSnapshotLoss(view, +now),
				),
			).toBe(true);
			let loss = (await state())!;
			expect(
				await two.machines.editSnapshots(
					lease,
					channelId,
					runner.id,
					view => resolveSnapshotLoss(view, channelId, loss, { kind: "skipped" }, +now),
				),
			).toBe("skipped");
			expect(await two.machines.snapshotNoticeDocuments()).toContain(channelId);
		} finally {
			await Promise.all([one.close(), two.close()]);
		}
	},
);
