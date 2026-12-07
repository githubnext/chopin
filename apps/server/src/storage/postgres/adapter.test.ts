import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";

import { documentSlug } from "../../channels/slug";
import { storageContract } from "../contract";
import { ResearchProjectionConflict, StandingEnded } from "../model";
import type { AiPlaceholder, CommitChannel, JsonValue } from "../model";
import { contractId, testLease, userAndChannel } from "../contract-support";
import { signedOutSince } from "../../auth/session";
import type { Investigation } from "@chopin/experiment/records";
import { machine } from "../machine-contract";
import { PostgresStorage } from "./adapter";
import { PostgresPlannerModelChoiceStore } from "./planner-model-choices";
import { turnModel } from "../../chat/model-choice";
import { migrate, verifyMigrations } from "./migrations";
import { backfillDocumentSlugs } from "./migrations/002_document_slugs";
import { backfillUnansweredDecisions } from "./migrations/017_unanswered_decisions";
import { sidecarOpenCards } from "../../questions/open-cards";
import { sidecarUnansweredDecisions } from "../../questions/unanswered";
import { UNANSWERED_SIDECARS } from "../../questions/unanswered.test-fixtures";

const shared = process.env.TEST_DATABASE_URL;
/** The database the tests use: once they start, one of this run's own on TEST_DATABASE_URL's server. */
let url = shared ?? "";

/**
 * A database runs share keeps what earlier runs and other files left in it, such as a pool size an operator set or a
 * machine's token, and these tests read the database as a fresh one, as CI gives them. So once any of them is to run,
 * the file creates a database of its own, and drops it once they're done. A run that selects none of them touches
 * PostgreSQL not at all.
 */
