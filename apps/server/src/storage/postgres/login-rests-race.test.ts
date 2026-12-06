import { expect, it } from "bun:test";

import { SQL } from "bun";

import { contractId } from "../contract-support";
import { PostgresStorage } from "./adapter";

import type { RestTurn } from "../model";

let url = process.env.TEST_DATABASE_URL;

const NOW = new Date("2026-01-03T03:00:00.000Z");

/** Retries `check` until it holds, for at most `ms`. */
async function until(check: () => Promise<boolean>, ms = 10_000) {
	for (let deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(10)) {
		if (await check()) return;
	}
	throw new Error("the condition did not hold in time");
}

if (url) {
	// With a writer lease, fenced writes already run one at a time (`#assertLease`); without one, as
	// `SessionStore.rest` allows, only its lock on the agent session keeps two rests from both
	// missing the other's.
	it("leaves only the later of two turns of one agent session resting, though the earlier write, made without a writer lease, was paused before it committed", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		let control = await sql.reserve();
		let suffix = crypto.randomUUID().replaceAll("-", "");
		let pause = `test_pause_rest_${suffix}`;
		// The advisory lock the paused write waits on, held by this test: [classid, objid].
		let key = [2_043_237_999, Math.floor(Math.random() * 1_000_000_000)] as const;
		try {
			let userId = contractId("user");
			await storage.users.put({ id: userId, login: userId, avatarUrl: "", now: NOW });
			let logins: string[] = [];
			for (let label of ["first", "second"]) {
				let sessionId = contractId(label);
				await storage.sessions.create({
					id: sessionId,
					userId,
					createdAt: NOW,
					expiresAt: new Date(NOW.getTime() + 24 * 60 * 60_000),
					credentials: {
						secretHash: new Uint8Array(32).fill(1),
						ciphertext: new Uint8Array(64).fill(2),
						revision: 1,
					},
				});
				logins.push(sessionId);
			}
			let [first, second] = logins as [string, string];
			let session = contractId("agent");
			let work = contractId("planner");
			let earlier: RestTurn = { session, turn: contractId("turn") };
			let later: RestTurn = { session, turn: contractId("turn") };

			// The earlier turn's write stops after its row is written, before it commits, until the
			// test lets it go.
			await sql.unsafe(`
				CREATE FUNCTION ${pause}() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN
					IF NEW.turn = '${earlier.turn}' THEN
						PERFORM pg_advisory_xact_lock_shared(${key[0]}, ${key[1]});
					END IF;
					RETURN NEW;
				END $$;
				CREATE TRIGGER ${pause} AFTER INSERT ON login_rests
					FOR EACH ROW EXECUTE FUNCTION ${pause}();
			`);
			await control`SELECT pg_advisory_lock(${key[0]}, ${key[1]})`;
			/** The backend of the write held at the test's lock, once it waits there. */
			let held = async () =>
				(await sql<{ pid: number }[]>`
					SELECT pid FROM pg_locks
					WHERE locktype = 'advisory' AND NOT granted
						AND classid = ${key[0]} AND objid = ${key[1]} AND objsubid = 2
				`)[0]?.pid;
			/** Whether some backend waits for `pid`'s transaction. */
			let blockedBy = async (pid: number) =>
				(await sql<{ blocked: boolean }[]>`
					SELECT EXISTS (
						SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))
					) AS blocked
				`)[0]!.blocked;

			let resting = storage.sessions.rest(first, work, earlier, NOW);
			let paused: number | undefined;
			await until(async () => (paused = await held()) !== undefined);
			let restingLater = storage.sessions.rest(second, work, later, NOW);
			// The later write either finishes, or waits for the held one to commit.
			let done = false;
			void restingLater.then(() => (done = true), () => (done = true));
			await until(async () => done || await blockedBy(paused!));
			await control`SELECT pg_advisory_unlock(${key[0]}, ${key[1]})`;

			await Promise.all([resting, restingLater]);

			let rests = [
				...(await storage.sessions.get(first, NOW))?.rests ?? [],
				...(await storage.sessions.get(second, NOW))?.rests ?? [],
			].filter(rest => rest.turn.session === session);
			expect(rests.map(rest => rest.turn.turn)).toEqual([later.turn]);
		} finally {
			await control`SELECT pg_advisory_unlock_all()`.catch(() => {});
			control.release();
			await sql.unsafe(`
				DROP TRIGGER IF EXISTS ${pause} ON login_rests;
				DROP FUNCTION IF EXISTS ${pause}();
			`);
			await sql.close();
			await storage.close();
		}
	});
} else {
	it.skip("needs TEST_DATABASE_URL", () => {});
}
