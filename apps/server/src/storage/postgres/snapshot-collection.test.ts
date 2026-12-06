import { expect, test } from "bun:test";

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