if (shared) {
	let created: string | undefined;
	beforeAll(async () => {
		let name = `adapter_run_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
		let admin = new SQL(shared);
		try {
			await admin.unsafe(`CREATE DATABASE ${name}`);
		} finally {
			await admin.close();
		}
		created = name;
		let own = new URL(shared);
		own.pathname = `/${name}`;
		url = own.toString();
	});
	afterAll(async () => {
		if (!created) return;
		let admin = new SQL(shared);
		try {
			await admin.unsafe(`DROP DATABASE IF EXISTS ${created} WITH (FORCE)`);
		} finally {
			await admin.close();
		}
	});
}

function digest(source: string): string {
	return new Bun.CryptoHasher("sha256").update(source).digest("hex");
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

/** The SQL `docs/storage.md` gives for rolling a database back past migration `number`, in order. */
async function rollbackPast(number: string): Promise<string[]> {
	let docs = await Bun.file(join(import.meta.dir, "../../../../../docs/storage.md")).text();
	let start = docs.indexOf(`## Rolling back past migration ${number}`);
	let section = docs.slice(start, docs.indexOf("\n## ", start + 1));
	let blocks = [...section.matchAll(/```sql\n([\s\S]*?)```/g)].map(block => block[1]!);
	if (!blocks.length) {
		throw new Error(`docs/storage.md gives no SQL to roll back past migration ${number}`);
	}
	return blocks;
}

const rollbackPast062 = async () => (await rollbackPast("062"))[0]!;

/** A Chat message of mona's, as a transcript keeps it. */
function said(id: string, text = id) {
	return { id, author: { kind: "member", handle: "mona" }, text, ts: 1 };
}

/** A database of its own, for a test that changes its schema, dropped after `run`. */
async function ownDatabase(run: (url: string) => Promise<void>): Promise<void> {
	let admin = new SQL(url!);
	let name = `rollback_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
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

function within<T>(promise: Promise<T>, ms: number): Promise<T | "still waiting"> {
	return Promise.race([promise, Bun.sleep(ms).then(() => "still waiting" as const)]);
}

/**
 * A TCP proxy to PostgreSQL that can partition one connection the moment the server
 * replies with `tag`: from then on nothing crosses in either direction, not even a close.
 */
async function partitionProxy(target: string) {
	let destination = new URL(target);
	let armed: string | undefined;
	let partitioned = Promise.withResolvers<void>();
	let sockets = new Set<Socket>();
	let server = createServer(client => {
		let upstream = connect(Number(destination.port || 5432), destination.hostname);
		let cut = false;
		sockets.add(client).add(upstream);
		client.on("error", () => {});
		upstream.on("error", () => {});
		client.on("data", chunk => {
			if (!cut) upstream.write(chunk);
		});
		upstream.on("data", chunk => {
			if (!cut && armed !== undefined && chunk.includes(armed)) {
				cut = true;
				armed = undefined;
				partitioned.resolve();
			}
			if (!cut) client.write(chunk);
		});
		client.on("close", () => {
			if (!cut) upstream.destroy();
		});
		upstream.on("close", () => {
			if (!cut) client.destroy();
		});
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	let proxied = new URL(target);
	proxied.hostname = "127.0.0.1";
	proxied.port = String((server.address() as AddressInfo).port);
	return {
		url: proxied.toString(),
		cutAfter(tag: string): Promise<void> {
			armed = tag;
			return partitioned.promise;
		},
		close(): void {
			for (let socket of sockets) socket.destroy();
			server.close();
		},
	};
}

/** A one-question decision record, open or answered. */
function card(id: string, status: string) {
	return {
		id,
		status,
		origin: "planner",
		history: [],
		...(status === "answered" ? { answers: { [`${id}-q`]: "Yes" } } : {}),
		definition: {
			questions: [{
				id: `${id}-q`,
				header: id,
				question: `What about ${id}?`,
				multiple: false,
				options: [],
			}],
		},
	};
}

if (shared) {
	storageContract("postgres", () => new PostgresStorage(url));
	it("writes no Chat row for a commit that keeps the Chat storage holds, and keeps the rows true", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let { channelId, lease } = await userAndChannel(storage);
			let entry = (id: string) => ({
				id,
				author: { kind: "member", handle: "mona" },
				text: id,
				ts: 1,
			});
			let commit = (expectedRevision: number, sidecar: JsonValue, transcriptKept?: true) =>
				storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision,
					operationId: crypto.randomUUID(),
					epoch: "epoch",
					update: new Uint8Array([expectedRevision + 1]),
					sidecar,
					...(transcriptKept ? { transcriptKept } : {}),
					events: [],
					now: new Date(),
				});
			await commit(0, { version: 1, revision: 1, transcript: [entry("a"), entry("b")] });
			// Each row's version: an update of a row, even to the same values, gives it a new one.
			let versions = () =>
				sql<{ id: string; xmin: string }[]>`
					SELECT id, xmin::text AS xmin FROM chat_entries WHERE channel_id = ${channelId} ORDER BY id
				`;
			let before = await versions();
			// Whatever the sidecar given carries: storage's own rows are the Chat.
			await commit(1, { version: 1, revision: 2, transcript: [entry("x")] }, true);
			expect(await versions()).toEqual(before);
			let [state] = await sql<{ revision: number }[]>`
				SELECT transcript_revision AS revision FROM channel_state WHERE channel_id = ${channelId}
			`;
			expect(Number(state?.revision)).toBe(2);
		} finally {
			await sql.close();
			await storage.close();
		}
	});
	it("fails a checkpoint or replacement whose sidecar can't be written with the mapped storage error", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		try {
			let { channelId, lease } = await userAndChannel(storage);
			// A value JSON can't write: the sidecar's rows are worked out before the transaction.
			let sidecar = { transcript: [], count: 1n } as unknown as JsonValue;
			let checkpoint = storage.collaboration.checkpoint({
				channelId,
				lease,
				expectedRevision: 0,
				generation: crypto.randomUUID(),
				revision: 0,
				throughSequence: 0,
				epoch: "epoch",
				source: "# Plan\n",
				sourceHash: "sha256:plan",
				document: new Uint8Array([1]),
				sidecar,
				createdAt: new Date(),
			});
			// Mapped as every storage failure is: unavailable, saying what it could not do.
			await expect(checkpoint).rejects.toMatchObject({
				failure: "unavailable",
				message: "cannot checkpoint channel",
			});
			let replace = storage.collaboration.replace({
				channelId,
				lease,
				expectedRevision: 0,
				operationId: crypto.randomUUID(),
				generation: crypto.randomUUID(),
				epoch: "epoch",
				source: "# Plan\n",
				sourceHash: "sha256:plan",
				document: new Uint8Array([1]),
				sidecar,
				now: new Date(),
			});
			await expect(replace).rejects.toMatchObject({
				failure: "unavailable",
				message: "cannot replace channel",
			});
		} finally {
			await storage.close();
		}
	});
	it("reads a version an earlier release wrote as its one author's, and adds whoever extends it", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let { userId, channelId } = await userAndChannel(storage);
			let other = `U_${crypto.randomUUID()}`;
			let at = new Date("2026-01-02T03:04:05.000Z");
			await storage.users.put({ id: other, login: "hubot", avatarUrl: "", now: at });
			// As a release before author_ids wrote it.
			await sql`
				INSERT INTO document_versions (
					id, channel_id, author_id, revision, source, source_hash, started_at, updated_at
				) VALUES (
					${"earlier-session"}, ${channelId}, ${userId}, 1, '# Plan\n', 'hash-1', ${at}, ${at}
				)
			`;
			let [listed] = await storage.versions.list(channelId, 10);
			expect(listed?.authors.map(author => author.login)).toEqual(["octocat"]);
			let extended = await storage.versions.record({
				channelId,
				authorIds: [other, userId],
				revision: 2,
				source: "# Plan 2\n",
				sourceHash: "hash-2",
				now: new Date(at.getTime() + 60_000),
				idleMs: 600_000,
			});
			expect(extended?.id).toBe("earlier-session");
			expect(extended?.authors.map(author => author.login)).toEqual(["octocat", "hubot"]);
			expect(extended).toMatchObject({ authorId: userId, authorLogin: "octocat" });
		} finally {
			await sql.close();
			await storage.close();
		}
	});
	it("counts a refusal recorded before GitHub's last refusal was kept, also once a sign-in lifts it", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let id = `U_${crypto.randomUUID()}`;
			let refused = new Date("2026-01-03T03:04:05.000Z");
			await storage.users.put({ id, login: id, avatarUrl: "", now: refused });
			// As a release before last_refused_at left it.
			await sql`INSERT INTO github_refusals (user_id, refused_at) VALUES (${id}, ${refused})`;
			expect(await storage.githubRefusals.refusal(id)).toEqual({
				refusedAt: refused,
				lastRefusedAt: refused,
			});
			// A login on an authorization given by then is never made.
			expect(
				await storage.sessions.createAuthorized({
					id: crypto.randomUUID(),
					userId: id,
					createdAt: new Date(refused.getTime() + 1_000),
					expiresAt: new Date(refused.getTime() + 3_600_000),
				}, refused),
			).toBe(false);
			await storage.githubRefusals.signedIn(id, new Date(refused.getTime() + 60_000));
			expect(await storage.githubRefusals.refusal(id)).toEqual({ lastRefusedAt: refused });
			// An earlier refusal recorded later never moves it back.
			let again = new Date(refused.getTime() - 60_000);
			let other = `U_${crypto.randomUUID()}`;
			await storage.users.put({ id: other, login: other, avatarUrl: "", now: refused });
			await sql`INSERT INTO github_refusals (user_id, refused_at) VALUES (${other}, ${refused})`;
			expect(await storage.githubRefusals.refuse(other, again, again)).toBe(true);
			expect(await storage.githubRefusals.lastRefusedAt(other)).toEqual(refused);
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("stores only a verifier hash and opaque ciphertext for persistent credentials", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		await storage.close();
		let sql = new SQL(url);
		try {
			let columns = await sql<{ name: string }[]>`
				SELECT column_name AS name
				FROM information_schema.columns
				WHERE table_schema = 'public' AND table_name = 'web_sessions'
				ORDER BY column_name
			`;
			expect(columns.map(column => column.name)).toEqual([
				"created_at",
				"credential_ciphertext",
				"credential_revision",
				"expires_at",
				"held_ciphertext",
				"held_revision",
				"held_secret_hash",
				"id",
				"presented",
				"presented_at",
				"secret_hash",
				"signed_out_at",
				"user_id",
			]);
		} finally {
			await sql.close();
		}
	});

	it("keeps a revocation owed whatever an earlier release deletes: the login, and its person", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let now = new Date("2026-01-03T03:00:00.000Z");
			let userId = contractId("user");
			await storage.users.put({ id: userId, login: userId, avatarUrl: "", now });
			let id = contractId("session");
			await storage.sessions.create({
				id,
				userId,
				createdAt: now,
				expiresAt: new Date(now.getTime() + 60 * 60_000),
				credentials: {
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				},
			});
			// As an earlier release deletes them, which never reads the table it is owed in.
			await sql`DELETE FROM web_sessions WHERE id = ${id}`;
			await sql`DELETE FROM users WHERE id = ${userId}`;
			let owed = (await storage.revocationsOwed.due(new Date("2999-01-01T00:00:00.000Z"), 1_000))
				.find(found => found.session.id === id);
			expect(owed?.session.userId).toBe(userId);
			expect(owed?.credentials.ciphertext).toEqual(new Uint8Array(64).fill(2));
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("takes a claim on an owed revocation over only by its age on the database's clock, whatever the caller's clock says", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let now = new Date();
			let userId = contractId("user");
			await storage.users.put({ id: userId, login: userId, avatarUrl: "", now });
			let lease = await testLease(storage);
			let id = contractId("session");
			await storage.sessions.create({
				id,
				userId,
				createdAt: now,
				expiresAt: new Date(now.getTime() + 60 * 60_000),
				credentials: {
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				},
			});
			expect(await storage.sessions.delete(id, lease, now)).toBe(true);
			let first = new Uint8Array(48).fill(3);
			let second = new Uint8Array(48).fill(4);
			expect(await storage.revocationsOwed.present(id, 1, first, lease, now)).toBe(true);
			// Claimed 30 seconds ago by the database's clock: not taken over, though the caller's clock
			// is ten minutes ahead.
			await sql`
				UPDATE revocations_owed SET presented_at = clock_timestamp() - interval '30 seconds'
				WHERE session_id = ${id}
			`;
			let ahead = new Date(Date.now() + 10 * 60_000);
			expect(await storage.revocationsOwed.reclaim(id, 1, first, second, 2 * 60_000, lease, ahead))
				.toBe(false);
			// Three minutes old by that clock: taken over, whatever the caller's clock says.
			await sql`
				UPDATE revocations_owed SET presented_at = clock_timestamp() - interval '3 minutes'
				WHERE session_id = ${id}
			`;
			let behind = new Date(Date.now() - 10 * 60_000);
			expect(await storage.revocationsOwed.reclaim(id, 1, first, second, 2 * 60_000, lease, behind))
				.toBe(true);
			let [row] = await sql<{ fresh: boolean }[]>`
				SELECT presented_at > clock_timestamp() - interval '5 seconds' AS fresh
				FROM revocations_owed WHERE session_id = ${id}
			`;
			expect(row?.fresh).toBe(true);
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("keeps a held login's credentials out of the columns an earlier release reads, so it never restores it", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let { userId } = await userAndChannel(storage);
			let lease = await testLease(storage);
			let id = contractId("held");
			let now = new Date("2026-01-03T03:00:00.000Z");
			await storage.sessions.create({
				id,
				userId,
				createdAt: now,
				expiresAt: new Date(now.getTime() + 60 * 60_000),
				credentials: {
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				},
			});
			await storage.sessions.rest(id, "planner:D", { session: "S", turn: "T" }, now, lease);
			expect((await storage.sessions.signOut(id, now, lease)).outcome).toBe("held");
			let [row] = await sql<Record<string, unknown>[]>`
				SELECT secret_hash, credential_ciphertext, credential_revision, held_revision
				FROM web_sessions WHERE id = ${id}
			`;
			expect(row).toMatchObject({
				secret_hash: null,
				credential_ciphertext: null,
				credential_revision: null,
			});
			expect(Number(row!.held_revision)).toBe(1);
			// What an earlier release's takeover deletes: a login without credentials.
			let [old] = await sql<{ id: string }[]>`
				SELECT id FROM web_sessions WHERE id = ${id} AND credential_ciphertext IS NULL
			`;
			expect(old?.id).toBe(id);
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("stores the domain's unanswered count for every sidecar, including Unicode edge cases", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let { channelId, repositoryId, userId, lease } = await userAndChannel(storage);
			let channels = [channelId];
			for (let index = 1; index < UNANSWERED_SIDECARS.length; index++) {
				let created = await storage.channels.create({
					id: contractId("parity-channel"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: `Parity ${index}`,
					createdBy: userId,
					now: new Date("2026-01-03T03:04:05.000Z"),
				});
				channels.push(created.id);
			}
			let total = 0;
			for (let [index, { name, sidecar, expected }] of UNANSWERED_SIDECARS.entries()) {
				let target = channels[index]!;
				await storage.collaboration.commit({
					channelId: target,
					lease,
					expectedRevision: 0,
					operationId: contractId("parity"),
					epoch: "epoch-parity",
					sidecar,
					events: [],
					now: new Date("2026-01-06T03:04:05.000Z"),
				});
				expect({ name, domain: sidecarUnansweredDecisions(sidecar) }).toEqual({
					name,
					domain: expected,
				});
				expect({ name, stored: (await storage.channels.get(target))?.unansweredDecisions })
					.toEqual({ name, stored: expected });
				expect(await storage.channels.unansweredDecisionCounts(repositoryId, [target])).toEqual([
					{ channelId: target, revision: 1, unansweredDecisions: expected },
				]);
				total += expected;
			}
			expect(await storage.channels.unansweredDecisions(repositoryId)).toBe(total);

			await sql`
				UPDATE channel_state SET unanswered_decisions = 0
				WHERE channel_id IN ${sql(channels)}
			`;
			await sql.begin(transaction => backfillUnansweredDecisions(transaction));
			let backfilled = await sql<{ channelId: string; unanswered: number }[]>`
				SELECT channel_id AS "channelId", unanswered_decisions AS unanswered
				FROM channel_state
				WHERE channel_id IN ${sql(channels)}
			`;
			expect(
				Object.fromEntries(backfilled.map(row => [row.channelId, row.unanswered])),
			).toEqual(
				Object.fromEntries(
					UNANSWERED_SIDECARS.map(({ expected }, index) => [channels[index], expected]),
				),
			);

			let summaries = async () =>
				Object.fromEntries(
					(await sql<{ channelId: string; cards: unknown }[]>`
						SELECT channel_id AS "channelId", open_cards AS cards
						FROM channel_state
						WHERE channel_id IN ${sql(channels)}
					`).map(row => [row.channelId, row.cards]),
				);
			let stored = await summaries();
			expect(stored).toEqual(
				Object.fromEntries(
					UNANSWERED_SIDECARS.map(({ sidecar }, index) => [
						channels[index],
						sidecarOpenCards(sidecar),
					]),
				),
			);
			// As migration 058 leaves every document: no summary, written at no revision.
			await sql`
				UPDATE channel_state SET open_cards = '[]'::jsonb, open_cards_revision = NULL
				WHERE channel_id IN ${sql(channels)}
			`;
			let after: string | undefined;
			do {
				after = (await storage.decisionInbox.backfill(after, 2)).next;
			} while (after);
			expect(await summaries()).toEqual(stored);
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("fills again a summary an earlier release left stale when the inbox reads it", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let { channelId, repositoryId, userId, lease } = await userAndChannel(storage);
			await storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: 0,
				operationId: contractId("inbox"),
				epoch: "epoch-inbox",
				sidecar: { questions: [card("first", "open")] },
				events: [],
				now: new Date("2026-01-06T03:04:05.000Z"),
			});
			let ids = async () =>
				(await storage.decisionInbox.page({ userId, repositoryIds: [repositoryId], limit: 10 }))
					.cards.map(row => row.card.id);
			expect(await ids()).toEqual(["first"]);

			// An earlier release, serving beside this one, answers the first card and opens another in
			// one commit: the unanswered count is as it was, and the summary is not written.
			await sql`
				UPDATE channel_state
				SET sidecar = ${
				JSON.stringify({ questions: [card("first", "answered"), card("second", "open")] })
			}::text::jsonb
				WHERE channel_id = ${channelId}
			`;
			await sql`UPDATE channels SET revision = revision + 1 WHERE id = ${channelId}`;
			expect(await ids()).toEqual(["second"]);
			let [row] = await sql<{ cards: Array<{ id: string }>; revision: string }[]>`
				SELECT open_cards AS cards, open_cards_revision AS revision
				FROM channel_state WHERE channel_id = ${channelId}
			`;
			expect({ cards: row!.cards.map(item => item.id), revision: Number(row!.revision) })
				.toEqual({ cards: ["second"], revision: 2 });

			// One whose unanswered count disagrees with its summary is filled again too, read alone.
			await sql`
				UPDATE channel_state
				SET
					sidecar = ${JSON.stringify({ questions: [card("second", "answered")] })}::text::jsonb,
					unanswered_decisions = 0
				WHERE channel_id = ${channelId}
			`;
			expect(await storage.decisionInbox.document(userId, channelId, [repositoryId])).toEqual({
				revision: 2,
				cards: [],
			});
			expect(await ids()).toEqual([]);
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("reads the sidecar's transcript once a release before 062 has written past the rows, until the next write", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let { channelId, lease } = await userAndChannel(storage);
			let said = (id: string) => ({
				id,
				author: { kind: "member", handle: "mona" },
				text: id,
				ts: 1,
			});
			let sidecar = (...ids: string[]) => ({ version: 1, transcript: ids.map(said) });
			let committed = await storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: 0,
				operationId: contractId("rows"),
				epoch: "epoch-rows",
				sidecar: sidecar("a", "b"),
				events: [],
				now: new Date("2026-01-06T03:04:05.000Z"),
			});
			// The earlier release says more in Chat, writing its sidecar alone.
			await sql`
				UPDATE channel_state SET sidecar = ${JSON.stringify(sidecar("a", "b", "c"))}::text::jsonb
				WHERE channel_id = ${channelId}
			`;
			await sql`UPDATE channels SET revision = revision + 1 WHERE id = ${channelId}`;
			let behind = (await storage.collaboration.load(channelId, new Date(), true))!;
			expect(behind.transcriptRows).toBeUndefined();
			expect(behind.sidecar).toEqual(sidecar("a", "b", "c"));
			expect(await storage.collaboration.transcript(channelId, committed.revision + 1))
				.toBeUndefined();

			// This release's next write brings the rows to its own sidecar's transcript.
			let next = await storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: committed.revision + 1,
				operationId: contractId("rows"),
				epoch: "epoch-rows",
				sidecar: sidecar("a", "b", "c", "d"),
				events: [],
				now: new Date("2026-01-06T03:04:05.000Z"),
			});
			let current = (await storage.collaboration.load(channelId, new Date(), true))!;
			expect(current.transcriptRows).toBe(true);
			expect(await storage.collaboration.transcript(channelId, next.revision))
				.toEqual(sidecar("a", "b", "c", "d").transcript);
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("opens a saved document without reading either copy of its sidecar's transcript", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		let role = `lean_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
		let reader: PostgresStorage | undefined;
		try {
			let { channelId, lease } = await userAndChannel(storage);
			let said = { id: "m1", author: { kind: "member", handle: "mona" }, text: "Hi", ts: 1 };
			await storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: 0,
				operationId: contractId("rows"),
				epoch: "epoch-rows",
				sidecar: { version: 1, transcript: [said] },
				events: [],
				now: new Date("2026-01-06T03:04:05.000Z"),
			});
			await storage.collaboration.checkpoint({
				channelId,
				lease,
				expectedRevision: 1,
				generation: contractId("generation"),
				revision: 1,
				throughSequence: 1,
				epoch: "epoch-rows",
				source: "# Plan\n",
				sourceHash: "hash-1",
				document: new Uint8Array([2]),
				sidecar: { version: 1, transcript: [said] },
				createdAt: new Date("2026-01-06T03:05:05.000Z"),
			});
			// A login that may read every column but the two sidecars a lean load must leave alone.
			await sql.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'lean'`);
			await sql.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
			await sql.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}`);
			for (let table of ["channel_state", "channel_snapshots"]) {
				let columns = (await sql<{ name: string }[]>`
					SELECT column_name AS name FROM information_schema.columns
					WHERE table_schema = 'public' AND table_name = ${table} AND column_name <> 'sidecar'
				`).map(row => row.name);
				await sql.unsafe(`REVOKE SELECT ON ${table} FROM ${role}`);
				await sql.unsafe(`GRANT SELECT (${columns.join(", ")}) ON ${table} TO ${role}`);
			}
			let login = new URL(url);
			login.username = role;
			login.password = "lean";
			reader = new PostgresStorage(login.toString());
			let lean = await reader.collaboration.load(channelId, new Date(), true);
			expect(lean?.transcriptRows).toBe(true);
			expect(await reader.collaboration.transcript(channelId, lean!.channel.revision)).toEqual([
				said,
			]);
			// The login does bite: a whole load reads a sidecar.
			await expect(reader.collaboration.load(channelId, new Date())).rejects.toThrow();
		} finally {
			await reader?.close();
			await sql.unsafe(`DROP OWNED BY ${role}`).catch(() => {});
			await sql.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
			await sql.close();
			await storage.close();
		}
	});

	it("keeps a transcript whose entries share an id in the sidecar alone, with no rows read as current", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		try {
			let { channelId, lease } = await userAndChannel(storage);
			let sidecar = {
				version: 1,
				transcript: ["one", "two"].map(text => ({
					id: "same",
					author: { kind: "member", handle: "mona" },
					text,
					ts: 1,
				})),
			};
			await storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: 0,
				operationId: contractId("shared"),
				epoch: "epoch-shared",
				sidecar,
				events: [],
				now: new Date("2026-01-06T03:04:05.000Z"),
			});
			expect(await storage.collaboration.transcript(channelId, 1)).toBeUndefined();
			let lean = await storage.collaboration.load(channelId, new Date(), true);
			expect(lean?.transcriptRows).toBeUndefined();
			expect(lean?.sidecar).toEqual(sidecar);
		} finally {
			await storage.close();
		}
	});

	it("rolls back past 062 as the docs say, putting back each transcript and replacing nothing newer", async () => {
		await ownDatabase(async own => {
			let storage = new PostgresStorage(own);
			// One connection, as an operator's session is: the SQL runs its own transaction.
			let sql = new SQL({ url: own, max: 1 });
			try {
				await storage.migrate();
				let { userId, repositoryId, channelId, lease } = await userAndChannel(storage);
				let another = async (title: string) =>
					(await storage.channels.create({
						id: crypto.randomUUID(),
						repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						title,
						createdBy: userId,
						now: new Date("2026-01-06T03:04:05.000Z"),
					})).id;
				let save = (id: string, sidecar: JsonValue) =>
					storage.collaboration.commit({
						channelId: id,
						lease,
						expectedRevision: 0,
						operationId: contractId("rollback"),
						epoch: "epoch-rollback",
						sidecar,
						events: [],
						now: new Date("2026-01-06T03:04:05.000Z"),
					});
				let odd = "a\u0000b\uD800c";
				// Saved here, its strings odd; one that is only a Chat; one an earlier release wrote to
				// since, so its rows are behind; and one whose entries share an id.
				let saved = { version: 1, plannerTitle: odd, transcript: [said("m1", odd), said("m2")] };
				let chatOnly = { transcript: [said("c1")] };
				let newer = {
					version: 1,
					transcript: [said("n1"), said("n2", "said under the earlier release")],
				};
				let shared = { version: 1, transcript: [said("same", "one"), said("same", "two")] };
				let ids = {
					saved: channelId,
					chatOnly: await another("Chat only"),
					newer: await another("Newer"),
					shared: await another("Shared ids"),
				};
				await save(ids.saved, saved);
				await save(ids.chatOnly, chatOnly);
				await save(ids.newer, { version: 1, transcript: [said("n1")] });
				await save(ids.shared, shared);
				await sql`
					UPDATE channel_state SET sidecar = ${JSON.stringify(newer)}::jsonb
					WHERE channel_id = ${ids.newer}
				`;
				await sql`UPDATE channels SET revision = revision + 1 WHERE id = ${ids.newer}`;
				await storage.leases.release(lease);
				await storage.close();

				await sql.unsafe(await rollbackPast062());
				// What a release before 062 reads: the sidecar alone, whole.
				let read = async (id: string) => {
					let [row] = await sql<{ sidecar: string }[]>`
						SELECT sidecar #>> '{}' AS sidecar FROM channel_state WHERE channel_id = ${id}
					`;
					return JSON.parse(row!.sidecar) as unknown;
				};
				expect(await read(ids.saved)).toEqual(saved);
				expect(await read(ids.chatOnly)).toEqual(chatOnly);
				expect(await read(ids.newer)).toEqual(newer);
				expect(await read(ids.shared)).toEqual(shared);
				let [left] = await sql<{ count: number }[]>`
					SELECT count(*)::int AS count FROM chopin_migrations WHERE id = '062_chat_entries'
				`;
				expect(left!.count).toBe(0);

				// Forward again: 062 runs again, and each document is read from its sidecar.
				storage = new PostgresStorage(own);
				await storage.migrate();
				let lean = await storage.collaboration.load(ids.saved, new Date(), true);
				expect(lean?.transcriptRows).toBeUndefined();
				expect(lean?.sidecar).toEqual(saved);
			} finally {
				await storage.close();
				await sql.close();
			}
		});
	});

	describe("threads beside the sidecar", () => {
		/** A comment thread as a sidecar keeps it: what typing moves is its passage. */
		let thread = (name: string, offset = 0, note = `About ${name}.`) => ({
			id: name,
			status: "open",
			passage: { quote: name, offset, length: name.length },
			notes: [{ id: `${name}-note`, handle: "mona", text: note, ts: 1 }],
		});
		let sidecar = (revision: number, documentSeq: number, threads: JsonValue[]) => ({
			version: 1,
			revision,
			documentSeq,
			questions: [],
			threads,
		});

		/** A document saved whole, then typed into twice: threads a and b, a moved twice. */
		async function typed(storage: PostgresStorage) {
			let { channelId, lease } = await userAndChannel(storage);
			let commit = (expectedRevision: number, input: { sidecar?: JsonValue; anchors?: never }) =>
				storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision,
					operationId: contractId("operation"),
					epoch: "epoch-threads",
					update: new Uint8Array([expectedRevision + 1]),
					events: [],
					now: new Date("2026-01-06T03:04:05.000Z"),
					...input,
				});
			let anchors = (expectedRevision: number, offset: number) =>
				storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision,
					operationId: contractId("operation"),
					epoch: "epoch-threads",
					update: new Uint8Array([expectedRevision + 1]),
					anchors: { threads: [thread("a", offset)], revision: 2, documentSeq: 4 + offset },
					events: [],
					now: new Date("2026-01-06T03:04:05.000Z"),
				});
			await commit(0, { sidecar: sidecar(1, 1, [thread("a"), thread("b")]) });
			await anchors(1, 3);
			await anchors(2, 5);
			return { channelId, lease, anchors };
		}

		it("stores a finalized title receipt's sidecar with its threads in their rows alone", async () => {
			let storage = new PostgresStorage(url);
			await storage.migrate();
			let sql = new SQL(url);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let given = {
					...sidecar(1, 1, [thread("a"), thread("b")]),
					mcpUpdates: [{ document: { title: "Draft", url: "https://chopin.test/d/draft" } }],
				};
				let result = await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: contractId("operation"),
					epoch: "epoch-threads",
					update: new Uint8Array([1]),
					sidecar: given,
					title: "Shipped plan",
					finalizeTitleReceipt: true,
					events: [],
					now: new Date("2026-01-06T03:04:05.000Z"),
				});
				let finalized = result.sidecar as typeof given;
				expect(finalized.mcpUpdates[0]!.document.title).toBe("Shipped plan");
				expect(finalized.threads).toEqual([thread("a"), thread("b")]);
				let [stored] = await sql<{ text: string }[]>`
					SELECT sidecar #>> '{}' AS text FROM channel_state WHERE channel_id = ${channelId}
				`;
				expect(stored!.text.endsWith(',"threads":[]}')).toBe(true);
				expect((await storage.collaboration.load(channelId, new Date()))!.sidecar).toEqual(
					finalized,
				);
			} finally {
				await storage.close();
				await sql.close();
			}
		});

		it("keeps every thread in a replacement's checkpoint, and none in its stored sidecar", async () => {
			let storage = new PostgresStorage(url);
			await storage.migrate();
			let sql = new SQL(url);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let given = sidecar(1, 1, [thread("a"), thread("b")]);
				await storage.collaboration.replace({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: contractId("replacement"),
					generation: contractId("generation"),
					epoch: "epoch-threads",
					source: "# Plan\n",
					sourceHash: "sha256:plan",
					document: new Uint8Array([1]),
					sidecar: given,
					now: new Date("2026-01-06T03:04:05.000Z"),
				});
				let read = async (table: string) => {
					let [row] = await sql<{ text: string }[]>`
						SELECT sidecar #>> '{}' AS text FROM ${sql(table)} WHERE channel_id = ${channelId}
					`;
					return JSON.parse(row!.text) as unknown;
				};
				expect(await read("channel_snapshots")).toEqual(given);
				expect(await read("channel_state")).toEqual(sidecar(1, 1, []));
				expect((await storage.collaboration.load(channelId, new Date()))!.sidecar).toEqual(given);
			} finally {
				await storage.close();
				await sql.close();
			}
		});

		it("keeps no thread in the sidecar its rows hold, and reads every one from them", async () => {
			let storage = new PostgresStorage(url);
			await storage.migrate();
			let sql = new SQL(url);
			try {
				let { channelId } = await typed(storage);
				expect((await storage.collaboration.load(channelId, new Date()))!.sidecar).toEqual(
					sidecar(2, 9, [thread("a", 5), thread("b")]),
				);
				// The sidecar as last saved whole, its threads an empty list at its end.
				let [stored] = await sql<{ text: string }[]>`
					SELECT sidecar #>> '{}' AS text FROM channel_state WHERE channel_id = ${channelId}
				`;
				expect(JSON.parse(stored!.text)).toEqual(sidecar(1, 1, []));
				expect(stored!.text.endsWith(',"threads":[]}')).toBe(true);
			} finally {
				await storage.close();
				await sql.close();
			}
		});

		it("keeps a sidecar saved at the revision a later checkpoint stores, whole or beside Chat's rows", async () => {
			let storage = new PostgresStorage(url);
			await storage.migrate();
			let sql = new SQL(url);
			try {
				// Kept whole, and kept less its Chat, whose rows hold it.
				for (let transcript of [undefined, []]) {
					let { channelId, lease } = await userAndChannel(storage);
					let saved = {
						...sidecar(1, 1, [thread("a"), thread("b")]),
						transcript,
						execution: { state: "running" },
					};
					let commit = (
						expectedRevision: number,
						input: { sidecar: JsonValue } | {
							anchors: { threads: JsonValue[]; revision: number; documentSeq: number };
						},
					) =>
						storage.collaboration.commit({
							channelId,
							lease,
							expectedRevision,
							operationId: contractId("operation"),
							epoch: "epoch-threads",
							update: new Uint8Array([expectedRevision + 1]),
							events: [],
							now: new Date("2026-01-06T03:04:05.000Z"),
							...input,
						});
					await commit(0, { sidecar: saved as JsonValue });
					await commit(1, { anchors: { threads: [thread("a", 3)], revision: 2, documentSeq: 7 } });
					// The writer's document as committed, which its next checkpoint stores.
					let committed = {
						...saved,
						revision: 2,
						documentSeq: 7,
						threads: [thread("a", 3), thread("b")],
					};
					// Meanwhile, at the same revision and with no room open, a lifecycle release saves the
					// sidecar, and its copy beside Chat's rows, less the execution.
					await sql`
						UPDATE channel_state
						SET
							sidecar = to_jsonb(((sidecar #>> '{}')::jsonb - 'execution')::text),
							sidecar_core = to_jsonb(((sidecar_core #>> '{}')::jsonb - 'execution')::text)
						WHERE channel_id = ${channelId}
					`;
					await storage.collaboration.checkpoint({
						channelId,
						lease,
						expectedRevision: 2,
						generation: contractId("generation"),
						revision: 2,
						throughSequence: 2,
						epoch: "epoch-threads",
						source: "# Plan\n",
						sourceHash: "hash-2",
						document: new Uint8Array([2]),
						sidecar: committed as JsonValue,
						createdAt: new Date("2026-01-06T03:04:06.000Z"),
					});
					let reopened = (await storage.collaboration.load(channelId, new Date()))!;
					expect(reopened.snapshot?.throughSequence).toBe(2);
					expect(reopened.updates).toEqual([]);
					expect(reopened.sidecar).toEqual(
						{ ...sidecar(2, 7, [thread("a", 3), thread("b")]), transcript } as JsonValue,
					);
					// What a release before 117 reads: neither copy has the execution back.
					let [stored] = await sql<{ whole: string; core: string | null }[]>`
						SELECT sidecar #>> '{}' AS whole, sidecar_core #>> '{}' AS core
						FROM channel_state WHERE channel_id = ${channelId}
					`;
					expect(stored!.core === null).toBe(transcript === undefined);
					expect(JSON.parse(stored!.whole)).not.toHaveProperty("execution");
					if (stored!.core !== null) {
						expect(JSON.parse(stored!.core)).not.toHaveProperty("execution");
					}
				}
			} finally {
				await storage.close();
				await sql.close();
			}
		});

		it("rolls back past 117 as the docs say, putting every thread back in the sidecar", async () => {
			await ownDatabase(async own => {
				let storage = new PostgresStorage(own);
				let sql = new SQL({ url: own, max: 1 });
				try {
					await storage.migrate();
					let { channelId, lease } = await typed(storage);
					// Saved whole once more, with a note a jsonb value can't hold, then typed into.
					let odd = thread("b", 0, "A NUL \u0000 and a lone \ud800.");
					let commit = (expectedRevision: number, input: Partial<CommitChannel>) =>
						storage.collaboration.commit({
							channelId,
							lease,
							expectedRevision,
							operationId: contractId("operation"),
							epoch: "epoch-threads",
							update: new Uint8Array([expectedRevision + 1]),
							events: [],
							now: new Date("2026-01-06T03:04:05.000Z"),
							...input,
						});
					await commit(3, { sidecar: sidecar(3, 10, [thread("a", 5), odd]) });
					await commit(4, { anchors: { threads: [thread("a", 7)], revision: 4, documentSeq: 11 } });
					await storage.leases.release(lease);
					await storage.close();

					// As for a document whose Chat is in its rows: the sidecar's core is kept beside it too.
					await sql`UPDATE channel_state SET sidecar_core = sidecar WHERE channel_id = ${channelId}`;
					let [restore, raise, drop] = await rollbackPast("117");
					await sql.unsafe(restore!);
					await sql.unsafe(raise!);
					// What a release before 117 reads: the sidecar with every thread from its row, as written, its
					// revision one past the newest an agent read (4), and the newest sequence.
					let read = async (column: string) => {
						let [row] = await sql<{ text: string }[]>`
							SELECT ${
							sql(column)
						} #>> '{}' AS text FROM channel_state WHERE channel_id = ${channelId}
						`;
						return JSON.parse(row!.text) as unknown;
					};
					let restored = sidecar(5, 11, [thread("a", 7), odd]);
					expect(await read("sidecar")).toEqual(restored);
					expect(await read("sidecar_core")).toEqual(restored);
					// Rolled forward again before any release saved the document: the sidecar, as raised.
					let forward = new PostgresStorage(own);
					try {
						let reopened = (await forward.collaboration.load(channelId, new Date()))!;
						expect(reopened.sidecar).toEqual(restored);
						expect(reopened.threadsCurrent).toBeUndefined();
					} finally {
						await forward.close();
					}
					await sql.unsafe(drop!);
					expect(await read("sidecar")).toEqual(restored);
					let [left] = await sql<{ count: number }[]>`
						SELECT count(*)::int AS count FROM chopin_migrations WHERE id = '117_channel_threads'
					`;
					expect(left!.count).toBe(0);

					// Forward again: 117 runs again, and the document is read from its sidecar.
					storage = new PostgresStorage(own);
					await storage.migrate();
					let loaded = (await storage.collaboration.load(channelId, new Date()))!;
					expect(loaded.sidecar).toEqual(restored);
					expect(loaded.threadsCurrent).toBeUndefined();
				} finally {
					await storage.close();
					await sql.close();
				}
			});
		});

		it("reads the sidecar's own threads again once an earlier release writes it", async () => {
			let storage = new PostgresStorage(url);
			await storage.migrate();
			let sql = new SQL(url);
			try {
				let { channelId, anchors } = await typed(storage);
				// An earlier release, which knows nothing of the rows, writes the sidecar whole: a note added.
				let earlier = sidecar(3, 9, [thread("a", 5, "Edited earlier."), thread("b")]);
				await sql`
					UPDATE channel_state SET sidecar = ${JSON.stringify(earlier)}::jsonb
					WHERE channel_id = ${channelId}
				`;
				await sql`UPDATE channels SET revision = revision + 1 WHERE id = ${channelId}`;
				let loaded = (await storage.collaboration.load(channelId, new Date()))!;
				expect(loaded.sidecar).toEqual(earlier);
				expect(loaded.threadsCurrent).toBeUndefined();
				// The rows are behind it: typing's threads alone are refused, writing nothing.
				await expect(anchors(4, 7)).rejects.toThrow();
				expect((await storage.collaboration.load(channelId, new Date()))!.sidecar).toEqual(earlier);
			} finally {
				await storage.close();
				await sql.close();
			}
		});

		it("reopens a document saved before 117 from its sidecar", async () => {
			let storage = new PostgresStorage(url);
			await storage.migrate();
			let sql = new SQL(url);
			try {
				let { channelId } = await typed(storage);
				let saved = sidecar(7, 8, [thread("b"), thread("a", 2)]);
				// As a release before 117 left it: the sidecar alone, no rows, no counters.
				await sql`
					UPDATE channel_state
					SET sidecar = ${JSON.stringify(saved)}::jsonb, threads_revision = NULL,
						plan_revision = NULL, document_seq = NULL
					WHERE channel_id = ${channelId}
				`;
				await sql`DELETE FROM channel_threads WHERE channel_id = ${channelId}`;
				let loaded = (await storage.collaboration.load(channelId, new Date()))!;
				expect(loaded.sidecar).toEqual(saved);
				expect(loaded.threadsCurrent).toBeUndefined();
			} finally {
				await storage.close();
				await sql.close();
			}
		});
	});

	it("keeps a sidecar without its transcript, which a whole load reads from the rows", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let { channelId, lease } = await userAndChannel(storage);
			let sidecar = { version: 1, questions: [], transcript: ["a", "b", "c"].map(id => said(id)) };
			await storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: 0,
				operationId: contractId("rows"),
				epoch: "epoch-rows",
				sidecar,
				events: [],
				now: new Date("2026-01-06T03:04:05.000Z"),
			});
			let [kept] = await sql<{ text: string }[]>`
				SELECT sidecar #>> '{}' AS text FROM channel_state WHERE channel_id = ${channelId}
			`;
			expect(JSON.parse(kept!.text)).toEqual({ version: 1, questions: [] });
			expect((await storage.collaboration.load(channelId, new Date()))!.sidecar).toEqual(sidecar);
			// A checkpoint at that revision keeps its copy without the transcript as well.
			await storage.collaboration.checkpoint({
				channelId,
				lease,
				expectedRevision: 1,
				generation: contractId("generation"),
				revision: 1,
				throughSequence: 1,
				epoch: "epoch-rows",
				source: "# Plan\n",
				sourceHash: "hash-1",
				document: new Uint8Array([2, 3]),
				sidecar,
				createdAt: new Date("2026-01-06T03:05:05.000Z"),
			});
			let [checkpointed] = await sql<{ text: string }[]>`
				SELECT sidecar #>> '{}' AS text FROM channel_snapshots WHERE channel_id = ${channelId}
			`;
			expect(JSON.parse(checkpointed!.text)).toEqual({ version: 1, questions: [] });
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("clears a child's old Chat that its sidecar keeps itself, its entries sharing an id", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		try {
			let { userId, channelId, repositoryId, lease } = await userAndChannel(storage);
			let entries = ["one", "two"].map(text => ({
				id: "same",
				author: { kind: "member", handle: "mona" },
				text,
				ts: 1,
			}));
			let child = await storage.channels.create({
				id: crypto.randomUUID(),
				repositoryId,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: `Child ${contractId("child")}`,
				createdBy: userId,
				parentChannelId: channelId,
				now: new Date("2026-01-06T03:04:05.000Z"),
				initial: {
					generation: contractId("generation"),
					epoch: contractId("epoch"),
					source: "# Child\n",
					sourceHash: "sha256:child",
					document: new Uint8Array([1]),
					sidecar: { version: 1, questions: [], transcript: entries },
				},
			});
			let dropped = await storage.collaboration.dropChildConversations(lease);
			expect(dropped.cleared).toContain(child.id);
			let loaded = await storage.collaboration.load(child.id, new Date());
			expect((loaded!.sidecar as { transcript: unknown[] }).transcript).toEqual([]);
		} finally {
			await storage.close();
		}
	});

	it("writes a message as the rows that changed, not the whole transcript", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let { channelId, lease } = await userAndChannel(storage);
			let said = (index: number, text = `Message ${index}`) => ({
				id: `m${index}`,
				author: { kind: "member", handle: "mona" },
				text,
				ts: index,
			});
			let transcript = Array.from({ length: 50 }, (_, index) => said(index));
			let commit = (expectedRevision: number, entries: unknown[]) =>
				storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision,
					operationId: contractId("rows"),
					epoch: "epoch-rows",
					sidecar: { version: 1, transcript: entries } as never,
					events: [],
					now: new Date("2026-01-06T03:04:05.000Z"),
				});
			// Each row's place on disk changes only when the row is written again.
			let places = async () =>
				new Map(
					(await sql<{ id: string; place: string }[]>`
						SELECT id, ctid::text AS place FROM chat_entries WHERE channel_id = ${channelId}
					`).map(row => [row.id, row.place]),
				);
			let first = await commit(0, transcript);
			let before = await places();
			await commit(first.revision, [...transcript.slice(0, 49), said(49, "Edited"), said(50)]);
			let after = await places();
			let rewritten = [...after].filter(([id, place]) => before.get(id) !== place).map(([id]) =>
				id
			);
			expect(rewritten.sort()).toEqual(["m49", "m50"]);
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("fills the settled cards storage does not know true at a document's revision", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let { channelId, repositoryId, userId, lease } = await userAndChannel(storage);
			let other = await storage.channels.create({
				id: contractId("history-channel"),
				repositoryId,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: "Other",
				createdBy: userId,
				now: new Date("2026-01-06T03:04:05.000Z"),
			});
			let revisions = new Map<string, number>();
			for (let [channel, id] of [[channelId, "first"], [other.id, "second"]] as const) {
				let result = await storage.collaboration.commit({
					channelId: channel,
					lease,
					expectedRevision: 0,
					operationId: contractId("history"),
					epoch: "epoch-history",
					sidecar: { questions: [card(id, "answered")] },
					events: [],
					now: new Date("2026-01-06T03:04:05.000Z"),
				});
				revisions.set(channel, result.revision);
			}
			let found = async () =>
				(await storage.decisionInbox.history({
					repositoryIds: [repositoryId],
					words: ["what"],
					limit: 10,
				})).map(row => row.card.id).sort();
			let stale = async () =>
				(await sql<{ channelId: string }[]>`
					SELECT channel_state.channel_id AS "channelId"
					FROM channel_state JOIN channels ON channels.id = channel_state.channel_id
					WHERE channels.id IN ${sql([channelId, other.id])}
						AND channel_state.history_revision IS DISTINCT FROM channels.revision
				`).map(row => row.channelId);
			let fill = async () => {
				let after: string | undefined;
				do {
					after = (await storage.decisionInbox.backfillHistory(after, 1)).next;
				} while (after);
			};
			expect(await found()).toEqual(["first", "second"]);

			// A commit that writes no sidecar keeps the rows true at the new revision.
			await storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: revisions.get(channelId)!,
				operationId: contractId("history-update"),
				epoch: "epoch-history",
				update: new Uint8Array([1]),
				events: [],
				now: new Date("2026-01-06T03:04:05.000Z"),
			});
			expect(await stale()).toEqual([]);

			// As migration 061 leaves every document: no rows, written at no revision.
			await sql`
				UPDATE channel_state SET history_digest = NULL, history_revision = NULL
				WHERE channel_id IN ${sql([channelId, other.id])}
			`;
			await sql`DELETE FROM decision_history WHERE channel_id IN ${sql([channelId, other.id])}`;
			expect(await found()).toEqual([]);
			await fill();
			expect(await found()).toEqual(["first", "second"]);
			expect(await stale()).toEqual([]);

			// A release before 061, writing the sidecar alone, settles another card.
			await sql`
				UPDATE channel_state
				SET sidecar = ${
				JSON.stringify({ questions: [card("second", "answered"), card("third", "discarded")] })
			}::text::jsonb
				WHERE channel_id = ${other.id}
			`;
			await sql`UPDATE channels SET revision = revision + 1 WHERE id = ${other.id}`;
			expect(await stale()).toEqual([other.id]);
			await fill();
			expect(await found()).toEqual(["first", "second", "third"]);
			expect(await stale()).toEqual([]);

			// Deleting a document deletes its rows.
			await storage.channels.delete({ id: other.id, lease });
			expect(
				(await sql`SELECT 1 FROM decision_history WHERE channel_id = ${other.id}`).length,
			).toBe(0);
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("cascades background jobs, artifacts, and research workspaces with their channel", async () => {
		let storage = new PostgresStorage(url);
		let suffix = crypto.randomUUID();
		let channelId = `job-channel-${suffix}`;
		let userId = `job-user-${suffix}`;
		try {
			await storage.migrate();
			let now = new Date();
			await storage.users.put({ id: userId, login: "jobs", avatarUrl: "", now });
			await storage.channels.create({
				id: channelId,
				repositoryId: `job-repository-${suffix}`,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: `Job cascade ${suffix}`,
				createdBy: userId,
				now,
			});
			let lease = await storage.leases.acquire(`job-writer-${suffix}`, "test", 60_000);
			let queued = await storage.jobs.enqueue({
				id: `job-${suffix}`,
				channelId,
				type: "research-answer",
				version: 1,
				origin: "user",
				targetKey: `research-answer:workspace:workspace-${suffix}:turn:turn-${suffix}:answer`,
				idempotencyKey: `enqueue-${suffix}`,
				fingerprint: `fingerprint-${suffix}`,
				input: { revision: 1 },
				availableAt: now,
				now,
				lease: lease!,
			});
			let [claimed] = await storage.jobs.claim({
				channelId,
				claimOwner: "worker",
				count: 1,
				ttlMs: 60_000,
				now: new Date(now.getTime() + 1),
				lease: lease!,
			});
			await storage.jobs.settle({
				channelId,
				jobId: queued.job.id,
				claimOwner: "worker",
				claimGeneration: claimed!.claimGeneration,
				artifact: { abstract: "summary" },
				now: new Date(now.getTime() + 2),
				lease: lease!,
			});
			let draft = await storage.research.create({
				id: `workspace-${suffix}`,
				channelId,
				title: "Cascade research",
				proposedQuestion: "What should be deleted?",
				origin: "sidebar",
				createdBy: userId,
				idempotencyKey: `workspace-create-${suffix}`,
				fingerprint: `workspace-fingerprint-${suffix}`,
				now: new Date(now.getTime() + 3),
				lease: lease!,
			});
			let confirmed = await storage.research.confirm({
				channelId,
				workspaceId: draft.workspace.id,
				turnId: `turn-${suffix}`,
				messageId: `member-message-${suffix}`,
				requestId: `confirm-${suffix}`,
				fingerprint: `confirm-fingerprint-${suffix}`,
				confirmedQuery: "Delete the complete workspace.",
				confirmedBy: userId,
				now: new Date(now.getTime() + 4),
				lease: lease!,
			});
			await storage.research.linkJob({
				channelId,
				workspaceId: draft.workspace.id,
				turnId: confirmed.turn.id,
				role: "answer",
				jobId: queued.job.id,
				now: new Date(now.getTime() + 5),
				lease: lease!,
			});
			await storage.research.appendAgentMessage({
				channelId,
				workspaceId: draft.workspace.id,
				id: `agent-message-${suffix}`,
				turnId: confirmed.turn.id,
				text: "Everything is scoped to the parent.",
				sourceJobId: queued.job.id,
				now: new Date(now.getTime() + 6),
				lease: lease!,
			});
			await storage.navigation.setLastDocument(userId, channelId, new Date(now.getTime() + 7));
			expect(await storage.channels.delete({ id: channelId, lease: await testLease(storage) }))
				.toHaveLength(1);
		} finally {
			await storage.close();
		}

		let sql = new SQL(url);
		try {
			let [counts] = await sql<{
				documents: number;
				slugs: number;
				state: number;
				channels: number;
				targets: number;
				jobs: number;
				artifacts: number;
				workspaces: number;
				turns: number;
				messages: number;
				navigationRows: number;
			}[]>`
				SELECT
					(SELECT count(*)::int FROM channels WHERE id = ${channelId}) AS documents,
					(SELECT count(*)::int FROM channel_slugs WHERE channel_id = ${channelId}) AS slugs,
					(SELECT count(*)::int FROM channel_state WHERE channel_id = ${channelId}) AS state,
					(SELECT count(*)::int FROM background_job_channels WHERE channel_id = ${channelId}) AS channels,
					(SELECT count(*)::int FROM background_job_targets WHERE channel_id = ${channelId}) AS targets,
					(SELECT count(*)::int FROM background_jobs WHERE channel_id = ${channelId}) AS jobs,
					(SELECT count(*)::int FROM background_job_artifacts WHERE job_id = ${`job-${suffix}`}) AS artifacts,
					(SELECT count(*)::int FROM research_workspaces WHERE channel_id = ${channelId}) AS workspaces,
					(SELECT count(*)::int FROM research_turns WHERE workspace_id = ${`workspace-${suffix}`}) AS turns,
					(SELECT count(*)::int FROM research_messages WHERE workspace_id = ${`workspace-${suffix}`}) AS messages,
					(SELECT count(*)::int FROM user_navigation WHERE user_id = ${userId} AND last_document_id IS NULL) AS "navigationRows"
			`;
			expect(counts).toEqual({
				documents: 0,
				slugs: 0,
				state: 0,
				channels: 0,
				targets: 0,
				jobs: 0,
				artifacts: 0,
				workspaces: 0,
				turns: 0,
				messages: 0,
				navigationRows: 1,
			});
		} finally {
			await sql.close();
		}
	});

	it("judges Planner asks and pushes by the database's clock, whatever time a process's clock reads", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let lease = await testLease(storage);
			let day = 24 * 60 * 60_000;
			let repositoryId = contractId("repository");
			let ask = {
				repositoryId,
				os: "linux" as const,
				image: "chopin-pool-1",
				repositoryOwner: "octo-org",
				repositoryName: "score",
			};
			// One process's clock runs three days ahead, and the next process's three days behind.
			await storage.machines.baseAsked(lease, { ...ask, askedAt: new Date(Date.now() + 3 * day) });
			await storage.machines.baseAsked(lease, {
				...ask,
				repositoryName: "score-renamed",
				askedAt: new Date(Date.now() - 3 * day),
			});
			let ours = async () => await storage.machines.baseAsks(new Date(0), 7 * day, repositoryId);
			let [kept] = await ours();
			// The later ask, at the database's time.
			expect(kept?.repositoryName).toBe("score-renamed");
			expect(Math.abs(kept!.askedAt.getTime() - Date.now())).toBeLessThan(60 * 60_000);
			// Asked 8 days ago by the database's clock: not within the week, however a process's reads.
			await sql`
				UPDATE snapshot_base_asks SET asked_at = clock_timestamp() - interval '8 days'
				WHERE repository_id = ${repositoryId}
			`;
			expect(await ours()).toEqual([]);
			expect(
				await storage.machines.basePushed({
					repositoryId,
					push: `${"a".repeat(40)}..${"b".repeat(40)}@1`,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					receivedAt: new Date(Date.now() - 3 * day),
				}, 7 * day),
			).toBe("unasked");
		} finally {
			await storage.close();
			await sql.close();
		}
	});

	it("keeps the hour after a build that left no base by the database's clock, however far a process's clock runs ahead", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let suffix = crypto.randomUUID();
			let userId = `retry-user-${suffix}`;
			await storage.users.put({ id: userId, login: "retry", avatarUrl: "", now: new Date() });
			let lease = await testLease(storage);
			let hour = 60 * 60_000;
			/** A pool machine with a helper key, leased as the builder of its own repository's base. */
			let leased = async () => {
				let input = machine(userId, {
					owner: { kind: "pool" },
					repositories: [],
					autoRun: false,
					vmId: crypto.randomUUID(),
				});
				delete input.credentials;
				await storage.machines.create(input);
				await sql`UPDATE machines SET helper_public_key = ${"k".repeat(43)} WHERE id = ${input.id}`;
				let at = new Date();
				let built = {
					id: crypto.randomUUID(),
					machineId: input.id,
					baseId: crypto.randomUUID(),
					repositoryId: `retry-repository-${crypto.randomUUID()}`,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					commit: "a".repeat(40),
					os: "linux" as const,
					image: "2026.1205.1345",
					keyId: "0123456789abcdef",
					leasedAt: at,
					expiresAt: new Date(at.getTime() + hour),
				};
				expect(await storage.machines.leaseBuilder(lease, built, at, input.tokenHash)).toBe(true);
				let key = { repositoryId: built.repositoryId, os: built.os, image: built.image };
				return { input, built, key };
			};
			// Its builder said it made no base just now: the hour is the database's, whatever time the
			// asking process's clock reads, a day ahead or a day behind.
			let failed = await leased();
			expect(
				await storage.machines.endBuilder(
					lease,
					failed.built.id,
					new Date(),
					failed.input.tokenHash,
				),
			).toBe(true);
			for (let skew of [24 * hour, -24 * hour]) {
				let left = await storage.machines.baseRetryLeft(
					failed.key,
					hour,
					new Date(Date.now() + skew),
				);
				expect(left?.leftMs).toBeGreaterThan(hour - 60_000);
				expect(left?.leftMs).toBeLessThanOrEqual(hour);
			}
			// Its lease ran out ten minutes ago with no base: fifty minutes left, kept when its machine is
			// revoked afterwards; two hours ago: none.
			let expired = await leased();
			await sql`
				UPDATE builder_leases SET leased_at = clock_timestamp() - interval '70 minutes',
					expires_at = clock_timestamp() - interval '10 minutes'
				WHERE id = ${expired.built.id}
			`;
			for (let revoked of [false, true]) {
				if (revoked) {
					expect(await storage.machines.revokePool(lease, expired.input.id, new Date())).toBe(true);
				}
				let left = (await storage.machines.baseRetryLeft(expired.key, hour, new Date()))?.leftMs;
				expect(left).toBeGreaterThan(50 * 60_000 - 60_000);
				expect(left).toBeLessThanOrEqual(50 * 60_000);
				// Its machine spent after it ran out: still a build that ran out.
				await storage.machines.spend(lease, expired.input.id, new Date());
			}
			await sql`
				UPDATE builder_leases SET leased_at = clock_timestamp() - interval '3 hours',
					expires_at = clock_timestamp() - interval '2 hours'
				WHERE id = ${expired.built.id}
			`;
			expect(await storage.machines.baseRetryLeft(expired.key, hour, new Date())).toBeUndefined();
			// Its machine spent, unrevoked, while its lease was open, which has since run out: lost, so asked
			// for again at once, whatever time the spending process's clock read.
			let lost = await leased();
			expect(await storage.machines.spend(lease, lost.input.id, new Date(Date.now() - 24 * hour)))
				.toBe(
					true,
				);
			await sql`
				UPDATE builder_leases SET leased_at = clock_timestamp() - interval '70 minutes',
					expires_at = clock_timestamp() - interval '10 minutes'
				WHERE id = ${lost.built.id}
			`;
			expect(await storage.machines.baseRetryLeft(lost.key, hour, new Date())).toBeUndefined();
			// Still open: nothing to wait for.
			let open = await leased();
			expect(await storage.machines.baseRetryLeft(open.key, hour, new Date())).toBeUndefined();
		} finally {
			await storage.close();
			await sql.close();
		}
	});

	it("spaces the builds pushes ask for by the database's clock, however far a process's clock runs ahead", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let suffix = crypto.randomUUID();
			let userId = `spaced-user-${suffix}`;
			await storage.users.put({ id: userId, login: "spaced", avatarUrl: "", now: new Date() });
			let lease = await testLease(storage);
			let repositoryId = `spaced-repository-${suffix}`;
			/** A pool machine with a helper key, and a builder lease of the one base for it, at `at`. */
			let builder = async (at: Date) => {
				let input = machine(userId, {
					owner: { kind: "pool" },
					repositories: [],
					autoRun: false,
					vmId: crypto.randomUUID(),
				});
				delete input.credentials;
				await storage.machines.create(input);
				await sql`UPDATE machines SET helper_public_key = ${"k".repeat(43)} WHERE id = ${input.id}`;
				let built = {
					id: crypto.randomUUID(),
					machineId: input.id,
					baseId: crypto.randomUUID(),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					commit: "a".repeat(40),
					os: "linux" as const,
					image: "2026.1205.1345",
					keyId: "0123456789abcdef",
					leasedAt: at,
					expiresAt: new Date(at.getTime() + 60 * 60_000),
				};
				return { input, built };
			};
			let first = await builder(new Date());
			expect(
				await storage.machines.leaseBuilder(lease, first.built, new Date(), first.input.tokenHash),
			).toBe(true);
			// This process's clock reads a day later: the database's says the last build just started.
			let later = new Date(Date.now() + 24 * 60 * 60_000);
			let second = await builder(later);
			expect(
				await storage.machines.leaseBuilder(
					lease,
					second.built,
					later,
					second.input.tokenHash,
					15 * 60_000,
				),
			).toBe(false);
			expect((await storage.machines.get(second.input.id))?.builder).toBeUndefined();
		} finally {
			await storage.close();
			await sql.close();
		}
	});

	it("rechecks a writer lease after waiting for its row lock", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		let suffix = crypto.randomUUID();
		let locked = Promise.withResolvers<void>();
		let release = Promise.withResolvers<void>();
		try {
			await storage.migrate();
			let now = new Date();
			let userId = `lease-user-${suffix}`;
			let channelId = `lease-channel-${suffix}`;
			await storage.users.put({ id: userId, login: "lease", avatarUrl: "", now });
			await storage.channels.create({
				id: channelId,
				repositoryId: `lease-repository-${suffix}`,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: `Lease check ${suffix}`,
				createdBy: userId,
				now,
			});
			let lease = await storage.leases.acquire(`lease-${suffix}`, "old-writer", 50);
			let blocker = sql.begin(async transaction => {
				await transaction`SELECT name FROM storage_leases WHERE name = ${lease!.name} FOR UPDATE`;
				locked.resolve();
				await release.promise;
			});
			await locked.promise;
			let enqueue = storage.jobs.enqueue({
				id: `lease-job-${suffix}`,
				channelId,
				type: "document-summary",
				version: 1,
				origin: "scheduler",
				targetKey: "document-summary",
				idempotencyKey: `lease-enqueue-${suffix}`,
				fingerprint: `lease-fingerprint-${suffix}`,
				input: { revision: 1 },
				availableAt: now,
				now,
				lease: lease!,
			});
			let settled = false;
			void enqueue.then(
				() => settled = true,
				() => settled = true,
			);
			await Bun.sleep(10);
			expect(settled).toBe(false);
			await Bun.sleep(75);
			release.resolve();
			await blocker;
			await expect(enqueue).rejects.toMatchObject({ failure: "conflict" });
			expect((await storage.jobs.list(channelId, 10))!.jobs).toEqual([]);
		} finally {
			release.resolve();
			await storage.close();
			await sql.close();
		}
	});

	it("ends a builder lease, or records its base, only after a token being replaced at once is in place, and then refuses the token it replaced", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		let release = Promise.withResolvers<void>();
		let blockers: Promise<void>[] = [];
		try {
			await storage.migrate();
			let suffix = crypto.randomUUID();
			let userId = `builder-user-${suffix}`;
			await storage.users.put({ id: userId, login: "builder", avatarUrl: "", now: new Date() });
			let lease = await testLease(storage);
			let at = new Date();
			/** A pool machine with a helper key, leased as a builder, and its lease. */
			let builder = async () => {
				let input = machine(userId, {
					owner: { kind: "pool" },
					repositories: [],
					autoRun: false,
					vmId: crypto.randomUUID(),
				});
				delete input.credentials;
				await storage.machines.create(input);
				await sql`UPDATE machines SET helper_public_key = ${"k".repeat(43)} WHERE id = ${input.id}`;
				let built = {
					id: crypto.randomUUID(),
					machineId: input.id,
					baseId: crypto.randomUUID(),
					repositoryId: `builder-repository-${suffix}`,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					commit: "a".repeat(40),
					os: "linux" as const,
					image: "2026.1205.1345",
					keyId: "0123456789abcdef",
					leasedAt: at,
					expiresAt: new Date(at.getTime() + 60 * 60_000),
				};
				expect(await storage.machines.leaseBuilder(lease, built, at, input.tokenHash)).toBe(true);
				return { input, built };
			};
			/** Another process replaces `id`'s token, holding its row until `release`. */
			let replacing = async (id: string) => {
				let locked = Promise.withResolvers<void>();
				blockers.push(sql.begin(async transaction => {
					await transaction`
						UPDATE machines SET token_hash = ${crypto.getRandomValues(new Uint8Array(32))}
						WHERE id = ${id}
					`;
					locked.resolve();
					await release.promise;
				}));
				await locked.promise;
			};
			let failed = await builder();
			let reported = await builder();
			await replacing(failed.input.id);
			await replacing(reported.input.id);
			let later = new Date(at.getTime() + 60_000);
			let ended = storage.machines.endBuilder(
				lease,
				failed.built.id,
				later,
				failed.input.tokenHash,
			);
			let recorded = storage.machines.recordBase(
				lease,
				{
					id: reported.built.baseId,
					builderLease: reported.built.id,
					repositoryId: reported.built.repositoryId,
					os: "linux",
					image: reported.built.image,
					kind: "blueprint",
					digest: "d".repeat(64),
					contentId: `base-${"c".repeat(32)}`,
					rawSha256: "1".repeat(64),
					compactSha256: "2".repeat(64),
					machineId: reported.input.id,
					keyId: reported.built.keyId,
					recordedAt: later,
				},
				later,
				reported.input.tokenHash,
			);
			let settled = 0;
			for (let pending of [ended, recorded]) {
				void pending.then(
					() => settled++,
					() => settled++,
				);
			}
			await Bun.sleep(50);
			// Both wait for the replacement, rather than reading the token it is replacing.
			expect(settled).toBe(0);
			release.resolve();
			await Promise.all(blockers);
			expect(await ended).toBe(false);
			expect(await recorded).toBe("refused");
			expect((await storage.machines.get(failed.input.id))?.spentAt).toBeUndefined();
			expect(await storage.machines.base(reported.built.baseId)).toBeUndefined();
		} finally {
			release.resolve();
			await Promise.allSettled(blockers);
			await storage.close();
			await sql.close();
		}
	});

	it("keeps a kept MCP instruction's row where no earlier release reads waiting messages, and one message's row in one table alone", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let { channelId, lease } = await userAndChannel(storage);
			let caller = { asked: "2026-12-07T00:00:00.000Z", generation: 2, grant: "grant-ana" };
			let row = {
				channelId,
				thread: "",
				entryId: "kept",
				userId: "U_ana",
				handle: "ana",
				sessionId: "login-1",
				invoked: true,
				createdAt: new Date(1_700_000_000_000),
			};
			await storage.chatQueue.put(lease, { ...row, caller });
			// What an earlier release reads to find the messages waiting in line: not this one.
			let earlier = async () =>
				(await sql<{ entry: string }[]>`
					SELECT entry_id AS entry FROM chat_queue WHERE channel_id = ${channelId}
				`).map(value => value.entry);
			expect(await earlier()).toEqual([]);
			expect(await storage.chatQueue.list(channelId)).toEqual([{ ...row, caller }]);
			expect(await storage.chatQueue.channels()).toContain(channelId);
			// Saved again without a caller, it is an ordinary row, in one table alone.
			await storage.chatQueue.put(lease, row);
			expect(await earlier()).toEqual(["kept"]);
			expect(await storage.chatQueue.list(channelId)).toEqual([row]);
			await storage.chatQueue.put(lease, { ...row, caller });
			expect(await earlier()).toEqual([]);
			expect(await storage.chatQueue.list(channelId)).toHaveLength(1);
			await storage.chatQueue.delete(lease, channelId, "", "kept");
			expect(await storage.chatQueue.list(channelId)).toEqual([]);
			expect(await storage.chatQueue.channels()).not.toContain(channelId);
		} finally {
			await storage.close();
			await sql.close();
		}
	});

	it("refuses a launch by its sign-out generation after a release that knows nothing of generations signs its person out everywhere, with an earlier time, and lets one started after it stand", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let { userId, channelId } = await userAndChannel(storage);
			let owner = machine(userId);
			await storage.machines.create(owner);
			let { generation } = await storage.sessions.signOutStanding(userId);
			let now = (await sql<{ now: Date }[]>`SELECT clock_timestamp() AS now`)[0]!.now;
			// This release hands out a Planner credential, keeping the generation it read.
			let credential = {
				digest: crypto.getRandomValues(new Uint8Array(32)),
				machineId: owner.id,
				channelId,
				expiresAt: new Date(now.getTime() + 60 * 60_000),
				requester: userId,
				createdAt: now,
				signOutGeneration: generation,
			};
			expect(await storage.plannerCredentials.put(credential)).toBe(true);
			// An earlier release, rolled back to, signs them out everywhere as it does, writing only the
			// columns it knows, with a time an hour earlier, as after its database's clock stepped back.
			let earlier = new Date(now.getTime() - 60 * 60_000);
			let operation = crypto.randomUUID();
			await sql`
				INSERT INTO signed_out_everywhere (user_id, signed_out_at, pending_id)
				VALUES (${userId}, '9999-12-31T00:00:00Z', ${operation}::uuid)
				ON CONFLICT (user_id) DO UPDATE SET signed_out_at = EXCLUDED.signed_out_at,
					pending_id = EXCLUDED.pending_id
			`;
			await sql`
				UPDATE signed_out_everywhere SET signed_out_at = ${earlier}, pending_id = NULL
				WHERE user_id = ${userId} AND pending_id = ${operation}::uuid
			`;
			// Rolled forward: the generation grew all the same, so what was launched before is refused,
			// though its time is later than the sign-out's.
			expect((await storage.sessions.signOutStanding(userId)).generation).toBeGreaterThan(
				generation,
			);
			expect(await storage.plannerCredentials.find(credential.digest)).toBeUndefined();
			expect(await signedOutSince(storage, userId, now, generation)).toBe(true);
			// This release starts again once the sign-out is over: it reads the grown generation, and
			// its credential stands, though its time is earlier than both the sign-out's and the first.
			let after = await storage.sessions.signOutStanding(userId);
			let again = {
				...credential,
				digest: crypto.getRandomValues(new Uint8Array(32)),
				createdAt: new Date(earlier.getTime() - 60_000),
				signOutGeneration: after.generation,
			};
			expect(await storage.plannerCredentials.put(again)).toBe(true);
			expect(await storage.plannerCredentials.find(again.digest)).toBeDefined();
			expect(await signedOutSince(storage, userId, again.createdAt, after.generation)).toBe(false);
		} finally {
			await storage.close();
			await sql.close();
		}
	});

	it("forgets an investigation's sign-out generation when a release that keeps none asks for its Run again with another person's authority, and names that Run's claims all the same", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let { userId, repositoryId, lease } = await userAndChannel(storage);
			let other = contractId("user");
			let now = new Date();
			await storage.users.put({
				id: other,
				login: "hubot",
				avatarUrl: "https://example.test/h",
				now,
			});
			let documentId = crypto.randomUUID();
			await storage.channels.create({
				id: documentId,
				repositoryId,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: "Measure",
				createdBy: userId,
				now,
			});
			let input = (authorizer: string) => ({
				id: value.id,
				documentId,
				brief: "Measure",
				source: { repositoryId: "R_1", repository: "octo/app", commit: "a".repeat(40) },
				context: "",
				requester: userId,
				authorizer,
			});
			let value: Investigation = {
				id: crypto.randomUUID(),
				documentId,
				requester: userId,
				brief: "Measure",
				revision: 0,
				state: "requested",
				generation: 0,
				expiresAt: 0,
				createdAt: now.getTime(),
				updatedAt: now.getTime(),
				progress: "",
				views: {},
				decisions: [],
				receipts: {},
			};
			let save = async (changes: Partial<Investigation>, generation?: number) => {
				let next = { ...value, ...changes, revision: value.revision + 1, updatedAt: Date.now() };
				expect(await storage.experiments.save(next, value.revision, lease, undefined, generation))
					.toBe(true);
				value = next;
			};
			expect(await storage.experiments.save(value, undefined, lease)).toBe(true);
			// This release Runs it with its requester's authority, keeping their generation, and it is
			// claimed and fails.
			await save({ state: "queued", input: input(userId) }, 5);
			await save({ state: "running", generation: 1 });
			await save({ state: "failed" });
			// An earlier release, rolled back to, retries it and Runs it with another person's authority,
			// writing only the columns it knows.
			let older = async (changes: Partial<Investigation>) => {
				let next = { ...value, ...changes, revision: value.revision + 1, updatedAt: Date.now() };
				let rows =
					await sql`UPDATE experiments SET revision = ${next.revision}, state = ${next.state},
					payload = ${JSON.stringify(next)}::jsonb, claim = ${null}::jsonb,
					attempt_at = CASE
						WHEN state = 'requested' AND ${next.state} = 'queued'
						THEN LEAST(${new Date(next.updatedAt)}::timestamptz, clock_timestamp())
						ELSE attempt_at
					END
					WHERE id = ${next.id} AND revision = ${value.revision} RETURNING id`;
				expect(rows.length).toBe(1);
				value = next;
			};
			await older({ state: "requested" });
			await older({ state: "queued", input: input(other) });
			// Rolled forward: no generation is read for that Run, so it is judged by its time, never by
			// the requester's count; and the earlier Run's claim is not that Run's.
			let read = (await storage.experiments.attempt(value.id))!;
			expect(read.value.input?.authorizer).toBe(other);
			expect(read.generation).toBeUndefined();
			expect(read.at).toBeInstanceOf(Date);
			expect(read.run).toBe(1);
		} finally {
			await storage.close();
			await sql.close();
		}
	});

	it("refuses a commit resting on a person's standing that waits on a sign-out everywhere of theirs being written, once that write commits", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		let release = Promise.withResolvers<void>();
		let locked = Promise.withResolvers<void>();
		try {
			await storage.migrate();
			let { userId, channelId, lease } = await userAndChannel(storage);
			// Signed out everywhere an hour ago, and finished.
			let now = new Date();
			let earlier = new Date(now.getTime() - 60 * 60_000);
			let first = crypto.randomUUID();
			await storage.sessions.deleteForUser(userId, earlier, lease, first);
			expect(await storage.sessions.finishSignOutEverywhere(userId, first, earlier, lease)).toBe(
				true,
			);
			// Another sign-out everywhere is being written, its transaction still open.
			let writing = sql.begin(async transaction => {
				await transaction`
					UPDATE signed_out_everywhere
					SET signed_out_at = '9999-12-31T00:00:00Z', pending_id = ${crypto.randomUUID()}::uuid
					WHERE user_id = ${userId}
				`;
				locked.resolve();
				await release.promise;
			});
			await locked.promise;
			// A build asked for now, after the first sign-out: its commit waits for that write.
			let committing = storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: 0,
				operationId: contractId("operation"),
				epoch: "epoch-1",
				sidecar: { builds: [{ id: contractId("build") }] },
				events: [],
				now,
				standing: { userId, since: now },
			});
			let settled = false;
			void committing.then(() => settled = true, () => settled = true);
			await Bun.sleep(100);
			expect(settled).toBe(false);
			release.resolve();
			await writing;
			await expect(committing).rejects.toBeInstanceOf(StandingEnded);
			expect((await storage.channels.get(channelId))?.revision).toBe(0);
		} finally {
			release.resolve();
			await storage.close();
			await sql.close();
		}
	});

	it("refuses, once its person is signed out everywhere, a launch begun before that, though the server that started it runs ahead of the database's clock", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let { userId, channelId, lease } = await userAndChannel(storage);
			let owner = machine(userId);
			await storage.machines.create(owner);
			let databaseNow = async () =>
				(await sql<{ now: Date }[]>`SELECT clock_timestamp() AS now`)[0]!.now;
			// A server whose clock is two hours ahead hands out a Planner credential and an AI launch,
			// and moves an investigation to its attempt, all as of its own clock.
			let ahead = new Date((await databaseNow()).getTime() + 2 * 60 * 60_000);
			let expiresAt = new Date(ahead.getTime() + 60 * 60_000);
			let credential = {
				digest: crypto.getRandomValues(new Uint8Array(32)),
				machineId: owner.id,
				channelId,
				expiresAt,
				requester: userId,
				createdAt: ahead,
			};
			expect(await storage.plannerCredentials.put(credential)).toBe(true);
			let placeholder: AiPlaceholder = {
				digest: crypto.getRandomValues(new Uint8Array(32)),
				launchId: contractId("launch"),
				launchDigest: crypto.getRandomValues(new Uint8Array(32)),
				userId,
				provider: "openai",
				expiresAt,
				createdAt: ahead,
			};
			expect(await storage.aiPlaceholders.put([placeholder])).toBe(true);
			let investigation: Investigation = {
				id: crypto.randomUUID(),
				documentId: channelId,
				requester: userId,
				brief: "Measure",
				revision: 0,
				state: "requested",
				generation: 0,
				expiresAt: 0,
				createdAt: ahead.getTime(),
				updatedAt: ahead.getTime(),
				progress: "",
				views: {},
				decisions: [],
				receipts: {},
			};
			expect(await storage.experiments.save(investigation, undefined, lease)).toBe(true);
			expect(
				await storage.experiments.save(
					{ ...investigation, revision: 1, state: "queued" },
					0,
					lease,
				),
			).toBe(true);

			// Another server, whose clock is right, signs the person out everywhere a moment later.
			await Bun.sleep(5);
			await storage.sessions.deleteForUser(userId, await databaseNow(), lease);

			expect(await storage.plannerCredentials.find(credential.digest, ahead)).toBeUndefined();
			let launch = await storage.aiPlaceholders.find(placeholder.digest, ahead);
			expect(await signedOutSince(storage, userId, launch!.createdAt)).toBe(true);
			expect(
				await signedOutSince(
					storage,
					userId,
					await storage.experiments.attemptAt(investigation.id),
				),
			)
				.toBe(true);
			// Each was kept as of the database's clock, no later.
			for (
				let at of [launch!.createdAt!, (await storage.experiments.attemptAt(investigation.id))!]
			) {
				expect(at.getTime()).toBeLessThan(ahead.getTime() - 60 * 60_000);
			}
		} finally {
			await storage.close();
			await sql.close();
		}
	});

	it("reads a login with tens of thousands of turns resting on it in time linear in them", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let { userId, sessionId } = await userAndChannel(storage);
			let now = new Date("2026-01-02T03:04:05.000Z");
			let read = async (count: number) => {
				await sql`DELETE FROM login_rests WHERE session_id = ${sessionId}`;
				await sql`
					INSERT INTO login_rests (session_id, work, turn_session, turn, rest_id, rested_at)
					SELECT ${sessionId}, ${"planner:document"}, 'session-' || n, 'turn-' || n,
						${crypto.randomUUID()} || '-' || n, ${now}
					FROM generate_series(1, ${count}) AS n
				`;
				let started = performance.now();
				let login = await storage.sessions.get(sessionId, now);
				let took = performance.now() - started;
				expect(login?.rests).toHaveLength(count);
				return took;
			};
			await read(1_000);
			let small = await read(5_000);
			let large = await read(40_000);
			// Eight times the rests take about eight times as long, never the sixty-four times a copy of
			// the list per row gives; well under a second either way.
			expect({ userId, linear: large < Math.max(750, small * 14) }).toEqual({
				userId,
				linear: true,
			});
		} finally {
			await storage.close();
			await sql.close();
		}
	});

	it("records a runner's App tokens ended only under the writer lease that leased it, never for one a release that doesn't record its writer leased", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let suffix = crypto.randomUUID();
			let userId = `fence-user-${suffix}`;
			await storage.users.put({ id: userId, login: "fence", avatarUrl: "", now: new Date() });
			let lease = await testLease(storage);
			let pool = () => {
				let input = machine(userId, { owner: { kind: "pool" }, repositories: [], autoRun: false });
				delete input.credentials;
				return input;
			};
			let ours = pool();
			let unrecorded = pool();
			let waking = pool();
			for (let input of [ours, unrecorded, waking]) await storage.machines.create(input);
			let key = `document:fence-${suffix}`;
			let runner = { key, document: `fence-document-${suffix}`, userId };
			expect(await storage.machines.lease(lease, ours.id, runner, new Date())).toBe(true);
			expect(await storage.machines.spend(lease, ours.id, new Date())).toBe(true);
			// One a release that doesn't record which writer leased it leased and spent.
			expect(await storage.machines.lease(lease, unrecorded.id, runner, new Date())).toBe(true);
			expect(await storage.machines.spend(lease, unrecorded.id, new Date())).toBe(true);
			await sql`UPDATE machines SET lease_fencing = NULL WHERE id = ${unrecorded.id}`;
			expect(await storage.machines.markTokensEnded(lease, ours.id)).toBe(true);
			expect(await storage.machines.markTokensEnded(lease, unrecorded.id)).toBe(false);
			let found = new Map(
				(await storage.machines.earlierRunners(key, waking.id)).map(item => [item.id, item]),
			);
			expect(found.get(ours.id)).toEqual({
				id: ours.id,
				spent: true,
				leaseFencing: lease.fencing,
				tokensEnded: true,
			});
			expect(found.get(unrecorded.id)).toEqual({
				id: unrecorded.id,
				spent: true,
				tokensEnded: false,
			});
		} finally {
			await storage.close();
			await sql.close();
		}
	});

	it("stamps a base and a builder's lease, and judges their age and the lease's time left, on the database's clock, whatever a server's clock says", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let suffix = crypto.randomUUID();
			let userId = `skew-user-${suffix}`;
			await storage.users.put({ id: userId, login: "skew", avatarUrl: "", now: new Date() });
			let lease = await testLease(storage);
			let input = machine(userId, {
				owner: { kind: "pool" },
				repositories: [],
				autoRun: false,
				vmId: crypto.randomUUID(),
			});
			delete input.credentials;
			await storage.machines.create(input);
			await sql`UPDATE machines SET helper_public_key = ${"k".repeat(43)} WHERE id = ${input.id}`;
			// A server whose clock is two hours behind leases it: the lease runs from the database's time.
			let at = new Date(Date.now() - 2 * 60 * 60_000);
			let built = {
				id: crypto.randomUUID(),
				machineId: input.id,
				baseId: crypto.randomUUID(),
				repositoryId: `skew-repository-${suffix}`,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				commit: "a".repeat(40),
				os: "linux" as const,
				image: "2026.1205.1345",
				keyId: "0123456789abcdef",
				leasedAt: at,
				expiresAt: new Date(at.getTime() + 60 * 60_000),
			};
			let databaseNow = async () =>
				(await sql<{ now: Date }[]>`SELECT clock_timestamp() AS now`)[0]!.now.getTime();
			expect(await storage.machines.leaseBuilder(lease, built, at, input.tokenHash)).toBe(true);
			let written = (await storage.machines.builderLease(built.id))!;
			expect(Math.abs(written.leasedAt.getTime() - await databaseNow())).toBeLessThan(60_000);
			expect(written.expiresAt.getTime() - written.leasedAt.getTime()).toBe(60 * 60_000);
			let behind = new Date(Date.now() - 2 * 60 * 60_000);
			let ahead = new Date(Date.now() + 2 * 60 * 60_000);
			let found = (now: Date) => storage.machines.builderLeaseState(built.id, now);
			let holds = (now: Date) => storage.machines.builderHolds(built.id, input.tokenHash, now);
			// Live by the database's clock: its hour left, even for a server two hours ahead.
			for (let left of [(await found(ahead) as { leftMs: number }).leftMs, (await holds(ahead))!]) {
				expect(left).toBeGreaterThan(59 * 60_000);
				expect(left).toBeLessThanOrEqual(60 * 60_000);
			}
			// Past its end by the database's clock: over, even for a server two hours behind, and its
			// machine's token gets nothing, ends nothing and records nothing.
			await sql`
				UPDATE builder_leases
				SET leased_at = clock_timestamp() - interval '1 hour',
					expires_at = clock_timestamp() - interval '1 second'
				WHERE id = ${built.id}
			`;
			expect(await found(behind)).toBeUndefined();
			expect(await holds(behind)).toBeUndefined();
			expect(await storage.machines.endBuilder(lease, built.id, behind, input.tokenHash)).toBe(
				false,
			);
			await sql`
				UPDATE builder_leases SET leased_at = ${written.leasedAt}, expires_at = ${written.expiresAt}
				WHERE id = ${built.id}
			`;
			// It records its base, as that server reports it: stamped with the database's time.
			let before = (await sql<{ now: Date }[]>`SELECT clock_timestamp() AS now`)[0]!.now;
			expect(
				await storage.machines.recordBase(
					lease,
					{
						id: built.baseId,
						builderLease: built.id,
						repositoryId: built.repositoryId,
						os: "linux",
						image: built.image,
						kind: "blueprint",
						digest: "d".repeat(64),
						contentId: `base-${"c".repeat(32)}`,
						rawSha256: "1".repeat(64),
						compactSha256: "2".repeat(64),
						machineId: input.id,
						keyId: built.keyId,
						recordedAt: behind,
					},
					behind,
					input.tokenHash,
				),
			).toBe("recorded");
			let stamped = (await storage.machines.base(built.baseId))!.recordedAt;
			expect(stamped.getTime()).toBeGreaterThanOrEqual(before.getTime());
			// Recorded, its machine not yet spent: a restart reads it back as built.
			expect(await found(ahead)).toEqual({ recorded: true });
			let day = 24 * 60 * 60_000;
			let due = (now: Date) =>
				storage.machines.currentBaseDue(built.repositoryId, "linux", built.image, day, now);
			// A day old by the database's clock less a minute: not due, even for a server a day ahead.
			await sql`
				UPDATE snapshot_bases SET recorded_at = clock_timestamp() - interval '1 day' + interval '1 minute'
				WHERE id = ${built.baseId}
			`;
			expect((await due(new Date(Date.now() + day)))?.due).toBe(false);
			// A day old and a second: due, even for a server two hours behind.
			await sql`
				UPDATE snapshot_bases SET recorded_at = clock_timestamp() - interval '1 day' - interval '1 second'
				WHERE id = ${built.baseId}
			`;
			expect((await due(behind))?.due).toBe(true);
		} finally {
			await storage.close();
			await sql.close();
		}
	});

	it("renews the writer lease while a fenced commit waits for its channel", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		let release = Promise.withResolvers<void>();
		let blocker: Promise<void> | undefined;
		try {
			await storage.migrate();
			let { channelId, lease } = await userAndChannel(storage);
			let locked = Promise.withResolvers<void>();
			blocker = sql.begin(async transaction => {
				await transaction`SELECT id FROM channels WHERE id = ${channelId} FOR UPDATE`;
				locked.resolve();
				await release.promise;
			});
			await locked.promise;
			let commit = storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: 0,
				operationId: contractId("slow-commit"),
				epoch: "epoch-1",
				update: new Uint8Array([1]),
				events: [],
				now: new Date(),
			});
			await lockWaiters(sql, 1);

			let renewed = await within(storage.leases.renew(lease, 60_000), 2_000);
			expect(renewed).toEqual(
				expect.objectContaining({ name: lease.name, fencing: lease.fencing }),
			);
			release.resolve();
			await blocker;
			expect(await commit).toMatchObject({ revision: 1, repeated: false });
		} finally {
			release.resolve();
			await blocker;
			await storage.close();
			await sql.close();
		}
	});

	it("renews the writer lease while every pooled connection is waiting", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		let release = Promise.withResolvers<void>();
		let blocker: Promise<void> | undefined;
		let renames: Promise<unknown>[] = [];
		try {
			await storage.migrate();
			let { channelId, lease } = await userAndChannel(storage);
			let locked = Promise.withResolvers<void>();
			blocker = sql.begin(async transaction => {
				await transaction`SELECT id FROM channels WHERE id = ${channelId} FOR UPDATE`;
				locked.resolve();
				await release.promise;
			});
			await locked.promise;
			// The adapter's pool holds ten connections.
			for (let index = 0; index < 10; index++) {
				renames.push(storage.channels.rename({
					id: channelId,
					title: `Busy ${index}`,
					now: new Date(),
				}));
			}
			await lockWaiters(sql, 10);

			let renewed = await within(storage.leases.renew(lease, 60_000), 2_000);
			expect(renewed).toEqual(
				expect.objectContaining({ name: lease.name, fencing: lease.fencing }),
			);
		} finally {
			release.resolve();
			await blocker;
			await Promise.allSettled(renames);
			await storage.close();
			await sql.close();
		}
	});

	it("ends a renewal attempt that cannot reach the lease row", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		let release = Promise.withResolvers<void>();
		let blocker: Promise<void> | undefined;
		try {
			await storage.migrate();
			let { lease } = await userAndChannel(storage);
			let locked = Promise.withResolvers<void>();
			blocker = sql.begin(async transaction => {
				await transaction`SELECT name FROM storage_leases WHERE name = ${lease.name} FOR UPDATE`;
				locked.resolve();
				await release.promise;
			});
			await locked.promise;

			let attempt = storage.leases.renew(lease, 60_000).then(() => "renewed", error => error);
			expect(await within(attempt, 10_000)).toMatchObject({ failure: "unavailable" });
			release.resolve();
			await blocker;
			expect(await storage.leases.renew(lease, 60_000)).toMatchObject({
				name: lease.name,
				fencing: lease.fencing,
			});
		} finally {
			release.resolve();
			await blocker;
			await storage.close();
			await sql.close();
		}
	}, 20_000);

	it("does not renew a writer lease that expired while renewal waited for its row", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		let release = Promise.withResolvers<void>();
		let blocker: Promise<void> | undefined;
		try {
			await storage.migrate();
			let name = contractId("expiring-renewal");
			let held = await storage.leases.acquire(name, "old-writer", 1_000);
			let locked = Promise.withResolvers<void>();
			// A takeover that finds the lease still live locks the row but leaves it unchanged.
			blocker = sql.begin(async transaction => {
				await transaction`SELECT name FROM storage_leases WHERE name = ${name} FOR UPDATE`;
				locked.resolve();
				await release.promise;
			});
			await locked.promise;
			let renewal = storage.leases.renew(held!, 60_000);
			await lockWaiters(sql, 1);
			let deadline = Date.now() + 3_000;
			while (Date.now() < deadline) {
				let [expired] = await sql<{ name: string }[]>`
					SELECT name FROM storage_leases
					WHERE name = ${name} AND expires_at <= clock_timestamp()
				`;
				if (expired) break;
				await Bun.sleep(20);
			}
			release.resolve();
			await blocker;

			expect(await renewal).toBeUndefined();
			expect(await storage.leases.acquire(name, "new-writer", 60_000)).toMatchObject({
				owner: "new-writer",
				fencing: held!.fencing + 1,
			});
		} finally {
			release.resolve();
			await blocker;
			await storage.close();
			await sql.close();
		}
	});

	it("frees the lease row when the network drops a renewal's reply", async () => {
		let proxy = await partitionProxy(url);
		let storage = new PostgresStorage(proxy.url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let name = contractId("partitioned-renewal");
			let held = await storage.leases.acquire(name, "writer", 60_000);
			let cut = proxy.cutAfter("UPDATE 1");
			let attempt = storage.leases.renew(held!, 60_000).then(() => "renewed", error => error);
			await cut;
			let partitionedAt = Date.now();

			// The abandoned renewal session must not keep the row past a few seconds.
			let freedAfter: number | undefined;
			while (Date.now() - partitionedAt < 4_000) {
				let locked = await sql.begin(async transaction => {
					await transaction`SELECT name FROM storage_leases WHERE name = ${name} FOR UPDATE NOWAIT`;
				}).then(() => true, () => false);
				if (locked) {
					freedAfter = Date.now() - partitionedAt;
					break;
				}
				await Bun.sleep(50);
			}
			expect(freedAfter ?? Infinity).toBeLessThan(3_000);

			expect(await within(attempt, 10_000)).toMatchObject({ failure: "unavailable" });
			expect(await within(storage.leases.renew(held!, 60_000), 2_000)).toMatchObject({
				name,
				fencing: held!.fencing,
			});
		} finally {
			await storage.close();
			await sql.close();
			proxy.close();
		}
	}, 30_000);

	it("makes a takeover wait for a fenced commit already in flight", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		let release = Promise.withResolvers<void>();
		let blocker: Promise<void> | undefined;
		try {
			await storage.migrate();
			let { channelId } = await userAndChannel(storage);
			let name = contractId("expiring-writer");
			let old = await storage.leases.acquire(name, "old-writer", 500);
			let locked = Promise.withResolvers<void>();
			blocker = sql.begin(async transaction => {
				await transaction`SELECT id FROM channels WHERE id = ${channelId} FOR UPDATE`;
				locked.resolve();
				await release.promise;
			});
			await locked.promise;
			let commit = storage.collaboration.commit({
				channelId,
				lease: old!,
				expectedRevision: 0,
				operationId: contractId("in-flight-commit"),
				epoch: "epoch-1",
				update: new Uint8Array([1]),
				events: [],
				now: new Date(),
			});
			await lockWaiters(sql, 1);
			await Bun.sleep(600);

			let takeover = storage.leases.acquire(name, "new-writer", 60_000);
			expect(await within(takeover, 500)).toBe("still waiting");
			release.resolve();
			await blocker;
			expect(await commit).toMatchObject({ revision: 1, repeated: false });
			expect(await takeover).toMatchObject({ owner: "new-writer", fencing: old!.fencing + 1 });
		} finally {
			release.resolve();
			await blocker;
			await storage.close();
			await sql.close();
		}
	});

	it("reads the writer lease while a takeover waits on its row, without queueing behind it", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		let release = Promise.withResolvers<void>();
		let blocker: Promise<void> | undefined;
		try {
			await storage.migrate();
			let name = contractId("peeked-writer");
			let held = (await storage.leases.acquire(name, "holder", 60_000))!;
			let locked = Promise.withResolvers<void>();
			blocker = sql.begin(async transaction => {
				await transaction`SELECT name FROM storage_leases WHERE name = ${name} FOR UPDATE`;
				locked.resolve();
				await release.promise;
			});
			await locked.promise;
			let takeover = storage.leases.acquire(name, "waiting", 60_000);
			await lockWaiters(sql, 1);
			expect(await within(storage.leases.peek(name), 1_000)).toMatchObject({
				free: false,
				lease: { owner: "holder", fencing: held.fencing },
			});
			release.resolve();
			await blocker;
			expect(await takeover).toBeUndefined();
		} finally {
			release.resolve();
			await blocker;
			await storage.close();
			await sql.close();
		}
	});

	it("replays concurrent idempotent enqueues across independent lease rows", async () => {
		let storage = new PostgresStorage(url);
		let suffix = crypto.randomUUID();
		try {
			await storage.migrate();
			let now = new Date();
			let userId = `idempotency-user-${suffix}`;
			let channelId = `idempotency-channel-${suffix}`;
			await storage.users.put({ id: userId, login: "idempotency", avatarUrl: "", now });
			await storage.channels.create({
				id: channelId,
				repositoryId: `idempotency-repository-${suffix}`,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: `Idempotency ${suffix}`,
				createdBy: userId,
				now,
			});
			let firstLease = await storage.leases.acquire(`first-${suffix}`, "one", 60_000);
			let secondLease = await storage.leases.acquire(`second-${suffix}`, "two", 60_000);
			let common = {
				channelId,
				type: "document-summary",
				version: 1,
				origin: "scheduler" as const,
				targetKey: "document-summary",
				idempotencyKey: `enqueue-${suffix}`,
				fingerprint: `fingerprint-${suffix}`,
				input: { revision: 1 },
				availableAt: now,
				now,
			};
			let results = await Promise.all([
				storage.jobs.enqueue({ ...common, id: `first-job-${suffix}`, lease: firstLease! }),
				storage.jobs.enqueue({ ...common, id: `second-job-${suffix}`, lease: secondLease! }),
			]);
			expect(results.map(result => result.repeated).sort()).toEqual([false, true]);
			expect(new Set(results.map(result => result.job.id)).size).toBe(1);
			expect((await storage.jobs.list(channelId, 10))!.jobs).toHaveLength(1);
		} finally {
			await storage.close();
		}
	});

	it("rechecks a writer lease after waiting for the job mutation lock", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		let suffix = crypto.randomUUID();
		let locked = Promise.withResolvers<number>();
		let release = Promise.withResolvers<void>();
		try {
			await storage.migrate();
			let now = new Date();
			let userId = `job-lock-user-${suffix}`;
			let channelId = `job-lock-channel-${suffix}`;
			await storage.users.put({ id: userId, login: "job-lock", avatarUrl: "", now });
			await storage.channels.create({
				id: channelId,
				repositoryId: `job-lock-repository-${suffix}`,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: `Job lock ${suffix}`,
				createdBy: userId,
				now,
			});
			let lease = await storage.leases.acquire(`job-lock-${suffix}`, "old-writer", 1_000);
			let blocker = sql.begin(async transaction => {
				let [row] = await transaction<{ pid: number }[]>`
					SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(2043237432)
				`;
				locked.resolve(row!.pid);
				await release.promise;
			});
			let blockerPid = await locked.promise;
			let enqueue = storage.jobs.enqueue({
				id: `job-lock-job-${suffix}`,
				channelId,
				type: "document-summary",
				version: 1,
				origin: "scheduler",
				targetKey: "document-summary",
				idempotencyKey: `job-lock-enqueue-${suffix}`,
				fingerprint: `job-lock-fingerprint-${suffix}`,
				input: { revision: 1 },
				availableAt: now,
				now,
				lease: lease!,
			});
			let result = enqueue.then(() => undefined, error => error);
			let waiting = false;
			for (let attempt = 0; attempt < 100; attempt++) {
				let [row] = await sql<{ waiting: boolean }[]>`
					SELECT EXISTS (
						SELECT 1 FROM pg_stat_activity
						WHERE ${blockerPid} = ANY(pg_blocking_pids(pid))
					) AS waiting
				`;
				if (row!.waiting) {
					waiting = true;
					break;
				}
				await Bun.sleep(10);
			}
			expect(waiting).toBe(true);
			await sql`
				SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM (expires_at - clock_timestamp()))))
				FROM storage_leases WHERE name = ${lease!.name}
			`;
			release.resolve();
			await blocker;
			expect(await result).toMatchObject({ failure: "conflict" });
			expect((await storage.jobs.list(channelId, 10))!.jobs).toEqual([]);
		} finally {
			release.resolve();
			await storage.close();
			await sql.close();
		}
	});

	it("serializes a Research projection commit behind a concurrent job failure", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		let locked = Promise.withResolvers<void>();
		let release = Promise.withResolvers<void>();
		let blocker: Promise<void> | undefined;
		try {
			await storage.migrate();
			let { channelId, userId, lease } = await userAndChannel(storage);
			let jobLease = await storage.leases.acquire(
				contractId("research-job-writer"),
				contractId("research-worker"),
				60_000,
			);
			if (!jobLease) throw new Error("test could not acquire a job storage lease");
			let now = new Date();
			let workspaceId = contractId("inline-research");
			let started = await storage.research.start({
				id: workspaceId,
				channelId,
				title: "Inline research",
				question: "What changed?",
				origin: "inline",
				createdBy: userId,
				turnId: contractId("initial-turn"),
				messageId: contractId("initial-message"),
				requestId: contractId("initial-request"),
				idempotencyKey: contractId("research-start"),
				fingerprint: contractId("research-fingerprint"),
				now,
				lease,
			});
			let job = await storage.jobs.enqueue({
				id: contractId("research-answer"),
				channelId,
				type: "research-answer",
				version: 1,
				origin: "user",
				targetKey: `research-answer:workspace:${workspaceId}:turn:${started.turn.id}:answer`,
				idempotencyKey: contractId("research-enqueue"),
				fingerprint: contractId("research-job-fingerprint"),
				input: { question: "What changed?" },
				availableAt: now,
				now,
				lease: jobLease,
			});
			await storage.research.linkJob({
				channelId,
				workspaceId,
				turnId: started.turn.id,
				role: "answer",
				jobId: job.job.id,
				now,
				lease: jobLease,
			});
			let [claimed] = await storage.jobs.claim({
				channelId,
				claimOwner: contractId("worker"),
				count: 1,
				ttlMs: 60_000,
				now: new Date(now.getTime() + 1),
				lease: jobLease,
			});
			if (!claimed) throw new Error("Research answer job was not claimable");
			let initial = await storage.collaboration.load(channelId, now);
			if (!initial) throw new Error("Research parent channel could not be loaded");

			blocker = sql.begin(async transaction => {
				await transaction`SELECT id FROM background_jobs WHERE id = ${job.job.id} FOR UPDATE`;
				locked.resolve();
				await release.promise;
			});
			await locked.promise;

			let failed = storage.jobs.fail({
				channelId,
				jobId: job.job.id,
				claimOwner: claimed.claimOwner!,
				claimGeneration: claimed.claimGeneration,
				reason: "test failure",
				now: new Date(now.getTime() + 2),
				lease: jobLease,
			});
			let waitForLockWaiters = async (expected: number) => {
				let deadline = Date.now() + 3_000;
				while (Date.now() < deadline) {
					let [row] = await sql<{ count: number }[]>`
						SELECT count(*)::int AS count
						FROM pg_stat_activity
						WHERE datname = current_database()
							AND wait_event_type = 'Lock'
							AND query ILIKE '%FROM background_jobs%'
							AND query ILIKE '%FOR UPDATE%'
					`;
					if (row?.count === expected) return;
					await Bun.sleep(10);
				}
				throw new Error(`expected ${expected} Research row-lock waiters`);
			};
			await waitForLockWaiters(1);

			let committing = storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: initial.channel.revision,
				operationId: contractId("research-projection-race"),
				epoch: "research-race-epoch",
				update: new Uint8Array([1]),
				sidecar: { revision: 1 },
				events: [],
				now,
				researchProjections: [{ id: workspaceId, action: "add" }],
			});
			await waitForLockWaiters(2);
			release.resolve();
			await blocker;
			expect((await failed).state).toBe("failed");
			await expect(committing).rejects.toBeInstanceOf(ResearchProjectionConflict);

			let saved = await storage.collaboration.load(channelId, now);
			expect(saved?.channel.revision).toBe(initial.channel.revision);
			expect(saved?.updates).toHaveLength(0);
		} finally {
			release.resolve();
			await blocker?.catch(() => {});
			await storage.close();
			await sql.close();
		}
	});

	it("backfills unique readable slugs for channels created before the slug migration", async () => {
		let sql = new SQL(url);
		let schema = `slug_migration_${crypto.randomUUID().replaceAll("-", "")}`;
		try {
			await sql.unsafe(`CREATE SCHEMA "${schema}"`).simple();
			let initial = await Bun.file(join(import.meta.dir, "migrations/001_initial.sql")).text();
			let slugs = await Bun.file(join(import.meta.dir, "migrations/002_document_slugs.sql")).text();
			await sql.begin(async transaction => {
				await transaction.unsafe(`SET LOCAL search_path TO "${schema}"`).simple();
				await transaction.unsafe(initial).simple();
				await transaction`
					INSERT INTO users (id, login, avatar_url, created_at, updated_at)
					VALUES ('U_test', 'test', '', now(), now())
				`;
				let titles = [
					"Release plan",
					"Release-plan!",
					"Résumé 計画",
					"🚀",
					"İstanbul",
					"ΟΣ",
					"\u0301",
				];
				for (let [index, title] of titles.entries()) {
					await transaction`
						INSERT INTO channels (
							id, repository_id, repository_owner, repository_name, title,
							created_by, created_at, updated_at
						) VALUES (
							${`channel-${index}`}, 'R_test', 'octo-org', 'score', ${title},
							'U_test', ${new Date(1_700_000_000_000 + index)}, now()
						)
					`;
				}
				for (let index = 0; index < 505; index++) {
					let punctuation = index.toString(2).replaceAll("0", "!").replaceAll("1", "?");
					await transaction`
						INSERT INTO channels (
							id, repository_id, repository_owner, repository_name, title,
							created_by, created_at, updated_at
						) VALUES (
							${`channel-batch-${String(index).padStart(3, "0")}`},
							'R_test', 'octo-org', 'score', ${`Batch${punctuation}`},
							'U_test', ${new Date(1_700_001_000_000 + index)}, now()
						)
					`;
				}
				await transaction.unsafe(slugs).simple();
				await backfillDocumentSlugs(transaction);
				let rows = await transaction<{ channelId: string; slug: string }[]>`
					SELECT channel_id AS "channelId", slug
					FROM channel_slugs
					WHERE canonical
					ORDER BY channel_id
				`;
				let byId = new Map(rows.map(row => [row.channelId, row.slug]));
				expect(titles.map((_, index) => byId.get(`channel-${index}`))).toEqual([
					documentSlug(titles[0]!),
					`${documentSlug(titles[1]!)}-2`,
					...titles.slice(2).map(documentSlug),
				]);
				let batch = rows.filter(row => row.channelId.startsWith("channel-batch-"));
				expect(batch).toHaveLength(505);
				expect(new Set(batch.map(row => row.slug)).size).toBe(505);
				expect(byId.get("channel-batch-000")).toBe("batch");
				expect(byId.get("channel-batch-504")).toBe("batch-505");
			});
		} finally {
			await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).simple();
			await sql.close();
		}
	});

	it("migrates an old model choice without a name and keeps a new name across reconnects", async () => {
		let sql = new SQL(url, { max: 1 });
		let schema = `model_name_${crypto.randomUUID().replaceAll("-", "")}`;
		try {
			await sql.unsafe(`CREATE SCHEMA "${schema}"`).simple();
			await sql.unsafe(`SET search_path TO "${schema}"`).simple();
			await migrate(sql);
			// Recreate the state immediately before the additive migration, including an old choice.
			await sql`ALTER TABLE planner_model_choices DROP COLUMN model_name`;
			await sql`DELETE FROM chopin_migrations WHERE id = '035_planner_model_name'`;
			await sql`INSERT INTO users (id, login, avatar_url, created_at, updated_at) VALUES ('u', 'u', '', now(), now())`;
			await sql`INSERT INTO channels (id, repository_id, repository_owner, repository_name, title, created_by, created_at, updated_at) VALUES ('c', 'r', 'octo-org', 'score', 'Test', 'u', now(), now())`;
			await sql`INSERT INTO planner_model_choices (channel_id, model, user_id, updated_at, fencing) VALUES ('c', 'acme/large', 'u', now(), 1)`;
			await migrate(sql);
			await verifyMigrations(sql);
			let store = new PostgresPlannerModelChoiceStore(sql, (_action, run) => run(), async () => {});
			let deps = {
				storage: { plannerModelChoices: store },
				catalog: async () => undefined,
				lease: () => {
					throw new Error("not used");
				},
			};
			expect(await turnModel(deps, "c")).toEqual({
				notice: "acme/large is no longer available, so chopin used its default model.",
			});
			await sql`UPDATE planner_model_choices SET model_name = 'Large' WHERE channel_id = 'c'`;
			await sql.close();
			sql = new SQL(url, { max: 1 });
			await sql.unsafe(`SET search_path TO "${schema}"`).simple();
			store = new PostgresPlannerModelChoiceStore(sql, (_action, run) => run(), async () => {});
			expect(await turnModel({ ...deps, storage: { plannerModelChoices: store } }, "c")).toEqual({
				notice: "Large is no longer available, so chopin used its default model.",
			});
		} finally {
			await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).simple();
			await sql.close();
		}
	});

	it("fixes the OS of every document made before 077 on the one it runs on now, and none made after", async () => {
		let sql = new SQL(url, { max: 1 });
		let schema = `document_os_fixed_${crypto.randomUUID().replaceAll("-", "")}`;
		try {
			await sql.unsafe(`CREATE SCHEMA "${schema}"`).simple();
			await sql.unsafe(`SET search_path TO "${schema}"`).simple();
			await migrate(sql);
			// A database from before 077: a document on the pool's default OS and one on Windows.
			await sql`ALTER TABLE channels DROP COLUMN os_fixed`;
			await sql`DELETE FROM chopin_migrations WHERE id = '077_document_os_fixed'`;
			await sql`
				INSERT INTO users (id, login, avatar_url, created_at, updated_at)
				VALUES ('U_ana', 'ana', '', now(), now())
			`;
			let channel = (id: string, needs: string[]) => ({
				id,
				repository_id: "R_score",
				repository_owner: "octo-org",
				repository_name: "score",
				title: id,
				created_by: "U_ana",
				created_at: new Date("2026-01-02T03:04:05Z"),
				updated_at: new Date("2026-01-02T03:04:05Z"),
				needs: sql.array(needs, "text"),
			});
			await sql`INSERT INTO channels ${sql(channel("C_default", []))}`;
			await sql`INSERT INTO channels ${sql(channel("C_windows", ["os:windows", "tool:cuda"]))}`;

			await migrate(sql);
			await verifyMigrations(sql);
			await sql`INSERT INTO channels ${sql(channel("C_after", []))}`;
			let rows = await sql<{ id: string; fixed: boolean; needs: string[] }[]>`
				SELECT id, os_fixed AS fixed, needs FROM channels ORDER BY id
			`;
			// Fixed on what they need now, which 077 leaves as it was.
			expect([...rows]).toEqual([
				{ id: "C_after", fixed: false, needs: [] },
				{ id: "C_default", fixed: true, needs: [] },
				{ id: "C_windows", fixed: true, needs: ["os:windows", "tool:cuda"] },
			]);
		} finally {
			await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).simple();
			await sql.close();
		}
	});

	it("revokes every person's own machine still paired, dropping its GitHub authorization, and leaves pool machines and earlier revocations as they were", async () => {
		let sql = new SQL(url, { max: 1 });
		let schema = `person_machines_${crypto.randomUUID().replaceAll("-", "")}`;
		try {
			await sql.unsafe(`CREATE SCHEMA "${schema}"`).simple();
			await sql.unsafe(`SET search_path TO "${schema}"`).simple();
			await migrate(sql);
			// A database from before people's own machines went: one person's machine still paired with
			// its GitHub authorization, another revoked long ago, and a pool machine.
			await sql`DELETE FROM chopin_migrations WHERE id = '076_person_machines_revoked'`;
			await sql`
				INSERT INTO users (id, login, avatar_url, created_at, updated_at)
				VALUES ('U_ana', 'ana', '', now(), now())
			`;
			let earlier = new Date("2026-01-02T03:04:05Z");
			let machine = (id: string, kind: "user" | "pool", fill: number) => ({
				id,
				user_id: kind === "user" ? "U_ana" : null,
				kind,
				label: id,
				repositories: sql.json([]),
				auto_run: false,
				token_hash: new Uint8Array(32).fill(fill),
				created_at: earlier,
				last_seen_at: earlier,
			});
			await sql`INSERT INTO machines ${
				sql({
					...machine("M_laptop", "user", 1),
					credential_ciphertext: new Uint8Array(40).fill(9),
					credential_revision: 1,
				})
			}`;
			await sql`INSERT INTO machines ${
				sql({ ...machine("M_old", "user", 2), revoked_at: earlier })
			}`;
			await sql`INSERT INTO machines ${sql(machine("M_pool", "pool", 3))}`;

			await migrate(sql);
			await verifyMigrations(sql);
			let rows = await sql<
				{
					id: string;
					revoked: Date | null;
					credential: Uint8Array | null;
					revision: string | null;
				}[]
			>`
				SELECT id, revoked_at AS revoked, credential_ciphertext AS credential,
					credential_revision AS revision
				FROM machines ORDER BY id
			`;
			expect(rows.map(row => ({ ...row, revoked: row.revoked !== null }))).toEqual([
				{ id: "M_laptop", revoked: true, credential: null, revision: null },
				{ id: "M_old", revoked: true, credential: null, revision: null },
				{ id: "M_pool", revoked: false, credential: null, revision: null },
			]);
			expect(rows.find(row => row.id === "M_old")!.revoked).toEqual(earlier);
		} finally {
			await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).simple();
			await sql.close();
		}
	});

	it("upgrades a database that recorded user navigation as migration 002 without rewriting history", async () => {
		let sql = new SQL(url, { max: 1 });
		let schema = `legacy_navigation_${crypto.randomUUID().replaceAll("-", "")}`;
		try {
			await sql.unsafe(`CREATE SCHEMA "${schema}"`).simple();
			await sql.unsafe(`SET search_path TO "${schema}"`).simple();
			let initial = await Bun.file(join(import.meta.dir, "migrations/001_initial.sql")).text();
			let navigation = await Bun.file(
				join(import.meta.dir, "migrations/003_user_navigation.sql"),
			).text();
			await sql.unsafe(initial).simple();
			await sql.unsafe(navigation).simple();
			await sql`
				CREATE TABLE chopin_migrations (
					id text PRIMARY KEY,
					checksum text NOT NULL,
					applied_at timestamptz NOT NULL DEFAULT now()
				)
			`;
			await sql`
				INSERT INTO chopin_migrations (id, checksum)
				VALUES
					('001_initial', ${digest(initial)}),
					('002_user_navigation', ${digest(navigation)})
			`;

			await migrate(sql);
			await verifyMigrations(sql);
			let rows = await sql<{ id: string }[]>`
				SELECT id FROM chopin_migrations ORDER BY id
			`;
			expect(rows.map(row => row.id)).toEqual([
				"001_initial",
				"002_document_slugs",
				"002_user_navigation",
				"004_background_jobs",
				"005_background_job_failures",
				"006_background_job_progress",
				"007_research_workspaces",
				"008_research_repository_listing",
				"009_navigation_revision",
				"010_document_archival",
				"011_document_descriptions",
				"012_child_channels",
				"013_research_child_publication",
				"014_inline_research",
				"015_planner_inline_reference",
				"016_persistent_sessions",
				"017_experiments",
				"017_unanswered_decisions",
				"018_plan_images",
				"019_investigation_children",
				"020_machines",
				"021_document_titles",
				"022_machine_choices",
				"023_machine_favorites",
				"024_document_versions",
				"025_document_version_summaries",
				"026_workflow_run_stages",
				"027_decision_answers",
				"028_machine_sharing",
				"029_planner_link_holds",
				"030_planner_credentials",
				"031_planner_deferred_turns",
				"032_mcp_sessions",
				"033_planner_hold_machine_owner",
				"034_planner_model_choices",
				"035_planner_model_name",
				"036_chat_attachments",
				"037_chat_threads",
				"038_plan_image_sizes",
				"039_plan_image_types",
				"040_chat_attachment_originals",
				"041_document_full_width",
				"042_chat_thread_notes",
				"043_chat_thread_seq",
				"044_ai_credentials",
				"045_ai_usage",
				"046_ai_placeholder_owner",
				"047_ai_subscriptions",
				"048_machine_databases",
				"049_mcp_invocations",
				"050_planner_catalogs",
				"051_machine_vm_problem",
				"052_planner_reset",
				"053_planner_catalogs_latest",
				"054_documents_created_from",
				"055_copilot_answers",
				"056_ai_placeholder_account",
				"057_machine_resources",
				"058_decision_inbox",
				"059_chat_queue",
				"060_repository_logins",
				"061_decision_history",
				"062_chat_entries",
				"063_planner_credential_requester",
				"064_pool_machines",
				"065_pool_operators",
				"066_capabilities_needs",
				"067_pool_choices",
				"068_pool_attestation_scaler",
				"069_pool_draining",
				"070_machine_token_rotation",
				"071_one_pool",
				"072_allowed_teams",
				"073_github_refusals",
				"074_pool_runners",
				"075_pool_size",
				"076_person_machines_revoked",
				"077_document_os_fixed",
				"078_oauth",
				"079_oauth_grant_acknowledged",
				"080_snapshot_pairing",
				"081_snapshot_generations",
				"082_github_revocations",
				"083_oauth_dpop",
				"084_snapshot_builders",
				"085_github_refusal_pending",
				"086_planner_system_instructions",
				"087_document_refs",
				"088_oauth_device_requests",
				"089_github_refusals_last",
				"090_held_logins",
				"091_investigation_claim",
				"092_planner_unsaved",
				"093_planner_system_instruction_tries",
				"094_snapshot_base_asks",
				"095_build_holds",
				"096_build_hold_options",
				"097_revocations_owed",
				"100_runner_lease_fencing",
				"103_document_version_authors",
				"109_signed_out_everywhere_pending",
				"110_sign_out_generation",
				"112_github_refusals_database_clock",
				"113_chat_queue_caller",
				"115_credential_forms",
				"117_channel_threads",
				"118_snapshot_base_guest",
				"119_builder_lease_too_large",
				"120_snapshot_collections",
				"126_ai_credential_binding",
				"127_snapshot_keys",
				"128_snapshot_memory",
				"129_snapshot_memory_write_keys",
				"130_snapshot_base_keys",
				"131_machine_deleted",
				"132_fork_copies",
				"133_pool_vm_scale_sets",
				"134_builder_lease_ended",
				"135_git_ref_generations",
			]);
			expect([
				...await sql<{ table: string | null }[]>`SELECT to_regclass('channel_slugs') AS table`,
			]).toEqual([{ table: "channel_slugs" }]);
			expect([
				...await sql<{ table: string | null }[]>`SELECT to_regclass('user_navigation') AS table`,
			]).toEqual([{ table: "user_navigation" }]);
			expect([
				...await sql<
					{ table: string | null }[]
				>`SELECT to_regclass('research_workspaces') AS table`,
			]).toEqual([{ table: "research_workspaces" }]);
		} finally {
			await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).simple();
			await sql.close();
		}
	});

	it("orders concurrent create and rename slug reservations without deadlocking", async () => {
		let storage = new PostgresStorage(url);
		try {
			await storage.migrate();
			let suffix = crypto.randomUUID();
			let now = new Date();
			let userId = `user-${suffix}`;
			let repositoryId = `repository-${suffix}`;
			await storage.users.put({ id: userId, login: "slug-race", avatarUrl: "", now });
			let existing = await storage.channels.create({
				id: `existing-${suffix}`,
				repositoryId,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: "Original title",
				createdBy: userId,
				now,
			});
			let results = await Promise.allSettled([
				storage.channels.rename({ id: existing.id, title: "Shared title", now }),
				storage.channels.create({
					id: `created-${suffix}`,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Shared title",
					createdBy: userId,
					now,
				}),
			]);
			expect(results.filter(result => result.status === "fulfilled")).toHaveLength(2);
			let channels = (await storage.channels.list(repositoryId, 10)).channels;
			expect(channels.map(channel => channel.slug).sort()).toEqual([
				"shared-title",
				"shared-title-2",
			]);
		} finally {
			await storage.close();
		}
	});

	it("fails closed when reading a pre-129 snapshot_memory row with NULL config_bytes and rejects non-positive values", async () => {
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let suffix = crypto.randomUUID();
			let now = new Date();
			let userId = `user-${suffix}`;
			let repositoryId = `repository-${suffix}`;
			await storage.users.put({ id: userId, login: "mem-null", avatarUrl: "", now });
			let channel = await storage.channels.create({
				id: `doc-${suffix}`,
				repositoryId,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: "Pre-129 memory",
				createdBy: userId,
				now,
			});
			let runner = machine(userId, {
				owner: { kind: "pool" },
				repositories: [],
				autoRun: false,
			});
			delete runner.credentials;
			await storage.machines.create(runner);
			let hex = (char: string) => char.repeat(64);
			await sql`
				INSERT INTO snapshot_generations (
					document, chain, generation, base_id, digest, turn_id, signer_key_id,
					signer_machine_id, attestation_fingerprint, snapshot_id, manifest_sha256, recorded_at
				) VALUES (
					${channel.id}, 'planner-0', 1, 'base-1', ${hex("1")}, 'turn-1', 'key-1',
					${runner.id}, ${hex("2")}, 'snap-1', ${hex("3")}, ${now}
				)
			`;
			await sql`
				INSERT INTO snapshot_memory (
					document, chain, generation, memory_digest, memory_bytes, state_digest, state_bytes,
					config_digest, attested_document, terminal, compatibility, reseeds, authority, key_version
				) VALUES (
					${channel.id}, 'planner-0', 1, ${hex("a")}, 1024, ${hex("b")}, 512,
					${hex("c")}, ${channel.id}, true, '{}'::jsonb, true, '{}'::jsonb, 1
				)
			`;
			let before = await storage.machines.snapshotGenerations(channel.id);
			expect(before?.generations).toHaveLength(1);
			expect(before?.generations[0]!.memory).toBeUndefined();
			await expect(sql`
				UPDATE snapshot_memory SET config_bytes = 0
				WHERE document = ${channel.id} AND chain = 'planner-0' AND generation = 1
			`).rejects.toThrow();
			await sql`
				UPDATE snapshot_memory SET config_bytes = 256
				WHERE document = ${channel.id} AND chain = 'planner-0' AND generation = 1
			`;
			let after = await storage.machines.snapshotGenerations(channel.id);
			expect(after?.generations[0]!.memory?.config).toEqual({ digest: hex("c"), bytes: 256 });
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("falls back from delta to checkpoint in catchUp when an older server pruned channel_updates <= through_sequence", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let sql = new SQL(url);
		try {
			let now = new Date("2026-06-01T10:00:00.000Z");
			let { channelId, lease } = await userAndChannel(storage);
			let sidecar = {
				version: 1,
				revision: 1,
				documentSeq: 1,
				openQuestions: [],
				questions: [],
				threads: [],
				transcript: [],
			};
			await storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: 0,
				operationId: crypto.randomUUID(),
				epoch: "ep-mixed",
				update: new Uint8Array([1, 2]),
				sidecar,
				events: [],
				now,
			});
			await storage.collaboration.checkpoint({
				channelId,
				lease,
				expectedRevision: 1,
				generation: crypto.randomUUID(),
				revision: 1,
				throughSequence: 1,
				epoch: "ep-mixed",
				source: "# One\n",
				sourceHash: "sha256:one",
				document: new Uint8Array([1, 2]),
				sidecar,
				createdAt: now,
			});
			let cursor = { revision: 1, sequence: 1, epoch: "ep-mixed", throughSequence: 1 };

			// Commit update 2 and checkpoint through 2 (new server retains update 2).
			await storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: 1,
				operationId: crypto.randomUUID(),
				epoch: "ep-mixed",
				update: new Uint8Array([3, 4]),
				sidecar: { ...sidecar, revision: 2, documentSeq: 2 },
				events: [],
				now,
			});
			await storage.collaboration.checkpoint({
				channelId,
				lease,
				expectedRevision: 2,
				generation: crypto.randomUUID(),
				revision: 2,
				throughSequence: 2,
				epoch: "ep-mixed",
				source: "# Two\n",
				sourceHash: "sha256:two",
				document: new Uint8Array([1, 2, 3, 4]),
				sidecar: { ...sidecar, revision: 2, documentSeq: 2 },
				createdAt: now,
			});
			// Commit update 3 after checkpoint 2.
			await storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: 2,
				operationId: crypto.randomUUID(),
				epoch: "ep-mixed",
				update: new Uint8Array([5, 6]),
				sidecar: { ...sidecar, revision: 3, documentSeq: 3 },
				events: [],
				now,
			});

			// With retained updates intact, catchUp takes delta with [2, 3].
			let withRetention = await storage.collaboration.catchUp(channelId, cursor, now);
			expect(withRetention.kind).toBe("delta");
			if (withRetention.kind === "delta") {
				expect(withRetention.updates.map(item => item.sequence)).toEqual([2, 3]);
			}

			// Simulate an older server that pruned everything <= through_sequence (<= 2).
			await sql`DELETE FROM channel_updates WHERE channel_id = ${channelId} AND sequence <= 2`;
			let afterOldPrune = await storage.collaboration.catchUp(channelId, cursor, now);
			expect(afterOldPrune.kind).toBe("checkpoint");
			if (afterOldPrune.kind === "checkpoint") {
				expect(afterOldPrune.snapshot.throughSequence).toBe(2);
				expect(afterOldPrune.updates.map(item => item.sequence)).toEqual([3]);
			}
		} finally {
			await sql.close();
			await storage.close();
		}
	});
} else {
	describe("postgres storage", () => {
		it.skip("needs TEST_DATABASE_URL", () => {});
	});
}
