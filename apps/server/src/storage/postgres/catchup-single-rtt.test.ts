import { afterAll, describe, expect, it } from "bun:test";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { SQL } from "bun";
import * as Y from "yjs";

import { PostgresStorage } from "./adapter";
import { readTranscriptDelta } from "./chat-entries";
import { migrate } from "./migrations";
import { readThreads } from "./thread-rows";

import type {
	AgentState,
	CatchUpResult,
	ChannelSnapshot,
	ChannelUpdate,
	JsonValue,
	PreReadCursor,
	TranscriptDelta,
} from "../model";

const BASE_URL = process.env.TEST_DATABASE_URL;
const run = BASE_URL ? describe : describe.skip;

/**
 * Counts PostgreSQL frontend wire round trips (`Q` Simple Query and `S` Sync messages) passing
 * through a transparent loopback TCP proxy in front of PostgreSQL.
 */
async function startWireCounter(targetUrl: string): Promise<{
	url: string;
	reset(): void;
	roundTrips(): number;
	close(): Promise<void>;
}> {
	let parsed = new URL(targetUrl);
	let host = parsed.hostname;
	let port = Number(parsed.port || 5432);
	let count = 0;
	let sockets = new Set<Socket>();

	let server: Server = createServer(client => {
		sockets.add(client);
		let upstream = createConnection({ host, port });
		sockets.add(upstream);
		// Parse PostgreSQL v3 frontend messages: after the initial StartupMessage (no type byte),
		// each message is 1-byte type + 4-byte int32 length (including the 4 length bytes).
		let started = false;
		let buf = Buffer.alloc(0);
		client.on("data", (chunk: Buffer) => {
			upstream.write(chunk);
			buf = Buffer.concat([buf, chunk]);
			while (buf.length > 0) {
				if (!started) {
					if (buf.length < 8) break;
					let len = buf.readInt32BE(0);
					let code = buf.readInt32BE(4);
					if (buf.length < len) break;
					buf = buf.subarray(len);
					// SSLRequest (80877103) is followed by another StartupMessage; actual startup has 196608.
					if (code === 196608) started = true;
					continue;
				}
				if (buf.length < 5) break;
				let type = buf[0]!;
				let len = buf.readInt32BE(1);
				if (buf.length < 1 + len) break;
				// 0x51 = 'Q' (Simple Query), 0x53 = 'S' (Extended Query Sync)
				if (type === 0x51 || type === 0x53) count++;
				buf = buf.subarray(1 + len);
			}
		});
		upstream.on("data", chunk => client.write(chunk));
		let done = () => {
			client.destroy();
			upstream.destroy();
			sockets.delete(client);
			sockets.delete(upstream);
		};
		client.on("error", done);
		upstream.on("error", done);
		client.on("close", done);
		upstream.on("close", done);
	});

	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	let addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("proxy listen failed");
	let proxied = new URL(targetUrl);
	proxied.hostname = "127.0.0.1";
	proxied.port = String(addr.port);
	proxied.searchParams.set("sslmode", "disable");
	return {
		url: proxied.toString(),
		reset() {
			count = 0;
		},
		roundTrips() {
			return count;
		},
		async close() {
			for (let s of sockets) s.destroy();
			await new Promise<void>(resolve => server.close(() => resolve()));
		},
	};
}

function mulberry32(seed: number) {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function checkSafeNonNegativeInt(value: string | number, field: string): number {
	let parsed = typeof value === "number" ? value : Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0) {
		throw Object.assign(new Error(`storage returned an invalid ${field}`), {
			failure: "corrupt",
		});
	}
	return parsed;
}

