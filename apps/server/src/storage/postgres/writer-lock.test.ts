import { SQL } from "bun";
import { describe, expect, it } from "bun:test";

import { Machines } from "../../auth/machines";
import { runnerKey } from "../../experiments/runner-key";
import { contractId, userAndChannel } from "../contract-support";
import { machine } from "../machine-contract";
import { PostgresStorage } from "./adapter";

import type { PlannerLinkHold } from "../model";

let url = process.env.TEST_DATABASE_URL;

/** Resolves `promise`'s value, or "still waiting" once `ms` pass first. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | "still waiting"> {
	return Promise.race([promise, Bun.sleep(ms).then(() => "still waiting" as const)]);
}

/** Holds a channel's row in another session until the returned release is called. */
async function holdChannel(sql: SQL, channelId: string) {
	let release = Promise.withResolvers<void>();
	let locked = Promise.withResolvers<void>();
	let held = sql.begin(async transaction => {
		await transaction`SELECT id FROM channels WHERE id = ${channelId} FOR UPDATE`;
		locked.resolve();
		await release.promise;
	});
	await locked.promise;
	return async () => {
		release.resolve();
		await held;
	};
}

/** Holds a row of `table` FOR UPDATE in another session until the returned release is called. */
async function holdRow(sql: SQL, table: "machines" | "agent_state", column: string, value: string) {
	let release = Promise.withResolvers<void>();
	let locked = Promise.withResolvers<void>();
	let held = sql.begin(async transaction => {
		await transaction`SELECT 1 FROM ${sql(table)} WHERE ${sql(column)} = ${value} FOR UPDATE`;
		locked.resolve();
		await release.promise;
	});
	await locked.promise;
	return async () => {
		release.resolve();
		await held;
	};
}

/** A browser login of `userId`'s, kept with its credentials. */
async function login(storage: PostgresStorage, userId: string): Promise<string> {
	let id = contractId("login");
	let now = new Date();
	await storage.sessions.create({
		id,
		userId,
		createdAt: now,
		expiresAt: new Date(now.getTime() + 3_600_000),
		credentials: {
			secretHash: new Uint8Array(32).fill(1),
			ciphertext: new Uint8Array(64).fill(2),
			revision: 1,
		},
	});
	return id;
}

/** Waits until `expected` sessions in the test database are waiting for a lock. */
async function lockWaiters(sql: SQL, expected: number): Promise<void> {
	let deadline = Date.now() + 3_000;
	while (Date.now() < deadline) {
		let [row] = await sql<{ count: number }[]>`
			SELECT count(*)::int AS count
			FROM pg_stat_activity
			WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0
		`;
		if (row!.count >= expected) return;
		await Bun.sleep(10);
	}
	throw new Error(`expected ${expected} sessions waiting for a lock`);
}

/** Two documents of one repository and the writer lease, in a fresh migrated database. */
async function twoDocuments() {
	let storage = new PostgresStorage(url!);
	await storage.migrate();
	let { userId, channelId, repositoryId, lease } = await userAndChannel(storage);
	let other = contractId("channel");
	await storage.channels.create({
		id: other,
		repositoryId,
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: "Another plan",
		createdBy: userId,
		now: new Date(),
	});
	let commit = (channel: string, title?: string) =>
		storage.collaboration.commit({
			channelId: channel,
			lease,
			expectedRevision: 0,
			operationId: contractId("commit"),
			epoch: "epoch-1",
			update: new Uint8Array([1]),
			events: [],
			now: new Date(),
			...title === undefined ? {} : { title },
		});
	return { storage, lease, userId, first: channelId, second: other, commit };
}

