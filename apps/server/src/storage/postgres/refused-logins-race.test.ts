import { expect, it } from "bun:test";

import { SQL } from "bun";

import { Sessions } from "../../auth/session";
import { contractId } from "../contract-support";
import { PostgresStorage } from "./adapter";

let url = process.env.TEST_DATABASE_URL;

const NOW = new Date("2026-01-03T03:00:00.000Z");

/** Retries `check` until it holds, for at most `ms`. */
async function until(check: () => Promise<boolean>, ms = 10_000) {
	for (let deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(10)) {
		if (await check()) return;
	}
	throw new Error("the condition did not hold in time");
}

/** Whether some backend of `sql`'s database waits for backend `pid`'s transaction. */
async function blockedBy(sql: SQL, pid: number): Promise<boolean> {
	return (await sql<{ blocked: boolean }[]>`
		SELECT EXISTS (
			SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))
		) AS blocked
	`)[0]!.blocked;
}

if (url) {
	it("says whether it keeps a login it was asked about only once a delete of that login under way has finished", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		let control = await sql.reserve();
		try {
			let userId = contractId("user");
			await storage.users.put({ id: userId, login: userId, avatarUrl: "", now: NOW });
			let id = contractId("login");
			await storage.sessions.create({
				id,
				userId,
				createdAt: NOW,
				expiresAt: new Date(NOW.getTime() + 24 * 60 * 60_000),
				credentials: {
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				},
			});
			// An earlier delete of it, whose answer was lost, hasn't committed yet.
			await control`BEGIN`;
			await control`DELETE FROM web_sessions WHERE id = ${id}`;
			let [{ pid }] = await control<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
			let answering = storage.sessions.deleteRefusedOf(userId, [id]);
			let done = false;
			void answering.then(() => (done = true), () => (done = true));
			await until(async () => done || await blockedBy(sql, pid));
			await control`COMMIT`;
			expect(await answering).toEqual({ deleted: [], absent: [id] });
		} finally {
			await control`ROLLBACK`.catch(() => {});
			control.release();
			await sql.close();
			await storage.close();
		}
	});

	it("serves nothing of a sign-in whose refusal's delete lost its answer while that delete still commits, and ends it once it has", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		let control = await sql.reserve();
		try {
			let userId = contractId("user");
			await storage.users.put({ id: userId, login: userId, avatarUrl: "", now: new Date() });
			let sessions = new Sessions(storage, true, undefined, {
				persistence: {
					key: new Uint8Array(32).fill(7),
					origin: "https://chopin.test",
					clientId: "test-app",
				},
			});
			let issued = await sessions.issue(userId, {
				accessToken: "ghu_refused",
				accessExpiresIn: 28_800,
				refreshToken: "ghr_refused",
				refreshExpiresIn: 15_897_600,
			});
			let at = await sessions.stamp();
			expect(await storage.githubRefusals.refuse(userId, at, at)).toBe(true);
			// Its delete runs, and its answer is lost before it commits.
			await control`BEGIN`;
			let [{ pid }] = await control<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
			let remove = storage.sessions.deleteRefusedOf;
			storage.sessions.deleteRefusedOf = async () => {
				storage.sessions.deleteRefusedOf = remove;
				await control`DELETE FROM web_sessions WHERE id = ${issued.id}`;
				throw new Error("the connection ended");
			};
			await expect(sessions.revokedAtGitHub(userId, at, at)).rejects.toThrow();
			expect(sessions.isLive(issued.id)).toBe(false);
			// The recheck reads which people GitHub refused, and its end of them then waits for that delete:
			// though the row is still there to read, nothing is served meanwhile.
			let refusedAmong = storage.githubRefusals.refusedAmong.bind(storage.githubRefusals);
			let reading = Promise.withResolvers<void>();
			let read = Promise.withResolvers<void>();
			storage.githubRefusals.refusedAmong = async people => {
				reading.resolve();
				await read.promise;
				return refusedAmong(people);
			};
			let rechecking = sessions.recheckRefusals();
			await reading.promise;
			expect(sessions.isLive(issued.id)).toBe(false);
			expect(await sessions.inspect(issued.id)).toBeUndefined();
			read.resolve();
			await rechecking;
			await until(() => blockedBy(sql, pid));
			expect(sessions.isLive(issued.id)).toBe(false);
			expect(await sessions.inspect(issued.id)).toBeUndefined();
			await control`COMMIT`;
			await sessions.refusalEnds();
			expect(await storage.sessions.get(issued.id, new Date())).toBeUndefined();
			expect(sessions.isLive(issued.id)).toBe(false);
			expect(await sessions.inspect(issued.id)).toBeUndefined();
		} finally {
			await control`ROLLBACK`.catch(() => {});
			control.release();
			await sql.close();
			await storage.close();
		}
	});
} else {
	it.skip("needs TEST_DATABASE_URL", () => {});
}
