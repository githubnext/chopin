import { SQL } from "bun";
import { describe, expect, it } from "bun:test";

import { Machines } from "../../auth/machines";
import { runnerKey } from "../../experiments/runner-key";
import { userAndChannel } from "../contract-support";
import { WriteGivenUp } from "../errors";
import type { Lease } from "../model";
import { PostgresStorage } from "./adapter";
import { PostgresMachineStore } from "./machines";

let url = process.env.TEST_DATABASE_URL;

/**
 * The bound of a lease that should be written: one nothing holds up writes long before it, however busy the runner,
 * which can stall a short transaction past the tight bounds that the given-up leases below are tested at.
 */
const UNHELD_WITHIN = 2_000;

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

/** What a call threw, and how long it took to answer, in milliseconds. */
async function timed(call: () => Promise<unknown>) {
	let started = performance.now();
	let error = await call().then(() => undefined, (value: unknown) => value);
	return { error, waited: performance.now() - started };
}

describe("Pool lease within a bound", () => {
	it("writes nothing when its transaction starts after the bound, before the bound's timer has run", async () => {
		let statements: string[] = [];
		let transaction = (strings: TemplateStringsArray) => {
			statements.push(strings.join("?").trim());
			return Promise.resolve([{ id: "machine" }]);
		};
		// A connection that comes only once the bound has passed, while the event loop is busy, so the
		// transaction starts before the bound's timer can run.
		let sql = {
			begin: (run: (transaction: unknown) => Promise<unknown>) => {
				let until = performance.now() + 150;
				while (performance.now() < until) {
					// Busy, as a loaded process would be.
				}
				return run(transaction);
			},
		} as unknown as SQL;
		let store = new PostgresMachineStore(sql, (_action, execute) => execute(), async () => {
			statements.push("fence");
		}, () => {});
		let runner = { key: "key", document: "document", userId: "user" };
		let { error } = await timed(() =>
			store.lease({ name: "writer" } as Lease, "machine", runner, new Date(), 100)
		);
		expect(error).toBeInstanceOf(WriteGivenUp);
		expect((error as WriteGivenUp).ended).toBeUndefined();
		expect(statements).toEqual([]);
	});
});

if (url) {
	describe("PostgreSQL pool lease within a bound", () => {
		it("answers at the bound while another transaction holds the machine, and leaves it unleased", async () => {
			let { storage, lease, id, runner } = await poolMachine();
			let other = new SQL(url, { max: 1 });
			try {
				let release = await holding(
					other,
					transaction => transaction`SELECT id FROM machines WHERE id = ${id} FOR UPDATE`,
				);
				let { error, waited } = await timed(() =>
					storage.machines.lease(lease, id, runner, new Date(), 300)
				);
				expect(error).toMatchObject({ failure: "unavailable" });
				expect(waited).toBeGreaterThanOrEqual(250);
				expect(waited).toBeLessThan(1_000);
				// Its lock wait ends by the bound too, so it ends without writing while the row is held.
				await (error as WriteGivenUp).ended;
				await release();
				expect((await storage.machines.get(id))?.lease).toBeUndefined();
				// Nothing else kept it from being leased.
				expect(await storage.machines.lease(lease, id, runner, new Date(), UNHELD_WITHIN)).toBe(
					true,
				);
			} finally {
				await other.close();
				await storage.close();
			}
		});

		it("answers at the bound while its own statement runs long, and that statement writes nothing", async () => {
			let { storage, lease, id, runner } = await poolMachine();
			let admin = new SQL(url, { max: 1 });
			let trigger = `slow_lease_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
			try {
				await admin.unsafe(`
					CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN PERFORM pg_sleep(0.45); RETURN NEW; END $$;
					CREATE TRIGGER ${trigger} BEFORE UPDATE ON machines FOR EACH ROW
					WHEN (NEW.id = '${id}') EXECUTE FUNCTION ${trigger}();
				`);
				let { error, waited } = await timed(() =>
					storage.machines.lease(lease, id, runner, new Date(), 200)
				);
				expect(error).toBeInstanceOf(WriteGivenUp);
				expect(waited).toBeLessThan(400);
				// It had begun, so it may land until it ends; its statement timeout ends it first.
				expect((error as WriteGivenUp).ended).toBeDefined();
				await (error as WriteGivenUp).ended;
				expect((await storage.machines.get(id))?.lease).toBeUndefined();
			} finally {
				await admin.unsafe(`DROP TRIGGER IF EXISTS ${trigger} ON machines`);
				await admin.unsafe(`DROP FUNCTION IF EXISTS ${trigger}()`);
				await admin.close();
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
				let { error, waited } = await timed(() => store.lease(lease, id, runner, new Date(), 200));
				expect(error).toBeInstanceOf(WriteGivenUp);
				expect((error as WriteGivenUp).ended).toBeUndefined();
				expect(waited).toBeLessThan(1_000);
				// The connection frees, and the given-up lease's transaction runs before this query.
				await release();
				await sql`SELECT 1`;
				expect((await storage.machines.get(id))?.lease).toBeUndefined();
				expect(await store.lease(lease, id, runner, new Date(), UNHELD_WITHIN)).toBe(true);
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