run("PostgresStorage.collaboration.catchUp single-round-trip collapse", () => {
	let closers: Array<() => Promise<void>> = [];
	afterAll(async () => {
		for (let close of closers) await close().catch(() => {});
	});

	async function freshStorage(options?: {
		catchUpAggregateMaxBytes?: number;
		catchUpAggregateMaxRows?: number;
	}) {
		let dbName = `catchup_rtt_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
		let admin = new SQL(BASE_URL!);
		await admin.unsafe(`CREATE DATABASE ${dbName}`);
		let own = new URL(BASE_URL!);
		own.pathname = `/${dbName}`;
		let dbUrl = own.toString();
		let direct = new SQL(dbUrl);
		await migrate(direct);
		let proxy = await startWireCounter(dbUrl);
		let storage = new PostgresStorage(proxy.url, { connections: 1, ...options });
		closers.push(async () => {
			await storage.close();
			await direct.close();
			await proxy.close();
			await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
			await admin.close();
		});
		return { storage, proxy, direct, dbUrl };
	}

	/** Reference pre-#1842 multi-query REPEATABLE READ READ ONLY catch-up for differential testing. */
	async function referenceCatchUp(
		direct: SQL,
		storage: PostgresStorage,
		channelId: string,
		cursor: PreReadCursor,
		now: Date,
		includeChatQueue: boolean,
	): Promise<CatchUpResult> {
		let fullFallback = async (hasChatQueue: boolean): Promise<CatchUpResult> => {
			let loaded = await storage.collaboration.load(channelId, now, true);
			if (!loaded) return { kind: "missing" };
			return { kind: "full", loaded, hasChatQueue };
		};
		let result = await direct.begin(
			"isolation level repeatable read read only",
			async transaction => {
				let [chRow] = await transaction<{
					id: string;
					revision: string | number;
					nextSequence: string | number;
					hasChatQueue: boolean;
				}[]>`
					SELECT id, revision, next_sequence AS "nextSequence",
						CASE WHEN ${includeChatQueue}
							THEN (EXISTS (SELECT 1 FROM chat_queue WHERE channel_id = channels.id)
								OR EXISTS (SELECT 1 FROM chat_queue_kept WHERE channel_id = channels.id))
							ELSE false
						END AS "hasChatQueue"
					FROM channels WHERE id = ${channelId}
				`;
				if (!chRow) return { kind: "missing" as const };
				let hasChatQueue = includeChatQueue && Boolean(chRow.hasChatQueue);
				let nextSequence = checkSafeNonNegativeInt(chRow.nextSequence, "channel sequence");
				if (nextSequence < 1) {
					throw Object.assign(new Error("invalid sequence"), { failure: "corrupt" });
				}
				let latestSequence = nextSequence - 1;
				let currentRevision = checkSafeNonNegativeInt(chRow.revision, "channel revision");

				let [snapMeta] = await transaction<{
					generation: string;
					revision: string | number;
					throughSequence: string | number;
					epoch: string;
				}[]>`
					SELECT generation, revision, through_sequence AS "throughSequence", epoch
					FROM channel_snapshots WHERE channel_id = ${channelId}
				`;
				let [agentRow] = await transaction<{
					channelId: string;
					ownerSessionId: string | null;
					generation: string | number;
					summary: string;
					transcriptCursor: string | number;
					status: "ready" | "unavailable";
					updatedAt: Date | string;
				}[]>`
					SELECT channel_id AS "channelId", owner_session_id AS "ownerSessionId",
						generation, summary, transcript_cursor AS "transcriptCursor",
						status, updated_at AS "updatedAt"
					FROM agent_state WHERE channel_id = ${channelId}
				`;
				let storedAgent: AgentState | undefined;
				if (agentRow) {
					let currentAgent: AgentState = {
						channelId: agentRow.channelId,
						ownerSessionId: agentRow.ownerSessionId ?? undefined,
						generation: Number(agentRow.generation),
						summary: agentRow.summary,
						transcriptCursor: Number(agentRow.transcriptCursor),
						status: agentRow.status,
						updatedAt: new Date(agentRow.updatedAt),
					};
					if (currentAgent.ownerSessionId) {
						let [active] = await transaction<{ id: string }[]>`
							SELECT id FROM web_sessions
							WHERE id = ${currentAgent.ownerSessionId} AND expires_at > ${now}
						`;
						if (!active) {
							currentAgent = {
								...currentAgent,
								ownerSessionId: undefined,
								status: "unavailable",
							};
						}
					}
					storedAgent = currentAgent;
				}

				if (
					!snapMeta || snapMeta.epoch !== cursor.epoch
					|| latestSequence < cursor.sequence || currentRevision < cursor.revision
				) {
					return { kind: "need_full" as const, hasChatQueue };
				}
				let through = checkSafeNonNegativeInt(snapMeta.throughSequence, "snapshot sequence");
				let storedChannel = (await storage.channels.get(channelId))!;
				if (currentRevision === cursor.revision && latestSequence === cursor.sequence) {
					return {
						kind: "unchanged" as const,
						channel: storedChannel,
						latestSequence,
						throughSequence: through,
						agent: storedAgent,
						hasChatQueue,
					};
				}
				let [stateRow] = await transaction<{
					core: unknown;
					revision: string | number | null;
					threads: string | number | null;
					plan: string | number | null;
					seq: string | number | null;
				}[]>`
					SELECT sidecar_core AS core, transcript_revision AS revision,
						threads_revision AS threads, plan_revision AS plan, document_seq AS seq
					FROM channel_state WHERE channel_id = ${channelId}
				`;
				if (!stateRow) {
					throw Object.assign(new Error("missing channel_state"), { failure: "corrupt" });
				}
				let transcriptRows = stateRow.core !== null && stateRow.revision !== null
					&& checkSafeNonNegativeInt(stateRow.revision, "transcript revision") === currentRevision;
				let sidecar: JsonValue;
				if (transcriptRows) {
					sidecar = typeof stateRow.core === "string"
						? JSON.parse(stateRow.core)
						: structuredClone(stateRow.core);
				} else {
					let [legacy] = await transaction<{ sidecar: unknown }[]>`
						SELECT sidecar FROM channel_state WHERE channel_id = ${channelId}
					`;
					sidecar = typeof legacy!.sidecar === "string"
						? JSON.parse(legacy!.sidecar)
						: structuredClone(legacy!.sidecar);
				}
				let threadsCurrent = stateRow.threads !== null && stateRow.plan !== null
					&& stateRow.seq !== null
					&& checkSafeNonNegativeInt(stateRow.threads, "threads revision") === currentRevision
					&& !!sidecar && typeof sidecar === "object" && !Array.isArray(sidecar);
				if (threadsCurrent) {
					sidecar = {
						...sidecar as Record<string, JsonValue>,
						threads: await readThreads(transaction, channelId),
						revision: checkSafeNonNegativeInt(stateRow.plan!, "plan revision"),
						documentSeq: checkSafeNonNegativeInt(stateRow.seq!, "document sequence"),
					};
				}
				if (sidecar === null) return { kind: "need_full" as const, hasChatQueue };

				let transcriptDelta: TranscriptDelta | undefined;
				if (transcriptRows && cursor.transcriptDigests) {
					transcriptDelta = await readTranscriptDelta(
						transaction,
						channelId,
						cursor.transcriptDigests,
					);
				}
				let canDelta = through <= cursor.sequence;
				if (!canDelta) {
					let [prefix] = await transaction<{ ok: number }[]>`
						SELECT 1 AS ok FROM channel_updates
						WHERE channel_id = ${channelId} AND sequence <= ${cursor.sequence + 1}
						LIMIT 1
					`;
					canDelta = !!prefix;
				}
				if (canDelta) {
					let rows = await transaction<{
						channelId: string;
						sequence: string | number;
						revision: string | number;
						epoch: string;
						update: Uint8Array;
					}[]>`
						SELECT channel_id AS "channelId", sequence, revision, epoch, update
						FROM channel_updates
						WHERE channel_id = ${channelId} AND sequence > ${cursor.sequence}
						ORDER BY sequence ASC
					`;
					let updates: ChannelUpdate[] = rows.map(r => ({
						channelId: r.channelId,
						sequence: Number(r.sequence),
						revision: Number(r.revision),
						epoch: r.epoch,
						update: new Uint8Array(r.update),
					}));
					return {
						kind: "delta" as const,
						channel: storedChannel,
						latestSequence,
						throughSequence: through,
						updates,
						sidecar,
						...(transcriptRows ? { transcriptRows: true as const } : {}),
						...(threadsCurrent ? { threadsCurrent: true as const } : {}),
						...(transcriptDelta ? { transcriptDelta } : {}),
						agent: storedAgent,
						hasChatQueue,
					};
				}
				let [snapRow] = await transaction<{
					channelId: string;
					generation: string;
					revision: string | number;
					throughSequence: string | number;
					epoch: string;
					source: string;
					sourceHash: string;
					document: Uint8Array;
					createdAt: Date | string;
				}[]>`
					SELECT channel_id AS "channelId", generation, revision,
						through_sequence AS "throughSequence", epoch, source,
						source_hash AS "sourceHash", document, created_at AS "createdAt"
					FROM channel_snapshots WHERE channel_id = ${channelId}
				`;
				if (!snapRow) return { kind: "need_full" as const, hasChatQueue };
				let snap: ChannelSnapshot = {
					channelId: snapRow.channelId,
					generation: snapRow.generation,
					revision: Number(snapRow.revision),
					throughSequence: Number(snapRow.throughSequence),
					epoch: snapRow.epoch,
					source: snapRow.source,
					sourceHash: snapRow.sourceHash,
					document: new Uint8Array(snapRow.document),
					sidecar: null,
					createdAt: new Date(snapRow.createdAt),
				};
				let rows = await transaction<{
					channelId: string;
					sequence: string | number;
					revision: string | number;
					epoch: string;
					update: Uint8Array;
				}[]>`
					SELECT channel_id AS "channelId", sequence, revision, epoch, update
					FROM channel_updates
					WHERE channel_id = ${channelId} AND sequence > ${through}
					ORDER BY sequence ASC
				`;
				let updates: ChannelUpdate[] = rows.map(r => ({
					channelId: r.channelId,
					sequence: Number(r.sequence),
					revision: Number(r.revision),
					epoch: r.epoch,
					update: new Uint8Array(r.update),
				}));
				return {
					kind: "checkpoint" as const,
					channel: storedChannel,
					latestSequence,
					snapshot: snap,
					updates,
					sidecar,
					...(transcriptRows ? { transcriptRows: true as const } : {}),
					...(threadsCurrent ? { threadsCurrent: true as const } : {}),
					...(transcriptDelta ? { transcriptDelta } : {}),
					agent: storedAgent,
					hasChatQueue,
				};
			},
		);
		if (result.kind === "need_full") return fullFallback(result.hasChatQueue);
		return result;
	}

	it("executes missing, unchanged, delta, and checkpoint in 1 wire round trip, enforces aggregate bounds and invalid revision markers, and ignores unmatchable cursor digest keys", async () => {
		let { storage, proxy, direct, dbUrl } = await freshStorage();
		let now = new Date("2026-12-07T12:00:00.000Z");
		let lease = await storage.leases.acquire("chopin:writer", "owner-1", 30_000);
		expect(lease).toBeDefined();
		let user = await storage.users.put({
			id: "u1",
			login: "mona",
			avatarUrl: "https://example.test/mona.png",
			now,
		});
		await storage.sessions.create({
			id: "sess-live",
			userId: user.id,
			createdAt: now,
			expiresAt: new Date(now.getTime() + 60_000),
		});
		let channel = await storage.channels.create({
			id: "doc-rtt-1",
			repositoryId: "repo-1",
			repositoryOwner: "org",
			repositoryName: "repo",
			title: "RTT Doc",
			createdBy: user.id,
			now,
		});
		let epoch = "ep-1";
		let doc = new Y.Doc();
		doc.getText("t").insert(0, "hello");
		let snapBytes = Y.encodeStateAsUpdate(doc);
		let entry1 = { id: "m1", text: "first", seq: 1 };
		let entryProto = { id: "__proto__", text: "proto-key", seq: 2 };
		let thread1 = { id: "th1", resolved: false, notes: [{ id: "n1", text: "note 1" }] };
		let baseSidecar = {
			documentSeq: 1,
			revision: 1,
			transcriptSeq: 2,
			transcript: [entry1, entryProto],
			threads: [thread1],
		};
		let init = await storage.collaboration.replace({
			channelId: channel.id,
			expectedRevision: 0,
			operationId: "op-init",
			generation: "g0",
			epoch,
			source: "# RTT Doc\n\nhello\n",
			sourceHash: "h0",
			document: snapBytes,
			sidecar: baseSidecar,
			now,
			lease: lease!,
		});
		expect(init.revision).toBe(1);
		await storage.collaboration.checkpoint({
			channelId: channel.id,
			expectedRevision: init.revision,
			generation: "g1",
			revision: init.revision,
			throughSequence: init.sequence,
			epoch,
			source: "# RTT Doc\n\nhello\n",
			sourceHash: "h0",
			document: snapBytes,
			sidecar: baseSidecar,
			createdAt: now,
			lease: lease!,
		});
		await storage.channels.claimAgentOwner(channel.id, "sess-live", now);

		// Warm the single connection's prepared statement cache before counting steady-state RTTs.
		expect(
			await storage.collaboration.catchUp(
				"warmup-missing",
				{ revision: 1, sequence: 1, epoch, throughSequence: 1 },
				now,
			),
		).toEqual({ kind: "missing" });

		// 1. Missing channel -> 1 round trip.
		proxy.reset();
		expect(
			await storage.collaboration.catchUp(
				"does-not-exist",
				{ revision: 1, sequence: 1, epoch, throughSequence: 1 },
				now,
			),
		).toEqual({ kind: "missing" });
		expect(proxy.roundTrips()).toBe(1);

		// 2. Unchanged channel -> 1 round trip (with active agent owner).
		let initialEntries = await storage.collaboration.transcriptEntries(channel.id, init.revision);
		expect(initialEntries).toBeDefined();
		let initialDigests = new Map(
			initialEntries!.map(row => [row.id, { ord: row.ord, digest: row.digest }]),
		);
		// Add unmatchable cursor keys (NUL and lone surrogate) that must be ignored rather than rejected.
		initialDigests.set("bad\u0000key", { ord: 99, digest: "d1" });
		initialDigests.set("bad\uD800key", { ord: 100, digest: "d2" });
		initialDigests.set("bad-digest", { ord: 101, digest: "val\u0000x" });
		let cursor1: PreReadCursor = {
			revision: init.revision,
			sequence: init.sequence,
			epoch,
			throughSequence: init.sequence,
			transcriptDigests: initialDigests,
		};
		proxy.reset();
		let unchanged = await storage.collaboration.catchUp(channel.id, cursor1, now);
		expect(proxy.roundTrips()).toBe(1);
		expect(unchanged.kind).toBe("unchanged");
		if (unchanged.kind === "unchanged") {
			expect(unchanged.agent?.ownerSessionId).toBe("sess-live");
			expect(unchanged.agent?.status).toBe("ready");
			expect(unchanged.hasChatQueue).toBe(false);
		}

		// 3. Delta catchUp: NUL/lone-surrogate strings, __proto__ unchanged, prefix check, chat_queue.
		let v1 = Y.encodeStateVector(doc);
		doc.getText("t").insert(5, " world");
		let upd1 = Y.encodeStateAsUpdate(doc, v1);
		let entry1Updated = { id: "m1", text: "first-edited\u0000\uD800", seq: 1 };
		let entry3 = { id: "m3", text: "third", seq: 3 };
		let thread1Updated = {
			id: "th1",
			resolved: true,
			notes: [{ id: "n1", text: "note 1\u0000\uD800" }],
		};
		let nextSidecar = {
			documentSeq: 2,
			revision: 2,
			transcriptSeq: 3,
			transcript: [entry1Updated, entryProto, entry3],
			threads: [thread1Updated],
		};
		let c2 = await storage.collaboration.commit({
			channelId: channel.id,
			expectedRevision: init.revision,
			operationId: "op-2",
			epoch,
			update: upd1,
			sidecar: nextSidecar,
			events: [],
			now,
			lease: lease!,
		});
		let cp2DocBytes = Y.encodeStateAsUpdate(doc);
		await storage.collaboration.checkpoint({
			channelId: channel.id,
			expectedRevision: c2.revision,
			generation: "g2",
			revision: c2.revision,
			throughSequence: c2.sequence,
			epoch,
			source: "# RTT Doc\n\nhello world\n",
			sourceHash: "h1",
			document: cp2DocBytes,
			sidecar: nextSidecar,
			createdAt: now,
			lease: lease!,
		});
		await storage.chatQueue.put(lease!, {
			channelId: channel.id,
			thread: "",
			entryId: "req-1",
			userId: user.id,
			handle: user.login,
			createdAt: now,
		});

		proxy.reset();
		let delta = await storage.collaboration.catchUp(channel.id, cursor1, now, true);
		expect(proxy.roundTrips()).toBe(1);
		expect(delta.kind).toBe("delta");
		if (delta.kind === "delta") {
			expect(delta.hasChatQueue).toBe(true);
			expect(delta.updates).toHaveLength(1);
			expect(Buffer.from(delta.updates[0]!.update)).toEqual(Buffer.from(upd1));
			expect(delta.threadsCurrent).toBe(true);
			expect((delta.sidecar as { threads?: unknown }).threads).toEqual([thread1Updated]);
			expect(delta.transcriptRows).toBe(true);
			expect(delta.transcriptDelta?.orderedIds).toEqual(["m1", "__proto__", "m3"]);
			expect(delta.transcriptDelta?.changed.map(r => r.id)).toEqual(["m1", "m3"]);
			expect(delta.transcriptDelta?.changed[0]!.entry).toEqual(entry1Updated);
			expect(delta.transcriptDelta?.changed[1]!.entry).toEqual(entry3);
			expect(delta.agent?.ownerSessionId).toBe("sess-live");
		}

		// 4. Aggregate bounds — BOTH sides tested:
		// Under bound (above): 1 wire RTT. Over byte bound or row bound: falls back to row-wise
		// (> 1 wire RTT) and returns the exact complete untruncated delta.
		let byteBounded = new PostgresStorage(proxy.url, {
			connections: 1,
			catchUpAggregateMaxBytes: 32,
		});
		let rowBounded = new PostgresStorage(proxy.url, {
			connections: 1,
			catchUpAggregateMaxRows: 1,
		});
		try {
			proxy.reset();
			let overBytes = await byteBounded.collaboration.catchUp(channel.id, cursor1, now, true);
			expect(proxy.roundTrips()).toBeGreaterThan(2);
			expect(overBytes).toEqual(delta);

			proxy.reset();
			let overRows = await rowBounded.collaboration.catchUp(channel.id, cursor1, now, true);
			expect(proxy.roundTrips()).toBeGreaterThan(2);
			expect(overRows).toEqual(delta);
		} finally {
			await byteBounded.close();
			await rowBounded.close();
		}

		// 5. Expired agent owner session is downgraded to unavailable in the same 1 RTT.
		let afterExpiry = new Date(now.getTime() + 120_000);
		proxy.reset();
		let expired = await storage.collaboration.catchUp(channel.id, cursor1, afterExpiry, false);
		expect(proxy.roundTrips()).toBe(1);
		expect(expired.kind).toBe("delta");
		if (expired.kind === "delta") {
			expect(expired.hasChatQueue).toBe(false);
			expect(expired.agent?.ownerSessionId).toBeUndefined();
			expect(expired.agent?.status).toBe("unavailable");
		}

		// 6. Prune channel_updates <= through_sequence -> `checkpoint` branch in 1 RTT (and over-bound fallback matches).
		await direct`DELETE FROM channel_updates WHERE channel_id = ${channel.id} AND sequence <= ${c2.sequence}`;
		let v2 = Y.encodeStateVector(doc);
		doc.getText("t").insert(11, "!");
		let upd2 = Y.encodeStateAsUpdate(doc, v2);
		let c3 = await storage.collaboration.commit({
			channelId: channel.id,
			expectedRevision: c2.revision,
			operationId: "op-3",
			epoch,
			update: upd2,
			sidecar: { ...nextSidecar, documentSeq: 3, revision: 3 },
			events: [],
			now,
			lease: lease!,
		});
		proxy.reset();
		let cpRes = await storage.collaboration.catchUp(channel.id, cursor1, now, true);
		expect(proxy.roundTrips()).toBe(1);
		expect(cpRes.kind).toBe("checkpoint");
		if (cpRes.kind === "checkpoint") {
			expect(cpRes.latestSequence).toBe(c3.sequence);
			expect(cpRes.snapshot.throughSequence).toBe(c2.sequence);
			expect(cpRes.snapshot.source).toBe("# RTT Doc\n\nhello world\n");
			expect(Buffer.from(cpRes.snapshot.document)).toEqual(Buffer.from(cp2DocBytes));
			expect(cpRes.updates).toHaveLength(1);
			expect(Buffer.from(cpRes.updates[0]!.update)).toEqual(Buffer.from(upd2));
			expect(cpRes.hasChatQueue).toBe(true);
		}
		let cpBounded = new PostgresStorage(dbUrl, {
			connections: 1,
			catchUpAggregateMaxBytes: 32,
		});
		try {
			expect(await cpBounded.collaboration.catchUp(channel.id, cursor1, now, true)).toEqual(cpRes);
		} finally {
			await cpBounded.close();
		}

		// 7. Invalid row revision markers (`transcript_revision = -1` and `threads_revision = 2^53`)
		// MUST fail closed as `corrupt`, matching pre-#1842 `#readSidecarInTx`.
		await direct`UPDATE channel_state SET transcript_revision = -1 WHERE channel_id = ${channel.id}`;
		await expect(
			storage.collaboration.catchUp(channel.id, cursor1, now, false),
		).rejects.toMatchObject({ failure: "corrupt" });
		await direct`UPDATE channel_state SET transcript_revision = ${c3.revision}, threads_revision = 9007199254740992 WHERE channel_id = ${channel.id}`;
		await expect(
			storage.collaboration.catchUp(channel.id, cursor1, now, false),
		).rejects.toMatchObject({ failure: "corrupt" });
		await direct`UPDATE channel_state SET threads_revision = ${c3.revision} WHERE channel_id = ${channel.id}`;

		// 8. Legacy channel_state.sidecar = null falls back cleanly to `full`, and missing state throws corrupt.
		await direct`UPDATE channel_state SET sidecar_core = NULL, transcript_revision = NULL, sidecar = 'null'::jsonb WHERE channel_id = ${channel.id}`;
		let nullSidecarRes = await storage.collaboration.catchUp(
			channel.id,
			{ revision: c2.revision, sequence: c2.sequence, epoch, throughSequence: c2.sequence },
			now,
			true,
		);
		expect(nullSidecarRes.kind).toBe("full");
		if (nullSidecarRes.kind === "full") {
			expect(nullSidecarRes.loaded.snapshot?.sidecar).not.toBeNull();
		}
		await direct`DELETE FROM channel_state WHERE channel_id = ${channel.id}`;
		await expect(
			storage.collaboration.catchUp(
				channel.id,
				{ revision: c2.revision, sequence: c2.sequence, epoch, throughSequence: c2.sequence },
				now,
				false,
			),
		).rejects.toMatchObject({ failure: "corrupt" });
	});

	it(
		"matches the multi-query REPEATABLE READ reference path field-by-field across 31 seeded randomized histories (incl. invalid markers, oversized histories, and bad cursor keys)",
		async () => {
			let { storage, direct, dbUrl } = await freshStorage();
			// Tight-budget instance exercising the oversized row-wise fallback on real randomized documents.
			let tightStorage = new PostgresStorage(dbUrl, {
				connections: 1,
				catchUpAggregateMaxBytes: 256,
				catchUpAggregateMaxRows: 3,
			});
			closers.push(() => tightStorage.close());

			let baseNow = new Date("2026-12-07T14:00:00.000Z");
			let lease = (await storage.leases.acquire("chopin:writer", "diff-owner", 120_000))!;
			let user = await storage.users.put({
				id: "u-diff",
				login: "diffbot",
				avatarUrl: "https://example.test/diffbot.png",
				now: baseNow,
			});
			await storage.sessions.create({
				id: "sess-diff-live",
				userId: user.id,
				createdAt: baseNow,
				expiresAt: new Date(baseNow.getTime() + 600_000),
			});
			await storage.sessions.create({
				id: "sess-diff-exp",
				userId: user.id,
				createdAt: baseNow,
				expiresAt: new Date(baseNow.getTime() + 50_000),
			});

			let trickyKeys = ["__proto__", "constructor", "toString", "m-α", "m-0", "m-1", "m-2"];
			let trickyStrings = [
				"plain",
				"nul\u0000mid",
				"surrogate\uD800lone",
				"quotes\"'\\n",
				"emoji🚀✨",
			];

			// Of seeds 1 to 300, these 31 reach each branch below (every injected fault, deletion, archive, queue and
			// agent state, each step count, a document with no snapshot, both storages and both check times) at least
			// 4 times, or as often as all 300 do.
			let seeds = [
				6,
				8,
				10,
				13,
				15,
				20,
				26,
				30,
				35,
				40,
				75,
				87,
				90,
				101,
				104,
				120,
				125,
				130,
				135,
				150,
				160,
				180,
				190,
				200,
				205,
				215,
				230,
				240,
				260,
				270,
				280,
			];
			for (let seed of seeds) {
				let rng = mulberry32(seed);
				let pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;
				let chance = (p: number) => rng() < p;

				let channelId = `diff-doc-${seed}`;
				let now = new Date(baseNow.getTime() + seed * 10);
				await storage.channels.create({
					id: channelId,
					repositoryId: "repo-diff",
					repositoryOwner: "org",
					repositoryName: "repo",
					title: `Doc ${seed}`,
					createdBy: user.id,
					now,
				});

				let rev = 0;
				let seq = 0;
				let epoch = `ep-${seed}-0`;
				let through = 0;
				let hasSnapshot = false;
				let entries: Array<{ id: string; text: string; seq: number }> = [];
				let threads: Array<{ id: string; resolved: boolean; note: string }> = [];
				let savedCursors: PreReadCursor[] = [];

				let makeSidecar = (r: number, s: number): JsonValue => ({
					documentSeq: s,
					revision: r,
					transcriptSeq: entries.length,
					transcript: entries.map(e => ({ ...e })),
					threads: threads.map(t => ({ ...t })),
				});

				let recordCursor = async () => {
					let digests: PreReadCursor["transcriptDigests"];
					if (chance(0.75) && rev > 0) {
						let rows = await storage.collaboration.transcriptEntries(channelId, rev);
						if (rows) {
							let m = new Map(rows.map(r => [r.id, { ord: r.ord, digest: r.digest }]));
							if (chance(0.25)) m.set("ghost-id", { ord: 99, digest: "deadbeef" });
							if (chance(0.25)) m.set("bad\u0000key", { ord: 100, digest: "x" });
							if (chance(0.25)) m.set("bad\uD800key", { ord: 101, digest: "y" });
							digests = m;
						}
					} else if (chance(0.5)) {
						digests = new Map();
					}
					savedCursors.push({
						revision: rev,
						sequence: seq,
						epoch,
						throughSequence: through,
						...(digests ? { transcriptDigests: digests } : {}),
					});
				};

				let steps = 1 + Math.floor(rng() * 5);
				for (let step = 0; step < steps; step++) {
					if (chance(0.65)) {
						let id = pick(trickyKeys);
						let text = pick(trickyStrings);
						let existing = entries.findIndex(e => e.id === id);
						if (existing >= 0) {
							if (chance(0.35)) entries.splice(existing, 1);
							else entries[existing] = { id, text: `${text}-${step}`, seq: step + 1 };
						} else {
							entries.push({ id, text, seq: step + 1 });
						}
					}
					if (chance(0.55)) {
						let tid = `th-${Math.floor(rng() * 4)}`;
						let idx = threads.findIndex(t => t.id === tid);
						let val = { id: tid, resolved: chance(0.5), note: pick(trickyStrings) };
						if (idx >= 0) {
							if (chance(0.3)) threads.splice(idx, 1);
							else threads[idx] = val;
						} else {
							threads.push(val);
						}
					}

					if (step === 0 && chance(0.85)) {
						let res = await storage.collaboration.replace({
							channelId,
							expectedRevision: rev,
							operationId: `op-${seed}-${step}`,
							generation: `g-${seed}-${step}`,
							epoch,
							source: `# Doc ${seed}\nstep ${step}\n`,
							sourceHash: `h-${seed}-${step}`,
							document: new Uint8Array([seed & 0xff, step + 1]),
							sidecar: makeSidecar(rev + 1, seq + 1),
							now,
							lease,
						});
						rev = res.revision;
						seq = res.sequence;
						through = res.sequence;
						hasSnapshot = true;
					} else if (chance(0.15) && hasSnapshot) {
						epoch = `ep-${seed}-${step + 1}`;
						let res = await storage.collaboration.replace({
							channelId,
							expectedRevision: rev,
							operationId: `op-${seed}-${step}`,
							generation: `g-${seed}-${step}`,
							epoch,
							source: `# Doc ${seed}\nre-epoch ${step}\n`,
							sourceHash: `h-${seed}-${step}`,
							document: new Uint8Array([seed & 0xff, step + 10]),
							sidecar: makeSidecar(rev + 1, seq + 1),
							now,
							lease,
						});
						rev = res.revision;
						seq = res.sequence;
						through = res.sequence;
					} else {
						let res = await storage.collaboration.commit({
							channelId,
							expectedRevision: rev,
							operationId: `op-${seed}-${step}`,
							epoch,
							update: new Uint8Array([seed & 0xff, step + 1, rev & 0xff]),
							sidecar: makeSidecar(rev + 1, seq + 1),
							events: [],
							now,
							lease,
						});
						rev = res.revision;
						seq = res.sequence;
						if (chance(0.55)) {
							await storage.collaboration.checkpoint({
								channelId,
								expectedRevision: rev,
								generation: `cp-${seed}-${step}`,
								revision: rev,
								throughSequence: seq,
								epoch,
								source: `# Doc ${seed}\ncp ${step}\n`,
								sourceHash: `hcp-${seed}-${step}`,
								document: new Uint8Array([seed & 0xff, seq & 0xff]),
								sidecar: makeSidecar(rev, seq),
								createdAt: now,
								lease,
							});
							through = seq;
							hasSnapshot = true;
						}
					}
					if (chance(0.6) || step === 0) await recordCursor();
				}

				if (hasSnapshot && through > 0 && chance(0.35)) {
					await direct`DELETE FROM channel_updates WHERE channel_id = ${channelId} AND sequence <= ${through}`;
				}
				let agentRoll = rng();
				if (agentRoll < 0.3) {
					await storage.channels.claimAgentOwner(channelId, "sess-diff-live", now);
				} else if (agentRoll < 0.55) {
					await storage.channels.claimAgentOwner(channelId, "sess-diff-exp", now);
				}
				let queueRoll = rng();
				if (queueRoll < 0.25) {
					await storage.chatQueue.put(lease, {
						channelId,
						thread: "",
						entryId: `q-${seed}`,
						userId: user.id,
						handle: user.login,
						createdAt: now,
					});
				} else if (queueRoll < 0.45) {
					await storage.chatQueue.put(lease, {
						channelId,
						thread: "",
						entryId: `qk-${seed}`,
						userId: user.id,
						handle: user.login,
						createdAt: now,
						caller: { asked: "c1", generation: 1, grant: "g1" },
					});
				}

				// Seeded fault/edge injections: legacy sidecars, invalid revision markers, archive/delete.
				let faultRoll = rng();
				if (hasSnapshot && faultRoll < 0.08) {
					await direct`UPDATE channel_state SET sidecar_core = NULL, transcript_revision = NULL, threads_revision = NULL WHERE channel_id = ${channelId}`;
				} else if (hasSnapshot && faultRoll < 0.14) {
					await direct`UPDATE channel_state SET sidecar_core = NULL, transcript_revision = NULL, sidecar = 'null'::jsonb WHERE channel_id = ${channelId}`;
				} else if (hasSnapshot && faultRoll < 0.19) {
					await direct`UPDATE channel_state SET transcript_revision = -1 WHERE channel_id = ${channelId}`;
				} else if (hasSnapshot && faultRoll < 0.24) {
					await direct`UPDATE channel_state SET threads_revision = 9007199254740992 WHERE channel_id = ${channelId}`;
				}
				if (chance(0.08)) {
					await storage.channels.archive({ id: channelId, now, lease });
				}
				if (chance(0.05)) {
					await storage.channels.delete({ id: channelId, lease });
				}

				let cursorsToTest: PreReadCursor[] = [
					...savedCursors,
					{ revision: rev, sequence: seq, epoch, throughSequence: through },
					{ revision: rev, sequence: through, epoch, throughSequence: through },
					{ revision: rev + 1, sequence: seq + 1, epoch, throughSequence: through },
					{ revision: rev, sequence: seq, epoch: "wrong-epoch", throughSequence: through },
				];
				let checkAt = chance(0.5) ? now : new Date(baseNow.getTime() + 1_000_000);
				let includeQ = chance(0.6);
				// Exercise both the 1-RTT bounded fast path and the tight-budget row-wise fallback.
				let target = seed % 5 === 0 ? tightStorage : storage;

				for (let ci = 0; ci < cursorsToTest.length; ci++) {
					let cursor = cursorsToTest[ci]!;
					let actualOutcome:
						| { ok: true; value: CatchUpResult }
						| { ok: false; failure: unknown };
					let expectedOutcome:
						| { ok: true; value: CatchUpResult }
						| { ok: false; failure: unknown };
					try {
						actualOutcome = {
							ok: true,
							value: await target.collaboration.catchUp(channelId, cursor, checkAt, includeQ),
						};
					} catch (err) {
						actualOutcome = {
							ok: false,
							failure: (err as { failure?: unknown })?.failure ?? String(err),
						};
					}
					try {
						expectedOutcome = {
							ok: true,
							value: await referenceCatchUp(direct, storage, channelId, cursor, checkAt, includeQ),
						};
					} catch (err) {
						expectedOutcome = {
							ok: false,
							failure: (err as { failure?: unknown })?.failure ?? String(err),
						};
					}
					expect(
						actualOutcome,
						`seed=${seed} tight=${target === tightStorage} cursorIndex=${ci} cursor=${
							JSON.stringify(cursor)
						}`,
					).toEqual(expectedOutcome);
				}
			}
		},
		60_000,
	);

	it("enforces strict pre-bind input and worst-case escaped output bounds on both sides of the threshold", async () => {
		let { storage, proxy, direct } = await freshStorage();
		let now = new Date("2026-12-07T15:00:00.000Z");
		let lease = (await storage.leases.acquire("chopin:writer", "bound-owner", 60_000))!;
		let user = await storage.users.put({
			id: "u-bound",
			login: "boundbot",
			avatarUrl: "https://example.test/boundbot.png",
			now,
		});
		let channel = await storage.channels.create({
			id: "doc-bound-thresholds",
			repositoryId: "repo-bound",
			repositoryOwner: "org",
			repositoryName: "repo",
			title: "Bounds Doc",
			createdBy: user.id,
			now,
		});

		let epoch = "ep-bound-1";
		let baseSidecar = {
			documentSeq: 1,
			revision: 1,
			transcriptSeq: 1,
			transcript: [{ id: "m1", text: "init", seq: 1 }],
			threads: [{ id: "t1", note: "init" }],
		};
		let init = await storage.collaboration.replace({
			channelId: channel.id,
			expectedRevision: 0,
			operationId: "op-b1",
			generation: "gb1",
			epoch,
			source: "# Bounds\n",
			sourceHash: "hb1",
			document: new Uint8Array([1, 2, 3]),
			sidecar: baseSidecar,
			now,
			lease,
		});
		let baseEntries = (await storage.collaboration.transcriptEntries(channel.id, init.revision))!;
		let smallDigests = new Map(
			baseEntries.map(row => [row.id, { ord: row.ord, digest: row.digest }]),
		);

		// Commit escape-heavy strings (ASCII control chars, quotes, backslashes, lone surrogates)
		// plus a 240-byte binary update whose PostgreSQL base64 output includes multiple `\n` breaks.
		let escapeHeavy = "\x01\x02\x03\x04\x05\x1f\"'\\lone\uD800".repeat(25);
		let multiLineBinaryUpdate = new Uint8Array(240);
		for (let i = 0; i < multiLineBinaryUpdate.length; i++) multiLineBinaryUpdate[i] = i & 0xff;
		let nextSidecar = {
			documentSeq: 2,
			revision: 2,
			transcriptSeq: 2,
			transcript: [
				{ id: "m1", text: "init", seq: 1 },
				{ id: "m2", text: escapeHeavy, seq: 2 },
			],
			threads: [{ id: "t1", note: escapeHeavy }],
		};
		await storage.collaboration.commit({
			channelId: channel.id,
			expectedRevision: init.revision,
			operationId: "op-b2",
			epoch,
			update: multiLineBinaryUpdate,
			sidecar: nextSidecar,
			events: [],
			now,
			lease,
		});

		let smallCursor: PreReadCursor = {
			revision: init.revision,
			sequence: init.sequence,
			epoch,
			throughSequence: init.sequence,
			transcriptDigests: smallDigests,
		};
		let reference = await referenceCatchUp(direct, storage, channel.id, smallCursor, now, false);
		expect(reference.kind).toBe("delta");

		// Measure both raw stored lengths and the strict worst-case escaped output bound.
		let [sizes] = await direct<{ rawBytes: string; strictBound: string }[]>`
			SELECT
				(
					coalesce((SELECT SUM(octet_length(record)::bigint) FROM channel_threads WHERE channel_id = ${channel.id}), 0)
					+ coalesce((SELECT SUM(octet_length(id)::bigint + octet_length(digest)::bigint + octet_length(entry)::bigint) FROM chat_entries WHERE channel_id = ${channel.id}), 0)
					+ coalesce((SELECT SUM(octet_length(update)::bigint) FROM channel_updates WHERE channel_id = ${channel.id} AND sequence > ${init.sequence}), 0)
				) AS "rawBytes",
				(
					6
					+ coalesce((SELECT SUM(octet_length(record)::bigint * 6 + 8) FROM channel_threads WHERE channel_id = ${channel.id}), 0)
					+ coalesce((
						SELECT SUM(
							(octet_length(id)::bigint + octet_length(digest)::bigint) * 6
							+ CASE WHEN id = 'm1' THEN 0 ELSE octet_length(entry)::bigint * 6 END
							+ 80
						)
						FROM chat_entries WHERE channel_id = ${channel.id}
					), 0)
					+ coalesce((
						SELECT SUM(
							(octet_length(channel_id)::bigint + octet_length(epoch)::bigint) * 6
							+ (((octet_length(update)::bigint + 2) / 3) * 4)
							+ ((((octet_length(update)::bigint + 2) / 3) * 4) / 76) * 2
							+ 140
						)
						FROM channel_updates WHERE channel_id = ${channel.id} AND sequence > ${init.sequence}
					), 0)
				) AS "strictBound"
		`;
		let rawBytes = Number(sizes!.rawBytes);
		let strictBound = Number(sizes!.strictBound);
		expect(strictBound).toBeGreaterThan(rawBytes * 3);

		// 1. Escape-heavy output: just OVER strict bound (still well above raw bytes!) falls back
		// row-wise (> 2 RTTs) with identical output; just AT/UNDER strict bound stays 1 RTT.
		let justOverOutput = new PostgresStorage(proxy.url, {
			connections: 1,
			catchUpAggregateMaxBytes: strictBound - 1,
		});
		let justUnderOutput = new PostgresStorage(proxy.url, {
			connections: 1,
			catchUpAggregateMaxBytes: strictBound,
		});
		try {
			// Warm prepared statement on justUnderOutput before measuring exact RTT.
			await justUnderOutput.collaboration.catchUp(
				"warmup-bound",
				{ revision: 1, sequence: 1, epoch, throughSequence: 1 },
				now,
				false,
			);

			proxy.reset();
			let fallbackRes = await justOverOutput.collaboration.catchUp(
				channel.id,
				smallCursor,
				now,
				false,
			);
			expect(proxy.roundTrips()).toBeGreaterThan(2);
			expect(fallbackRes).toEqual(reference);

			proxy.reset();
			let fastRes = await justUnderOutput.collaboration.catchUp(
				channel.id,
				smallCursor,
				now,
				false,
			);
			expect(proxy.roundTrips()).toBe(1);
			expect(fastRes).toEqual(reference);
		} finally {
			await justOverOutput.close();
			await justUnderOutput.close();
		}

		// 2. Oversized input cursor digest map where the stored output easily fits in budget:
		// 2a. Over input count (`size > maxRows`) skips the CTE and uses complete row-wise read.
		// 2b. Over pre-bind input byte bound (`worstInputBytes > maxBytes`) skips the CTE too.
		let generousOutputBudget = strictBound + 512;
		let inputCountLimited = new PostgresStorage(proxy.url, {
			connections: 1,
			catchUpAggregateMaxRows: 5,
			catchUpAggregateMaxBytes: generousOutputBudget,
		});
		let inputBytesLimited = new PostgresStorage(proxy.url, {
			connections: 1,
			catchUpAggregateMaxRows: 100,
			catchUpAggregateMaxBytes: generousOutputBudget,
		});
		try {
			await inputCountLimited.collaboration.catchUp(
				"warmup-input-count",
				{ revision: 1, sequence: 1, epoch, throughSequence: 1 },
				now,
				false,
			);
			await inputBytesLimited.collaboration.catchUp(
				"warmup-input-bytes",
				{ revision: 1, sequence: 1, epoch, throughSequence: 1 },
				now,
				false,
			);

			// Confirm the stored output itself fits in 1 RTT with the small cursor under both limits.
			proxy.reset();
			expect(
				await inputCountLimited.collaboration.catchUp(channel.id, smallCursor, now, false),
			).toEqual(reference);
			expect(proxy.roundTrips()).toBe(1);

			proxy.reset();
			expect(
				await inputBytesLimited.collaboration.catchUp(channel.id, smallCursor, now, false),
			).toEqual(reference);
			expect(proxy.roundTrips()).toBe(1);

			// 2a. Oversized cursor by count (6 entries > maxRows 5), stored output only has 4 rows.
			let manyDigests = new Map(smallDigests);
			for (let i = 0; i < 5; i++) {
				manyDigests.set(`stale-${i}`, { ord: 10 + i, digest: `d-${i}` });
			}
			let overCountCursor: PreReadCursor = { ...smallCursor, transcriptDigests: manyDigests };
			proxy.reset();
			let overCountRes = await inputCountLimited.collaboration.catchUp(
				channel.id,
				overCountCursor,
				now,
				false,
			);
			expect(proxy.roundTrips()).toBeGreaterThan(2);
			expect(overCountRes).toEqual(reference);
			expect(overCountCursor.transcriptDigests?.size).toBe(6);

			// 2b. Oversized cursor by encoded bytes (only 2 entries, long stale key exceeds budget),
			// while stored output easily fits within `generousOutputBudget`.
			let wideDigests = new Map(smallDigests);
			wideDigests.set("stale-" + "x".repeat(Math.ceil(generousOutputBudget / 6) + 16), {
				ord: 99,
				digest: "d-wide",
			});
			let overInputBytesCursor: PreReadCursor = {
				...smallCursor,
				transcriptDigests: wideDigests,
			};
			proxy.reset();
			let overInputBytesRes = await inputBytesLimited.collaboration.catchUp(
				channel.id,
				overInputBytesCursor,
				now,
				false,
			);
			expect(proxy.roundTrips()).toBeGreaterThan(2);
			expect(overInputBytesRes).toEqual(reference);
			expect(overInputBytesCursor.transcriptDigests?.size).toBe(2);
		} finally {
			await inputCountLimited.close();
			await inputBytesLimited.close();
		}
	});
});