if (url) {
	describe("PostgreSQL fenced writes of the writer lease", () => {
		it("commits another document while one document's commit waits for its channel", async () => {
			let { storage, first, second, commit } = await twoDocuments();
			let sql = new SQL(url);
			let release: (() => Promise<void>) | undefined;
			try {
				release = await holdChannel(sql, first);
				let waiting = commit(first);
				await lockWaiters(sql, 1);
				expect(await within(commit(second), 2_000)).toMatchObject({ revision: 1, repeated: false });
				await release();
				release = undefined;
				expect(await waiting).toMatchObject({ revision: 1, repeated: false });
			} finally {
				await release?.();
				await storage.close();
				await sql.close();
			}
		});

		it("commits another document that carries its unchanged title while one document's commit waits", async () => {
			let { storage, first, second, commit } = await twoDocuments();
			let sql = new SQL(url);
			let release: (() => Promise<void>) | undefined;
			try {
				release = await holdChannel(sql, first);
				let waiting = commit(first);
				await lockWaiters(sql, 1);
				// A document's commit carries its title on every change; one that doesn't change it runs
				// beside the others.
				expect(await within(commit(second, "Another plan"), 2_000)).toMatchObject({
					revision: 1,
					repeated: false,
				});
				await release();
				release = undefined;
				await waiting;
			} finally {
				await release?.();
				await storage.close();
				await sql.close();
			}
		});

		it("leases a pool machine while a document's commit waits for its channel", async () => {
			let { storage, lease, userId, first, commit } = await twoDocuments();
			let sql = new SQL(url);
			let release: (() => Promise<void>) | undefined;
			try {
				let machines = new Machines(storage, () => new Date(), { key: new Uint8Array(32).fill(9) });
				let { machine } = await machines.pairPool(`pool-linux-${crypto.randomUUID().slice(0, 8)}`);
				release = await holdChannel(sql, first);
				let waiting = commit(first);
				await lockWaiters(sql, 1);
				let runner = { key: runnerKey(first, userId), document: first, userId };
				expect(await within(storage.machines.lease(lease, machine.id, runner, new Date()), 2_000))
					.toBe(true);
				await release();
				release = undefined;
				await waiting;
			} finally {
				await release?.();
				await storage.close();
				await sql.close();
			}
		});

		it("runs a write that relies on the writer's order alone after a commit in flight", async () => {
			let { storage, first, second, commit } = await twoDocuments();
			let sql = new SQL(url);
			let release: (() => Promise<void>) | undefined;
			try {
				release = await holdChannel(sql, first);
				let inFlight = commit(first);
				await lockWaiters(sql, 1);
				// A new title reserves a slug in the repository, so its commit runs alone: it waits for
				// the commit in flight.
				let alone = commit(second, "A new title");
				await lockWaiters(sql, 2);
				expect(await within(alone, 500)).toBe("still waiting");
				await release();
				release = undefined;
				expect(await inFlight).toMatchObject({ revision: 1, repeated: false });
				expect(await alone).toMatchObject({ revision: 1, repeated: false });
				expect((await storage.channels.get(second))?.title).toBe("A new title");
			} finally {
				await release?.();
				await storage.close();
				await sql.close();
			}
		});

		it("writes and removes one document's Planner hold while another document's hold waits for its machine", async () => {
			let { storage, lease, userId, first, second } = await twoDocuments();
			let sql = new SQL(url);
			let release: (() => Promise<void>) | undefined;
			try {
				let paired = machine(userId, { label: "laptop" });
				await storage.machines.create(paired);
				let sessionId = await login(storage, userId);
				let base = {
					userId,
					login: "octocat",
					generation: 1,
					sessions: [],
					suspendedAt: new Date(),
				};
				let byMachine: PlannerLinkHold = {
					...base,
					channelId: first,
					machineId: paired.id,
					machine: "laptop",
				};
				let byLogin: PlannerLinkHold = { ...base, channelId: second, ownerSessionId: sessionId };
				// A machine's hold waits for its machine's row, as it does for a revocation in flight.
				release = await holdRow(sql, "machines", "id", paired.id);
				let waiting = storage.plannerHolds.put(lease, byMachine);
				await lockWaiters(sql, 1);
				expect(await within(storage.plannerHolds.put(lease, byLogin), 2_000)).toBeUndefined();
				expect(await within(storage.plannerHolds.delete(lease, second), 2_000)).toBe(true);
				await release();
				release = undefined;
				await waiting;
				expect(await storage.plannerHolds.get(first)).toMatchObject({ machineId: paired.id });
				expect(await storage.plannerHolds.get(second)).toBeUndefined();
			} finally {
				await release?.();
				await storage.close();
				await sql.close();
			}
		});

		it("writes a Planner hold only after a startup reset in flight, which keeps owners by the holds", async () => {
			let { storage, lease, userId, first, second } = await twoDocuments();
			let sql = new SQL(url);
			let release: (() => Promise<void>) | undefined;
			try {
				let sessionId = await login(storage, userId);
				let claimed = await storage.channels.claimAgentOwner(first, sessionId, new Date());
				release = await holdRow(sql, "agent_state", "channel_id", first);
				let reset = storage.sessions.reset(new Date(), lease, 60_000);
				await lockWaiters(sql, 1);
				let held = storage.plannerHolds.put(lease, {
					channelId: second,
					userId,
					login: "octocat",
					ownerSessionId: sessionId,
					generation: claimed.generation,
					sessions: [],
					suspendedAt: new Date(),
				});
				await lockWaiters(sql, 2);
				expect(await within(held, 500)).toBe("still waiting");
				await release();
				release = undefined;
				await reset;
				await held;
				expect(await storage.plannerHolds.get(second)).toMatchObject({ ownerSessionId: sessionId });
			} finally {
				await release?.();
				await storage.close();
				await sql.close();
			}
		});

		it("takes the lease over only once a shared write in flight has committed, which a write after it can't", async () => {
			let { storage, lease, first, second, commit } = await twoDocuments();
			let sql = new SQL(url);
			let release: (() => Promise<void>) | undefined;
			try {
				release = await holdChannel(sql, first);
				let inFlight = commit(first);
				await lockWaiters(sql, 1);
				// The lease runs out, and another process takes it over: its FOR UPDATE waits for the
				// commit in flight, which holds the lease row FOR KEY SHARE.
				await sql`UPDATE storage_leases SET expires_at = clock_timestamp() WHERE name = ${lease.name}`;
				let takeover = storage.leases.acquire(lease.name, contractId("other-instance"), 60_000);
				await lockWaiters(sql, 2);
				expect(await within(takeover, 500)).toBe("still waiting");
				await release();
				release = undefined;
				expect(await inFlight).toMatchObject({ revision: 1, repeated: false });
				let taken = await takeover;
				expect(taken?.fencing).toBe(lease.fencing + 1);
				// Under the old lease, nothing more is written.
				await expect(commit(second)).rejects.toThrow();
			} finally {
				await release?.();
				await storage.close();
				await sql.close();
			}
		});
	});
} else {
	describe("PostgreSQL fenced writes of the writer lease", () => {
		it.skip("needs TEST_DATABASE_URL", () => {});
	});
}
