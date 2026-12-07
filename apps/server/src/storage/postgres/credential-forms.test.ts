import { SQL } from "bun";
import { afterAll, describe, expect, test } from "bun:test";

import { contractId as id } from "../contract-support";
import { credentialFormContract } from "../credential-form-contract";
import { fenceTagged, PostgresStorage } from "./adapter";

import type { CustodyRecord, StorageAdapter } from "../port";

let url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-01-03T03:00:00.000Z");

/**
 * A database of this file's own: a retirement is the whole database's, and refuses an earlier
 * release's claims, so none is ever made in the database other tests share.
 */
let own: Promise<string> | undefined;
function database(): Promise<string> {
	own ??= (async () => {
		let admin = new SQL(url!);
		let name = `forms_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
		await admin.unsafe(`CREATE DATABASE ${name}`);
		await admin.close();
		let address = new URL(url!);
		address.pathname = `/${name}`;
		return address.toString();
	})();
	return own;
}

afterAll(async () => {
	if (!own) return;
	let name = new URL(await own).pathname.slice(1);
	let admin = new SQL(url!);
	await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
	await admin.close();
});

function underVault(keyId: string): Uint8Array {
	let name = new TextEncoder().encode(keyId);
	let value = new Uint8Array(3 + name.length + 64);
	value[0] = 2;
	value[1] = name.length >> 8;
	value[2] = name.length & 0xff;
	value.set(name, 3);
	return value;
}

function local(): Uint8Array {
	let value = crypto.getRandomValues(new Uint8Array(64));
	value[0] = 1;
	return value;
}

function version(): string {
	return `kv:https://chopin-test.vault.azure.net/keys/credentials/${
		crypto.randomUUID().replaceAll("-", "")
	}`;
}

async function login(storage: StorageAdapter, ciphertext = local()): Promise<string> {
	let userId = id("user");
	await storage.users.put({ id: userId, login: userId, avatarUrl: "", now: NOW });
	let sessionId = id("session");
	await storage.sessions.create({
		id: sessionId,
		userId,
		createdAt: NOW,
		expiresAt: new Date(NOW.getTime() + 24 * 60 * 60_000),
		credentials: { secretHash: new Uint8Array(32).fill(1), ciphertext, revision: 1 },
	});
	return sessionId;
}

/** Waits until a session of this database waits for a lock another holds. */
async function waiting(sql: SQL): Promise<void> {
	let deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		let [row] = await sql<{ count: number }[]>`
			SELECT count(*)::int AS count FROM pg_stat_activity
			WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0
		`;
		if (row!.count > 0) return;
		await Bun.sleep(10);
	}
	throw new Error("nothing waited for a lock");
}

function within<T>(promise: Promise<T>, ms: number): Promise<T | "still waiting"> {
	return Promise.race([promise, Bun.sleep(ms).then(() => "still waiting" as const)]);
}

/** The code PostgreSQL refused `write` with. */
async function code(write: Promise<unknown>): Promise<string | undefined> {
	try {
		await write;
	} catch (err) {
		return (err as { errno?: string }).errno;
	}
	return undefined;
}

if (url) {
	credentialFormContract("postgres", async () => new PostgresStorage(await database()));

	describe("postgres credential forms, against every release that shares the database", () => {
		test("a sealed write under way when its form is fenced holds the fence until it commits, and the census counts it", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			let writer = new SQL(address, { max: 1, connection: fenceTagged() });
			let watcher = new SQL(address, { max: 1, connection: fenceTagged() });
			let form = version();
			try {
				let sessionId = await login(storage);
				await storage.credentialForms.retire(form);
				let wrote = Promise.withResolvers<void>();
				let commit = Promise.withResolvers<void>();
				let write = writer.begin(async transaction => {
					await transaction`
						UPDATE web_sessions SET credential_ciphertext = ${underVault(form.slice(3))},
							credential_revision = 2
						WHERE id = ${sessionId}
					`;
					wrote.resolve();
					await commit.promise;
				});
				await wrote.promise;
				let fence = storage.credentialForms.fence(form);
				await waiting(watcher);
				expect(await within(fence, 100)).toBe("still waiting");
				commit.resolve();
				await write;
				let fenced = await fence;
				expect("fencedAt" in fenced).toBe(true);
				let census = await storage.credentialForms.census(form);
				expect(census.sealed).toEqual([
					{ column: "web_sessions.credential_ciphertext", count: 1, rows: [sessionId] },
				]);
				// One that reaches the lock after the fence is refused.
				expect(
					await code(
						writer`UPDATE web_sessions SET credential_ciphertext = ${underVault(form.slice(3))}
						WHERE id = ${await login(storage)}`,
					),
				).toBe("CF001");
			} finally {
				await storage.credentialForms.unretire(form);
				await writer.close();
				await watcher.close();
				await storage.close();
			}
		});

		test("an AI credential's values written by any release take a new lineage, a move keeps it, and no write sets one of its own", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			let sql = new SQL(address, { max: 1, connection: fenceTagged() });
			try {
				let userId = id("user");
				await storage.users.put({ id: userId, login: userId, avatarUrl: "", now: NOW });
				let lineage = async () =>
					Number(
						(await sql<{ lineage: string }[]>`
							SELECT lineage FROM ai_credentials WHERE user_id = ${userId} AND provider = 'claude'
						`)[0]!.lineage,
					);
				// As an earlier release writes it: none of the new columns.
				await sql`
					INSERT INTO ai_credentials (user_id, provider, kind, ciphertext, updated_at)
					VALUES (${userId}, 'claude', 'subscription', ${local()}, ${NOW})
				`;
				let first = await lineage();
				await sql`UPDATE ai_credentials SET tokens = ${local()} WHERE user_id = ${userId}`;
				let renewed = await lineage();
				expect(renewed).toBeGreaterThan(first);
				// Its use, or a lineage of the writer's own, leaves it as it is.
				await sql`UPDATE ai_credentials SET last_used_at = ${NOW}, lineage = 1 WHERE user_id = ${userId}`;
				expect(await lineage()).toBe(renewed);
				// A move keeps it, and is refused where it would change it.
				await sql.begin(async transaction => {
					await transaction`SELECT set_config('chopin.move', 'on', true)`;
					await transaction`UPDATE ai_credentials SET ciphertext = ${local()}, tokens = ${local()} WHERE user_id = ${userId}`;
				});
				expect(await lineage()).toBe(renewed);
				expect(
					await code(
						sql.begin(async transaction => {
							await transaction`SELECT set_config('chopin.move', 'on', true)`;
							await transaction`UPDATE ai_credentials SET lineage = lineage + 1 WHERE user_id = ${userId}`;
						}),
					),
				).toBe("CF004");
				// Outside a move, the same write of its values takes a new one.
				await sql`UPDATE ai_credentials SET ciphertext = ${local()} WHERE user_id = ${userId}`;
				expect(await lineage()).toBeGreaterThan(renewed);
			} finally {
				await sql.close();
				await storage.close();
			}
		});

		test("a sealed value is written only at READ COMMITTED, whose statements see a fence committed meanwhile", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			let sql = new SQL(address, { max: 1, connection: fenceTagged() });
			try {
				let sessionId = await login(storage);
				expect(
					await code(
						sql.begin(
							"isolation level repeatable read",
							transaction =>
								transaction`UPDATE web_sessions SET credential_ciphertext = ${local()} WHERE id = ${sessionId}`,
						),
					),
				).toBe("CF003");
			} finally {
				await sql.close();
				await storage.close();
			}
		});

		test("an earlier release's claim is kept as it commits, through a takeover and a sign-out, until that very claim is cleared", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			// An earlier release's connection: not tagged.
			let earlier = new SQL(address, { max: 1 });
			let lease = await storage.leases.acquire(id("writer"), id("instance"), 60_000);
			try {
				let claim = (fill: number) => new Uint8Array(40).fill(fill);
				let claimed = async (sessionId: string, value: Uint8Array) =>
					(await storage.credentialForms.census("local")).legacyClaims.some(legacy =>
						legacy.sessionId === sessionId && Buffer.from(legacy.claim).equals(value)
					);
				// Taken over and signed out of: still open.
				let ended = await login(storage);
				await earlier`
					UPDATE web_sessions SET presented = ${claim(1)}, presented_at = clock_timestamp()
					WHERE id = ${ended} AND presented IS NULL
				`;
				expect(await claimed(ended, claim(1))).toBe(true);
				expect(await storage.sessions.delete(ended)).toBe(true);
				expect(await storage.revocationsOwed.reclaim(ended, 1, claim(1), claim(2), 0, lease!, NOW))
					.toBe(true);
				expect(await claimed(ended, claim(1))).toBe(true);
				// Rewritten by a rotate that clears the claim (a restore rewrite, a reservation): still open.
				let rewritten = await login(storage);
				await earlier`
					UPDATE web_sessions SET presented = ${claim(3)}, presented_at = clock_timestamp()
					WHERE id = ${rewritten} AND presented IS NULL
				`;
				await earlier`
					UPDATE web_sessions SET credential_ciphertext = ${local()}, credential_revision = 2,
						presented = NULL, presented_at = NULL
					WHERE id = ${rewritten} AND credential_revision = 1
				`;
				expect(await claimed(rewritten, claim(3))).toBe(true);
				// Its own attempt's unpresent, on the login or on what its sign-out owes: resolved.
				let unclaimed = await login(storage);
				await earlier`
					UPDATE web_sessions SET presented = ${claim(4)}, presented_at = clock_timestamp()
					WHERE id = ${unclaimed} AND presented IS NULL
				`;
				await earlier`
					UPDATE web_sessions SET presented = NULL, presented_at = NULL
					WHERE id = ${unclaimed} AND presented = ${claim(4)}
				`;
				expect(await claimed(unclaimed, claim(4))).toBe(false);
				let restaged = await login(storage);
				await earlier`
					UPDATE web_sessions SET presented = ${claim(5)}, presented_at = clock_timestamp()
					WHERE id = ${restaged} AND presented IS NULL
				`;
				expect(await storage.sessions.delete(restaged)).toBe(true);
				await earlier`
					UPDATE revocations_owed SET ciphertext = ${local()}, revision = 2, presented = NULL,
						presented_at = NULL
					WHERE session_id = ${restaged} AND presented = ${claim(5)}
				`;
				expect(await claimed(restaged, claim(5))).toBe(false);

				// A retirement waits for them: the fence fences nothing while any is open.
				let form = version();
				await storage.credentialForms.retire(form);
				let blocked = await storage.credentialForms.fence(form);
				expect("legacyClaims" in blocked && blocked.legacyClaims.map(legacy => legacy.sessionId))
					.toEqual([ended, rewritten]);
				// During it, an earlier release claims nothing; this release still does.
				let during = await login(storage);
				expect(
					await code(earlier`
						UPDATE web_sessions SET presented = ${claim(6)}, presented_at = clock_timestamp()
						WHERE id = ${during}
					`),
				).toBe("CF002");
				expect(await storage.sessions.present(during, 1, claim(7), undefined, NOW)).toBe(true);
				// Resolved by an operator: one by its login, the rest once no earlier release is connected.
				expect(await storage.credentialForms.acknowledgeLegacy(ended)).toBe(1);
				let quiet = await storage.credentialForms.quiesced();
				expect((quiet as { untagged?: unknown[] }).untagged?.length).toBe(1);
				await earlier.close();
				expect(await storage.credentialForms.quiesced()).toEqual({ resolved: 1 });
				expect("fencedAt" in await storage.credentialForms.fence(form)).toBe(true);
				await storage.credentialForms.unretire(form);
			} finally {
				await earlier.close();
				await storage.close();
			}
		});

		test("an earlier release's claim refuses a re-seal, which leaves that claim and its record as they were", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			// An earlier release's connection: not tagged.
			let earlier = new SQL(address, { max: 1 });
			try {
				let sessionId = await login(storage);
				let claim = new Uint8Array(40).fill(8);
				await earlier`
					UPDATE web_sessions SET presented = ${claim}, presented_at = clock_timestamp()
					WHERE id = ${sessionId} AND presented IS NULL
				`;
				let record = async () =>
					(await storage.credentialForms.census("local")).legacyClaims.filter(legacy =>
						legacy.sessionId === sessionId
					);
				let before = await record();
				expect(before.map(legacy => Buffer.from(legacy.claim).equals(claim))).toEqual([true]);
				expect(
					await storage.sessions.reseal(sessionId, 1, {
						secretHash: new Uint8Array(32).fill(1),
						ciphertext: local(),
						revision: 2,
					}),
				).toBe("claimed");
				let kept = await storage.sessions.get(sessionId, NOW);
				expect(kept?.credentials?.revision).toBe(1);
				expect(kept?.presented).toEqual(claim);
				expect(await record()).toEqual(before);
			} finally {
				await earlier.close();
				await storage.close();
			}
		});

		test("the retirement's first step waits for an earlier release's claim under way, and the fence then sees it", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			let earlier = new SQL(address, { max: 1 });
			let watcher = new SQL(address, { max: 1, connection: fenceTagged() });
			let form = version();
			try {
				let sessionId = await login(storage);
				let claimed = Promise.withResolvers<void>();
				let commit = Promise.withResolvers<void>();
				let claim = earlier.begin(async transaction => {
					await transaction`
						UPDATE web_sessions SET presented = ${new Uint8Array(40).fill(9)},
							presented_at = clock_timestamp()
						WHERE id = ${sessionId}
					`;
					claimed.resolve();
					await commit.promise;
				});
				await claimed.promise;
				let retire = storage.credentialForms.retire(form);
				await waiting(watcher);
				expect(await within(retire, 100)).toBe("still waiting");
				commit.resolve();
				await claim;
				await retire;
				let fence = await storage.credentialForms.fence(form);
				expect("legacyClaims" in fence && fence.legacyClaims.map(legacy => legacy.sessionId))
					.toContain(sessionId);
			} finally {
				await storage.credentialForms.acknowledgeLegacy(
					(await storage.credentialForms.census(form)).legacyClaims[0]?.sessionId ?? "",
				);
				await storage.credentialForms.unretire(form);
				await earlier.close();
				await watcher.close();
				await storage.close();
			}
		});

		test("a custody record is acknowledged only once its process is gone or its outcome is unknown", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			// Another process of this release, as its connections name it.
			let other = new SQL(address, {
				max: 1,
				connection: fenceTagged("chopin fence-v1 4242.0badcafe"),
			});
			try {
				let attempt = crypto.randomUUID();
				await other`
					INSERT INTO credential_custody (attempt, kind, target_table, target_row, form)
					VALUES (${attempt}::uuid, 'login-renewal', 'web_sessions', ${id("session")}, 'local')
				`;
				let [record] = (await storage.credentialForms.custody()).filter(found =>
					found.attempt === attempt
				);
				expect([record?.process, record?.running]).toEqual(["chopin fence-v1 4242.0badcafe", true]);
				expect(await storage.credentialForms.acknowledge(attempt)).toBe("running");
				// Its pool's connections closed as they idled, but it still renews its writer lease on a
				// connection of its own: still running.
				await other.close();
				let lease = new SQL(address, {
					max: 1,
					connection: fenceTagged("chopin fence-v1 4242.0badcafe lease 1234abcd"),
				});
				await lease`SELECT 1`;
				expect(await storage.credentialForms.acknowledge(attempt)).toBe("running");
				await lease.close();
				// Its last connection closed: once the database has let that session go, it no longer runs.
				let gone: CustodyRecord | undefined;
				for (let tries = 0; tries < 100; tries++) {
					[gone] = (await storage.credentialForms.custody()).filter(found =>
						found.attempt === attempt
					);
					if (!gone?.running) break;
					await Bun.sleep(20);
				}
				expect(gone?.running).toBe(false);
				// Not connected doesn't show it stopped: only an operator who confirms it can say so.
				expect(await storage.credentialForms.acknowledge(attempt)).toBe("unconfirmed");
				expect(await storage.credentialForms.acknowledge(attempt, true)).toBe("acknowledged");
				expect(await storage.credentialForms.acknowledge(attempt, true)).toBe("none");
			} finally {
				await other.close();
				await storage.close();
			}
		});

		test("a custody record whose process holds its writer lease still runs, though none of its connections is open", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			let other = new SQL(address, {
				max: 1,
				connection: fenceTagged("chopin fence-v1 4343.0badf00d"),
			});
			try {
				let lease = (await storage.leases.acquire(id("writer"), "other", 60_000))!;
				let attempt = crypto.randomUUID();
				await other`
					INSERT INTO credential_custody (
						attempt, kind, target_table, target_row, form, lease_name, lease_fencing
					)
					VALUES (
						${attempt}::uuid, 'login-renewal', 'web_sessions', ${id("session")}, 'local',
						${lease.name}, ${lease.fencing}
					)
				`;
				// Its connection dropped for a while; its lease hasn't run out.
				await other.close();
				expect(await storage.credentialForms.acknowledge(attempt, true)).toBe("running");
				// Its lease ended: it no longer acts, and its process exits.
				await storage.leases.release(lease);
				expect(await storage.credentialForms.acknowledge(attempt, true)).toBe("acknowledged");
			} finally {
				await other.close();
				await storage.close();
			}
		});

		test("a login deleted in a REPEATABLE READ transaction still owes its revocation: a copy is written at any level", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			let sql = new SQL(address, { max: 1, connection: fenceTagged() });
			try {
				let sessionId = await login(storage);
				// As a rollback's maintenance step deletes claimed logins in one snapshot.
				await sql.begin(
					"isolation level repeatable read",
					transaction => transaction`DELETE FROM web_sessions WHERE id = ${sessionId}`,
				);
				let [owed] = await sql<{ count: number }[]>`
					SELECT count(*)::int AS count FROM revocations_owed WHERE session_id = ${sessionId}
				`;
				expect(owed!.count).toBe(1);
			} finally {
				await sql.close();
				await storage.close();
			}
		});

		test("a claim is made only at READ COMMITTED, whose statements see a retirement begun meanwhile", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			let sql = new SQL(address, { max: 1, connection: fenceTagged() });
			try {
				let sessionId = await login(storage);
				expect(
					await code(
						sql.begin("isolation level repeatable read", transaction =>
							transaction`
								UPDATE web_sessions SET presented = ${new Uint8Array(40).fill(1)}
								WHERE id = ${sessionId}
							`),
					),
				).toBe("CF003");
			} finally {
				await sql.close();
				await storage.close();
			}
		});

		test("giving a retirement up waits for a step under way, so a fence never lands without its retirement", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			let stepping = new SQL(address, { max: 1, connection: fenceTagged() });
			let watcher = new SQL(address, { max: 1, connection: fenceTagged() });
			let form = version();
			try {
				await storage.credentialForms.retire(form);
				// A step under way (a fence, here as its lock alone) holds the operator's steps.
				let release = Promise.withResolvers<void>();
				let locked = Promise.withResolvers<void>();
				let step = stepping.begin(async transaction => {
					await transaction`SELECT pg_advisory_xact_lock(2043237442, 0)`;
					locked.resolve();
					await release.promise;
				});
				await locked.promise;
				let giving = storage.credentialForms.unretire(form);
				await waiting(watcher);
				expect(await within(giving, 100)).toBe("still waiting");
				release.resolve();
				await step;
				await giving;
				expect((await storage.credentialForms.census(form)).retiringSince).toBeUndefined();
			} finally {
				await stepping.close();
				await watcher.close();
				await storage.close();
			}
		});

		test("marking a renewal's record unknown waits for its store still committing, and answers that the record is gone once it commits", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			let watcher = new SQL(address, { max: 1, connection: fenceTagged() });
			let writer = new SQL(address, { max: 1, connection: fenceTagged() });
			let form = version();
			try {
				let sessionId = await login(storage);
				let attempt = crypto.randomUUID();
				let claim = new Uint8Array(40).fill(9);
				expect(
					await storage.sessions.present(sessionId, 1, claim, undefined, NOW, {
						attempt,
						kind: "login-renewal",
						table: "web_sessions",
						row: sessionId,
						form,
					}),
				).toBe(true);
				// The renewal's store, whose answer its process lost, still commits.
				let stored = Promise.withResolvers<void>();
				let commit = Promise.withResolvers<void>();
				let store = writer.begin(async transaction => {
					await transaction`
						UPDATE web_sessions SET credential_ciphertext = ${local()}, credential_revision = 2,
							presented = NULL, presented_at = NULL
						WHERE id = ${sessionId}
					`;
					await transaction`DELETE FROM credential_custody WHERE attempt = ${attempt}::uuid`;
					stored.resolve();
					await commit.promise;
				});
				await stored.promise;
				let marking = storage.credentialForms.unknown(attempt);
				await waiting(watcher);
				expect(await within(marking, 100)).toBe("still waiting");
				commit.resolve();
				await store;
				expect(await marking).toBe(false);
				expect((await storage.sessions.get(sessionId, NOW))?.credentials?.revision).toBe(2);
			} finally {
				await watcher.close();
				await writer.close();
				await storage.close();
			}
		});

		test("a pool whose DATABASE_URL names its connections keeps that name after this release's, so the census never lists them", async () => {
			let address = new URL(await database());
			address.searchParams.set("application_name", "chopin-eu-west");
			let storage = new PostgresStorage(address.toString());
			await storage.migrate();
			let watcher = new SQL(await database(), { max: 1, connection: fenceTagged() });
			try {
				let [own] = await watcher<{ name: string }[]>`
					SELECT application_name AS name FROM pg_stat_activity
					WHERE datname = current_database() AND application_name LIKE '% chopin-eu-west'
				`;
				expect(own?.name).toMatch(/^chopin fence-v1 \S+ chopin-eu-west$/);
				let census = await storage.credentialForms.census("local");
				expect(census.untagged.map(connection => connection.applicationName)).not.toContain(
					own!.name,
				);
			} finally {
				await watcher.close();
				await storage.close();
			}
		});

		test("the census names the connections that aren't this release's, and values that name no form", async () => {
			let address = await database();
			let storage = new PostgresStorage(address);
			await storage.migrate();
			let earlier = new SQL(address, { max: 1, connection: { application_name: "chopin before" } });
			try {
				await earlier`SELECT 1`;
				let odd = new Uint8Array(64).fill(7);
				let sessionId = await login(storage, odd);
				let census = await storage.credentialForms.census("local");
				expect(census.untagged.map(connection => connection.applicationName)).toContain(
					"chopin before",
				);
				let unknown = census.unknown.find(count =>
					count.column === "web_sessions.credential_ciphertext"
				);
				expect(unknown?.rows).toContain(sessionId);
				expect(census.inUse.find(use => use.form === "unknown")?.count).toBeGreaterThan(0);
			} finally {
				await earlier.close();
				await storage.close();
			}
		});
	});
} else {
	describe("postgres credential forms", () => {
		test.skip("needs TEST_DATABASE_URL", () => {});
	});
}
