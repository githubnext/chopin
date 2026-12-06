import { SQL } from "bun";
import { describe, expect, it } from "bun:test";

import { Machines } from "../../auth/machines";
import { runnerKey } from "../../experiments/runner-key";
import { userAndChannel } from "../contract-support";
import { PostgresStorage } from "./adapter";
import { PostgresMachineStore } from "./machines";

let url = process.env.TEST_DATABASE_URL;

/** A paired pool machine and a runner to lease it to, in a fresh migrated database. */
async function poolMachine() {
	let storage = new PostgresStorage(url!);
	await storage.migrate();
	let { userId, channelId, lease } = await userAndChannel(storage);
	let machines = new Machines(storage, () => new Date(), { key: new Uint8Array(32).fill(9) });
	let { machine } = await machines.pairPool(`pool-linux-${crypto.randomUUID().slice(0, 8)}`);
	let runner = { key: runnerKey(channelId, userId), document: channelId, userId };
	return { storage, lease, id: machine.id, runner };
}

/** Starts a transaction on `sql` that holds what `hold` takes until the returned release is called. */
async function holding(sql: SQL, hold: (transaction: SQL) => Promise<unknown>) {
	let release!: () => void;
	let released = new Promise<void>(resolve => release = resolve);
	let held!: () => void;
	let taken = new Promise<void>(resolve => held = resolve);
	let done = sql.begin(async transaction => {
		await hold(transaction);
		held();
		await released;
	});
	await taken;
	return async () => {
		release();
		await done;
	};
}

if (url) {
	describe("PostgreSQL pool lease within a bound", () => {
		it("fails at the bound while another transaction holds the machine, and leaves it unleased", async () => {
			let { storage, lease, id, runner } = await poolMachine();
			let other = new SQL(url, { max: 1 });
			try {
				let release = await holding(
					other,
					transaction => transaction`SELECT id FROM machines WHERE id = ${id} FOR UPDATE`,
				);
				let started = performance.now();
				let error = await storage.machines.lease(lease, id, runner, new Date(), 300).catch(
					(value: unknown) => value,
				);
				let waited = performance.now() - started;
				await release();
				expect(error).toMatchObject({ failure: "unavailable" });
				expect(waited).toBeGreaterThanOrEqual(250);
				expect(waited).toBeLessThan(2_000);
				expect((await storage.machines.get(id))?.lease).toBeUndefined();
				// Nothing else kept it from being leased.
				expect(await storage.machines.lease(lease, id, runner, new Date(), 300)).toBe(true);
			} finally {
				await other.close();
				await storage.close();
			}
		});

		it("never writes a lease given up while it waited for a connection, even once it gets one", async () => {
			let { storage, lease, id, runner } = await poolMachine();
			// One connection, which another transaction holds: the lease waits for it.
			let sql = new SQL(url, { max: 1 });
			let store = new PostgresMachineStore(
				sql,
				(_action, execute) => execute(),
				async () => {},
				() => {},
			);
			try {
				let release = await holding(sql, transaction => transaction`SELECT 1`);
				let started = performance.now();
				let error = await store.lease(lease, id, runner, new Date(), 200).catch(
					(value: unknown) => value,
				);
				let waited = performance.now() - started;
				expect(error).toMatchObject({ failure: "unavailable" });
				expect(waited).toBeLessThan(1_500);
				// The connection frees, and the given-up lease's transaction runs before this query.
				await release();
				await sql`SELECT 1`;
				expect((await storage.machines.get(id))?.lease).toBeUndefined();
				expect(await store.lease(lease, id, runner, new Date(), 200)).toBe(true);
				expect((await storage.machines.get(id))?.lease).toMatchObject({ key: runner.key });
			} finally {
				await sql.close();
				await storage.close();
			}
		});
	});
} else {
	describe("PostgreSQL pool lease within a bound", () => {
		it.skip("needs TEST_DATABASE_URL", () => {});
	});
}
