import { SQL } from "bun";
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomInt } from "node:crypto";
import { signer } from "../../experiments/pool-signed";
import { runnerKey } from "../../experiments/runner-key";
import { prepareSnapshotWake } from "../../experiments/snapshot-generations";
import { userAndChannel } from "../contract-support";
import { machine } from "../machine-contract";
import { MemoryStorage } from "../memory/adapter";
import { PostgresStorage } from "./adapter";

import type { StorageAdapter } from "../port";

let url = process.env.TEST_DATABASE_URL;

const adapters: Array<[string, () => Promise<StorageAdapter> | undefined]> = [
	["memory", async () => new MemoryStorage()],
	["postgres", () => {
		if (!url) return undefined;
		let storage = new PostgresStorage(url);
		return storage.migrate().then(() => storage);
	}],
];

for (let [name, open] of adapters) {
	test.skipIf(name === "postgres" && !url)(
		`${name}: a snapshot edit made with a withdrawn Planner credential changes nothing`,
		async () => {
			let storage = (await open())!;
			let runnerId: string | undefined;
			try {
				let { channelId, repositoryId, userId, lease } = await userAndChannel(storage);
				let helper = signer(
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
				await storage.machines.create(runner);
				runnerId = runner.id;
				let challenge = {
					nonce: String(randomInt(5_000_000_000, 10_000_000_000)),
					purpose: "register-key" as const,
					machineId: runner.id,
					payload: "test",
					issuedAt: now,
					expiresAt: new Date(+now + 60_000),
				};
				expect(await storage.machines.reservePoolImageChallenge(challenge, now)).toBe("reserved");
				expect(
					await storage.machines.bindPoolImageKey(runner, runner.vmId!, helper.publicKey, {
						...challenge,
						documentExpiresAt: challenge.expiresAt,
					}, now),
				).toBe(true);
				expect(
					await storage.machines.lease(lease, runner.id, {
						key: runnerKey(channelId, userId),
						document: channelId,
						userId,
					}, now),
				).toBe(true);
				let credential = {
					digest: crypto.getRandomValues(new Uint8Array(32)),
					machineId: runner.id,
					channelId,
					expiresAt: new Date(+now + 3_600_000),
					requester: userId,
					machineTokenHash: runner.tokenHash,
				};
				expect(await storage.plannerCredentials.put(credential)).toBe(true);
				let base = {
					id: "test-base",
					repositoryId,
					digest: "b".repeat(64),
					machineId: runner.id,
					contentId: "base-" + "a".repeat(32),
					rawSha256: "1".repeat(64),
					compactSha256: "2".repeat(64),
				};
				let wake = (asked: string[]) =>
					storage.machines.editSnapshots(
						lease,
						channelId,
						runner.id,
						view => {
							asked.push("changed");
							return prepareSnapshotWake(view, channelId, base);
						},
						{ baseSignerId: base.machineId, credential },
					);

				let live: string[] = [];
				expect((await wake(live))?.kind).toBe("ready");
				expect(live).toEqual(["changed"]);

				expect(await storage.plannerCredentials.delete(credential.digest)).toBe(true);
				let withdrawn: string[] = [];
				expect(await wake(withdrawn)).toBeUndefined();
				expect(withdrawn).toEqual([]);
			} finally {
				// A consumed key reservation counts toward the shared cap until it expires.
				if (name === "postgres" && runnerId) {
					let sql = new SQL(url!);
					await sql`DELETE FROM pool_image_challenges WHERE machine_id = ${runnerId}`;
					await sql.close();
				}
				await storage.close();
			}
		},
		15_000,
	);
}

test.skipIf(!url)(
	"postgres: a credential that runs out while the edit waits for the base signer's row changes nothing",
	async () => {
		let storage = new PostgresStorage(url!);
		let sql = new SQL(url!);
		let release = Promise.withResolvers<void>();
		let hold: Promise<void> | undefined;
		let runnerId: string | undefined;
		try {
			await storage.migrate();
			let { channelId, repositoryId, userId, lease } = await userAndChannel(storage);
			let helper = signer(
				generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" })
					.toString(),
			);
			let now = new Date();
			let pool = { owner: { kind: "pool" as const }, repositories: [], autoRun: false };
			let runner = machine(userId, { ...pool, vmId: crypto.randomUUID() });
			let builder = machine(userId, { ...pool, vmId: crypto.randomUUID() });
			delete runner.credentials;
			delete builder.credentials;
			await storage.machines.create(runner);
			await storage.machines.create(builder);
			runnerId = runner.id;
			let challenge = {
				nonce: String(randomInt(5_000_000_000, 10_000_000_000)),
				purpose: "register-key" as const,
				machineId: runner.id,
				payload: "test",
				issuedAt: now,
				expiresAt: new Date(+now + 60_000),
			};
			expect(await storage.machines.reservePoolImageChallenge(challenge, now)).toBe("reserved");
			expect(
				await storage.machines.bindPoolImageKey(runner, runner.vmId!, helper.publicKey, {
					...challenge,
					documentExpiresAt: challenge.expiresAt,
				}, now),
			).toBe(true);
			expect(
				await storage.machines.lease(lease, runner.id, {
					key: runnerKey(channelId, userId),
					document: channelId,
					userId,
				}, now),
			).toBe(true);
			let credential = {
				digest: crypto.getRandomValues(new Uint8Array(32)),
				machineId: runner.id,
				channelId,
				expiresAt: new Date(Date.now() + 1_500),
				requester: userId,
				machineTokenHash: runner.tokenHash,
			};
			expect(await storage.plannerCredentials.put(credential)).toBe(true);
			let base = {
				id: "test-base",
				repositoryId,
				digest: "b".repeat(64),
				machineId: builder.id,
				contentId: "base-" + "a".repeat(32),
				rawSha256: "1".repeat(64),
				compactSha256: "2".repeat(64),
			};
			// Another transaction holds the base signer's row while the edit runs.
			let locked = Promise.withResolvers<void>();
			hold = sql.begin(async transaction => {
				await transaction`SELECT 1 FROM machines WHERE id = ${builder.id} FOR UPDATE`;
				locked.resolve();
				await release.promise;
			});
			await locked.promise;
			let asked: string[] = [];
			let wake = storage.machines.editSnapshots(
				lease,
				channelId,
				runner.id,
				view => {
					asked.push("changed");
					return prepareSnapshotWake(view, channelId, base);
				},
				{ baseSignerId: base.machineId, credential },
			);
			let waiting = async () => {
				let [row] = await sql<{ waiting: number }[]>`
					SELECT count(*)::int AS waiting FROM pg_stat_activity
					WHERE wait_event_type = 'Lock' AND query LIKE '%snapshot_signer_revoked_at%FOR SHARE%'
				`;
				return row!.waiting;
			};
			for (let tries = 0; await waiting() === 0; tries++) {
				expect(tries).toBeLessThan(500);
				await Bun.sleep(10);
			}
			while (Date.now() <= credential.expiresAt.getTime() + 200) await Bun.sleep(50);
			release.resolve();
			expect(await wake).toBeUndefined();
			expect(asked).toEqual([]);
		} finally {
			release.resolve();
			await hold;
			if (runnerId) await sql`DELETE FROM pool_image_challenges WHERE machine_id = ${runnerId}`;
			await Promise.all([storage.close(), sql.close()]);
		}
	},
	15_000,
);
