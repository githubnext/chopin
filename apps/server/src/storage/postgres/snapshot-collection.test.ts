import { expect, test } from "bun:test";
import { SQL } from "bun";

import { prepareSnapshotWake } from "../../experiments/snapshot-generations";
import { runnerKey } from "../../experiments/runner-key";
import { userAndChannel } from "../contract-support";
import { helper, recordedBase } from "../snapshot-collection-contract";
import { PostgresStorage } from "./adapter";

let url = process.env.TEST_DATABASE_URL;

test.skipIf(!url)(
	"a document's collection and a runner leased and woken at the same moment never both go ahead: the wake waits for the collection's end",
	async () => {
		let one = new PostgresStorage(url!);
		let two = new PostgresStorage(url!);
		try {
			await one.migrate();
			for (let round = 0; round < 12; round++) {
				let { userId, channelId, repositoryId, lease } = await userAndChannel(one);
				let base = await recordedBase(one, lease, userId, repositoryId);
				let runner = await helper(one, userId);
				let wake = () =>
					two.machines.editSnapshots(
						lease,
						channelId,
						runner.machine.id,
						view => prepareSnapshotWake(view, channelId, base),
						{ pinBase: { id: base.id, os: base.os, image: base.image } },
					);
				// Two servers' transactions race: one begins a collection, the other leases a runner and
				// hands it its wake.
				let [begun, woken] = await Promise.all([
					one.machines.beginDocumentCollection(lease, repositoryId, channelId),
					(async () => {
						await two.machines.lease(lease, runner.machine.id, {
							key: runnerKey(channelId, userId),
							document: channelId,
							userId,
						}, new Date());
						return (await wake())?.kind;
					})(),
				]);
				expect([round, begun !== "busy" && woken === "ready"]).toEqual([round, false]);
				if (begun !== "busy") {
					expect([round, woken]).toEqual([round, "pending"]);
					await one.machines.endCollection(lease, begun.epoch);
					expect((await wake())?.kind).toBe("ready");
				}
			}
		} finally {
			await Promise.all([one.close(), two.close()]);
		}
	},
);

test.skipIf(!url)(
	"a fork's copy that runs out of time while its recording write waits for the fork's row, or its copier's, records nothing",
	async () => {
		let one = new PostgresStorage(url!);
		let holder = new SQL(url!);
		try {
			await one.migrate();
			let { userId, channelId: source, repositoryId, lease } = await userAndChannel(one);
			let base = await recordedBase(one, lease, userId, repositoryId);
			let signer = await helper(one, userId);
			let copier = await helper(one, userId);
			let destination = crypto.randomUUID();
			await one.channels.create({
				id: destination,
				repositoryId,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: "Started from a saved point",
				createdBy: userId,
				now: new Date(),
			});
			let record = {
				generation: 1,
				baseId: base.id,
				digest: "d".repeat(64),
				turn: "turn-1",
				signerKeyId: "k".repeat(16),
				signerMachineId: signer.machine.id,
				recordedAt: Date.now(),
				attestationFingerprint: "a".repeat(64),
				snapshotId: `snap-${"a".repeat(32)}`,
				manifestSha256: "b".repeat(64),
			};
			// A sealed fork waiting on its first generation, as a fork with encryption on keeps it.
			await one.machines.editSnapshots(lease, destination, undefined, () => ({
				result: undefined,
				state: {
					chain: "planner-0",
					machineId: "",
					baseId: base.id,
					fork: { document: source, chain: "planner-0", record },
					sealed: true as const,
				},
			}));
			// Other transactions hold the fork's row, and then the reporting copier's, past the copy's end.
			let token = (await one.machines.get(copier.machine.id))!.tokenHash;
			for (let [table, row] of [["channels", destination], ["machines", copier.machine.id]]) {
				let copy = crypto.randomUUID();
				if (table === "machines") {
					// A fresh copy for the second round: the first ended.
					let next = await helper(one, userId);
					copier = next;
					token = (await one.machines.get(next.machine.id))!.tokenHash;
					row = next.machine.id;
				}
				expect(
					await one.machines.leaseCopier(lease, {
						id: copy,
						destination,
						machineId: copier.machine.id,
						forMs: 400,
					}),
				).toBe("leased");
				let held = holder.begin(async transaction => {
					await transaction.unsafe(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, [row]);
					await Bun.sleep(900);
				});
				await Bun.sleep(100);
				let ended = await one.machines.endCopy(
					lease,
					copy,
					copier.machine.id,
					"recorded",
					{
						...record,
						turn: `copy-${copy}`,
						signerMachineId: copier.machine.id,
						attestationFingerprint: "c".repeat(64),
						snapshotId: `snap-${"c".repeat(32)}`,
					},
					token,
				);
				await held;
				expect([table, ended]).toEqual([table, "expired"]);
			}
			let state = await one.machines.editSnapshots(lease, destination, undefined, view => ({
				result: view.state,
			}));
			expect([state?.head, state?.fork?.document]).toEqual([undefined, source]);
		} finally {
			await holder.close();
			await one.close();
		}
	},
);
