import { expect, test } from "bun:test";
import { SQL } from "bun";

import { userAndChannel } from "../contract-support";
import { PostgresStorage } from "./adapter";

let url = process.env.TEST_DATABASE_URL;

/** A database of its own, which no other test's keys or deployment ID reach, dropped after `run`. */
async function ownDatabase(run: (url: string) => Promise<void>) {
	let admin = new SQL(url!);
	let name = `deployment_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
	await admin.unsafe(`CREATE DATABASE ${name}`);
	try {
		let own = new URL(url!);
		own.pathname = `/${name}`;
		await run(own.toString());
	} finally {
		await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
		await admin.close();
	}
}

test.skipIf(!url)(
	"two servers minting the deployment's ID at once keep one, and none is minted where keys are kept without it",
	async () => {
		await ownDatabase(async own => {
			let one = new PostgresStorage(own);
			let two = new PostgresStorage(own);
			try {
				await one.migrate();
				let { channelId, lease } = await userAndChannel(one);
				expect(await one.machines.snapshotDeployment()).toEqual({ keys: false });
				let minted = await Promise.all([
					one.machines.mintSnapshotDeployment(lease, "deployment-one"),
					two.machines.mintSnapshotDeployment(lease, "deployment-two"),
				]);
				expect(minted[0]).toBe(minted[1]);
				expect(["deployment-one", "deployment-two"]).toContain(minted[0]!);
				expect((await two.machines.snapshotDeployment()).id).toBe(minted[0]!);
				expect(await one.machines.mintSnapshotDeployment(lease, "deployment-three")).toBe(
					minted[0],
				);
				// The ID is lost, as after a partial restore, while a document's key is kept.
				await one.machines.addSnapshotKey(lease, {
					document: channelId,
					purpose: "disk",
					version: 1,
					wrapperId: "local:aaaaaaaaaaaaaaaa",
					wrapped: new Uint8Array([1]),
				});
				let admin = new SQL(own);
				await admin`DELETE FROM snapshot_deployment`;
				await admin.close();
				expect(await one.machines.snapshotDeployment()).toEqual({ keys: true });
				expect(await one.machines.mintSnapshotDeployment(lease, "deployment-four")).toBeUndefined();
				expect(await one.machines.snapshotDeployment()).toEqual({ keys: true });
			} finally {
				await Promise.all([one.close(), two.close()]);
			}
		});
	},
);
