import { afterAll, describe, expect, it } from "bun:test";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { SQL } from "bun";
import * as Y from "yjs";

import { PostgresStorage } from "./adapter";
import { migrate } from "./migrations";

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

run("PostgresStorage.collaboration.catchUp single-round-trip collapse", () => {
	let closers: Array<() => Promise<void>> = [];
	afterAll(async () => {
		for (let close of closers) await close().catch(() => {});
	});

	async function freshStorage() {
		let dbName = `catchup_rtt_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
		let admin = new SQL(BASE_URL!);
		await admin.unsafe(`CREATE DATABASE ${dbName}`);
		let own = new URL(BASE_URL!);
		own.pathname = `/${dbName}`;
		let dbUrl = own.toString();
		let direct = new SQL(dbUrl);
		await migrate(direct);
		let proxy = await startWireCounter(dbUrl);
		let storage = new PostgresStorage(proxy.url, { connections: 1 });
		closers.push(async () => {
			await storage.close();
			await direct.close();
			await proxy.close();
			await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
			await admin.close();
		});
		return { storage, proxy, direct };
	}

	it("executes missing, unchanged, delta (with threads, transcript delta, prefix check, agent session), and checkpoint in 1 wire round trip with exact parity", async () => {
		let { storage, proxy, direct } = await freshStorage();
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
			await storage.collaboration.catchUp("warmup-missing", {
				revision: 1,
				sequence: 1,
				epoch,
				throughSequence: 1,
			}, now),
		).toEqual({ kind: "missing" });

		// 1. Missing channel -> 1 round trip.
		proxy.reset();
		let missing = await storage.collaboration.catchUp("does-not-exist", {
			revision: 1,
			sequence: 1,
			epoch,
			throughSequence: 1,
		}, now);
		expect(missing).toEqual({ kind: "missing" });
		expect(proxy.roundTrips()).toBe(1);

		// 2. Unchanged channel -> 1 round trip (with active agent owner).
		let initialEntries = await storage.collaboration.transcriptEntries(channel.id, init.revision);
		expect(initialEntries).toBeDefined();
		let initialDigests = new Map(
			initialEntries!.map(row => [row.id, { ord: row.ord, digest: row.digest }]),
		);
		let cursor1 = {
			revision: init.revision,
			sequence: init.sequence,
			epoch,
			throughSequence: init.sequence,
			transcriptDigests: initialDigests,
		};
		proxy.reset();
		let unchanged = await storage.collaboration.catchUp(channel.id, cursor1, now);
		expect(unchanged.kind).toBe("unchanged");
		if (unchanged.kind === "unchanged") {
			expect(unchanged.agent?.ownerSessionId).toBe("sess-live");
			expect(unchanged.agent?.status).toBe("ready");
			expect(unchanged.hasChatQueue).toBe(false);
		}
		expect(proxy.roundTrips()).toBe(1);

		// 3. Delta catchUp: add Yjs edit, mutate entry1, keep __proto__, add m3, update thread,
		// advance checkpoint (so through > cursor.sequence and prefix check runs!), and enqueue chat!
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
		// Checkpoint at c2.sequence so through > cursor1.sequence while journal retains <= cursor1.sequence + 1.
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
			// Only m1 (changed) and m3 (added) transfer their entry JSON; __proto__ was unchanged!
			expect(delta.transcriptDelta?.changed.map(r => r.id)).toEqual(["m1", "m3"]);
			expect(delta.transcriptDelta?.changed[0]!.entry).toEqual(entry1Updated);
			expect(delta.transcriptDelta?.changed[1]!.entry).toEqual(entry3);
			expect(delta.transcriptDelta?.changed[0]!.digest).not.toBe(
				initialDigests.get("m1")!.digest,
			);
			expect(delta.agent?.ownerSessionId).toBe("sess-live");
		}

		// Expired agent owner session is downgraded to unavailable in the same 1 RTT.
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

		// 4. Prune channel_updates <= through_sequence so catchUp must take the `checkpoint` branch -> still 1 RTT!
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

		// 5. Epoch mismatch still falls back cleanly to `full`.
		let fullRes = await storage.collaboration.catchUp(
			channel.id,
			{
				...cursor1,
				epoch: "wrong-epoch",
			},
			now,
			true,
		);
		expect(fullRes.kind).toBe("full");
		if (fullRes.kind === "full") {
			expect(fullRes.hasChatQueue).toBe(true);
			expect(fullRes.loaded.channel.id).toBe(channel.id);
		}

		// 6. Empty transcriptDigests Map returns all rows as changed; undefined omits transcriptDelta.
		proxy.reset();
		let emptyMapRes = await storage.collaboration.catchUp(
			channel.id,
			{
				revision: c2.revision,
				sequence: c2.sequence,
				epoch,
				throughSequence: c2.sequence,
				transcriptDigests: new Map(),
			},
			now,
			false,
		);
		expect(proxy.roundTrips()).toBe(1);
		expect(emptyMapRes.kind).toBe("delta");
		if (emptyMapRes.kind === "delta") {
			expect(emptyMapRes.transcriptDelta?.orderedIds).toEqual(["m1", "__proto__", "m3"]);
			expect(emptyMapRes.transcriptDelta?.changed.map(r => r.id)).toEqual([
				"m1",
				"__proto__",
				"m3",
			]);
		}

		proxy.reset();
		let noDigestsRes = await storage.collaboration.catchUp(
			channel.id,
			{
				revision: c2.revision,
				sequence: c2.sequence,
				epoch,
				throughSequence: c2.sequence,
			},
			now,
			false,
		);
		expect(proxy.roundTrips()).toBe(1);
		expect(noDigestsRes.kind).toBe("delta");
		if (noDigestsRes.kind === "delta") {
			expect(noDigestsRes.transcriptDelta).toBeUndefined();
		}

		// 7. Legacy channel_state.sidecar = null falls back cleanly to `full` (which loads checkpoint sidecar).
		await direct`UPDATE channel_state SET sidecar_core = NULL, transcript_revision = NULL, sidecar = 'null'::jsonb WHERE channel_id = ${channel.id}`;
		let nullSidecarRes = await storage.collaboration.catchUp(
			channel.id,
			{
				revision: c2.revision,
				sequence: c2.sequence,
				epoch,
				throughSequence: c2.sequence,
			},
			now,
			true,
		);
		expect(nullSidecarRes.kind).toBe("full");
		if (nullSidecarRes.kind === "full") {
			expect(nullSidecarRes.loaded.snapshot?.sidecar).not.toBeNull();
		}

		// 8. Missing channel_state row on a changed document still fails closed as corrupt.
		await direct`DELETE FROM channel_state WHERE channel_id = ${channel.id}`;
		await expect(
			storage.collaboration.catchUp(
				channel.id,
				{
					revision: c2.revision,
					sequence: c2.sequence,
					epoch,
					throughSequence: c2.sequence,
				},
				now,
				false,
			),
		).rejects.toMatchObject({ failure: "corrupt" });
	});
});
