import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
} from "@chopin/protocol/connector";
import { $createTextNode, $getRoot, $isParagraphNode } from "lexical";
import * as Y from "yjs";
import { Machines } from "../../auth/machines";
import * as Chat from "../../chat/service";
import { CONNECTOR_PROTOCOLS } from "../../experiments/routes";
import { runnerKey } from "../../experiments/runner-key";
import * as Edit from "../../plan/edit";
import * as Room from "../../plan/room";
import * as Service from "../../plan/service";
import { MICROVMS } from "../../testing/microvms";
import { ChannelArchived, StorageError, WriterLeaseLost } from "../errors";
import { PostgresStorage } from "./adapter";

import type { Subprocess } from "bun";
import type { Server } from "bun";
import type { Socket, SocketData } from "../../wire";

let database = process.env.TEST_DATABASE_URL;
let running: Subprocess[] = [];
let client = mkdtempSync(join(tmpdir(), "chopin-archived-notice-client-"));
writeFileSync(join(client, "index.html"), "<!doctype html><title>Chopin</title>");
mkdirSync(join(client, "assets"));
writeFileSync(join(client, "assets", "app-abcd1234.js"), "export {};");

const SESSION_KEY_HEX = "22".repeat(32);
const APP_ORIGIN = "http://127.0.0.1:9071";

let preloadDir = mkdtempSync(join(tmpdir(), "chopin-archived-notice-preload-"));
let fakeGitHubPreload = join(preloadDir, "fake-github.ts");
writeFileSync(
	fakeGitHubPreload,
	`let orig = globalThis.fetch;
globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
	let url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	if (url === "https://api.github.com/user" && process.env.TEST_OPERATOR_USER_ID) {
		return Promise.resolve(
			new Response(
				JSON.stringify({
					id: 1,
					node_id: process.env.TEST_OPERATOR_USER_ID,
					login: "mona",
					avatar_url: "",
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
	}
	return orig(input, init);
}) as typeof fetch;
`,
);

afterAll(() => {
	rmSync(client, { recursive: true, force: true });
	rmSync(preloadDir, { recursive: true, force: true });
});

afterEach(async () => {
	for (let child of running) child.kill();
	await Promise.all(running.map(child => child.exited));
	running = [];
});

let anyPort = join(import.meta.dir, "../../testing/listen-on-any-port.ts");

function spawnServer(extra: Record<string, string> = {}): Subprocess {
	let child = Bun.spawn([
		"bun",
		"--preload",
		anyPort,
		"--preload",
		fakeGitHubPreload,
		join(import.meta.dir, "../../main.ts"),
	], {
		env: {
			...process.env,
			AGENT: "on",
			HARNESS: "remote",
			JEV_API_KEY: "synthetic-test-key",
			APP_ORIGIN,
			CLIENT_DIR: client,
			DATABASE_URL: database!,
			GITHUB_APP_SLUG: "chopin-test",
			GITHUB_APP_CLIENT_ID: "client-id",
			GITHUB_APP_CLIENT_SECRET: "client-secret",
			GITHUB_ALLOWED_USERS: "mona",
			GITHUB_ALLOWED_ORGANIZATIONS: "",
			GITHUB_ALLOWED_TEAMS: "",
			CHOPIN_OPERATORS: "mona",
			HANDOVER_UNREADY_MS: "0",
			PORT: "9071",
			SESSION_ENCRYPTION_KEY: SESSION_KEY_HEX,
			SERVER_HOST: "127.0.0.1",
			STORAGE_DRIVER: "postgres",
			...extra,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	running.push(child);
	return child;
}

async function waitForOutput(
	stream: ReadableStream<Uint8Array>,
	until: string,
	sink: { text: string },
): Promise<void> {
	let reader = stream.getReader();
	let decoder = new TextDecoder();
	try {
		while (!sink.text.includes(until)) {
			let next = await reader.read();
			if (next.done) throw new Error(`stream ended before ${until}:\n${sink.text}`);
			sink.text += decoder.decode(next.value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

function drainStream(stream: ReadableStream<Uint8Array>, sink: { text: string }): Promise<void> {
	return (async () => {
		let reader = stream.getReader();
		let decoder = new TextDecoder();
		try {
			while (true) {
				let next = await reader.read();
				if (next.done) break;
				sink.text += decoder.decode(next.value, { stream: true });
			}
		} catch {
		} finally {
			reader.releaseLock();
		}
	})();
}

function listenedOn(output: string): number {
	let port = Number(output.match(/^test listening on (\d+)\n/m)?.[1]);
	if (!port) throw new Error(`no port printed:\n${output}`);
	return port;
}

async function waitReady(port: number): Promise<void> {
	for (let deadline = Date.now() + 15_000; Date.now() < deadline;) {
		try {
			let res = await fetch(`http://127.0.0.1:${port}/api/health/ready`);
			if (res.status === 200) return;
		} catch {}
		await Bun.sleep(50);
	}
	throw new Error(`server on :${port} never became ready`);
}

if (database) {
	describe("PG17 archived-document runner notices never step the writer down", () => {
		it(
			"keeps the server writer and ready when a paired pool runner triggers unconfirmed-dropped for an archived document (runner revoke and operator revoke)",
			async () => {
				let storage = new PostgresStorage(database);
				await storage.migrate();
				let now = new Date();
				let key = new Uint8Array(Buffer.from(SESSION_KEY_HEX, "hex"));
				let userId = `user-${crypto.randomUUID()}`;
				let archivedChannelId = crypto.randomUUID();
				let archivedChannelIdB = crypto.randomUUID();
				let openChannelId = crypto.randomUUID();
				let repositoryId = `repo-${crypto.randomUUID()}`;

				await storage.users.put({ id: userId, login: "mona", avatarUrl: "", now });
				await storage.channels.create({
					id: archivedChannelId,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Archived canary doc A",
					createdBy: userId,
					now,
				});
				await storage.channels.create({
					id: archivedChannelIdB,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Archived canary doc B",
					createdBy: userId,
					now,
				});
				await storage.channels.create({
					id: openChannelId,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Open sibling doc",
					createdBy: userId,
					now,
				});

				let setupLease = await storage.leases.acquire("chopin:writer", crypto.randomUUID(), 30_000);
				if (!setupLease) throw new Error("could not acquire setup lease");
				let runnerA!: Awaited<ReturnType<Machines["pairPool"]>>;
				let runnerB!: Awaited<ReturnType<Machines["pairPool"]>>;
				let archivedRevisionBefore = 0;
				let archivedRevisionBeforeB = 0;
				try {
					let machineManager = new Machines(storage, () => now, { key });
					runnerA = await machineManager.pairPool(
						`pool-canary-a-${crypto.randomUUID().slice(0, 8)}`,
						undefined,
						undefined,
						false,
						["os:linux", "size:8", "image:1"],
					);
					runnerB = await machineManager.pairPool(
						`pool-canary-b-${crypto.randomUUID().slice(0, 8)}`,
						undefined,
						undefined,
						false,
						["os:linux", "size:8", "image:1"],
					);
					expect(
						await storage.machines.lease(
							setupLease,
							runnerA.machine.id,
							{ key: runnerKey(archivedChannelId, userId), document: archivedChannelId, userId },
							now,
						),
					).toBe(true);
					expect(
						await storage.machines.plannerRecord(setupLease, runnerA.machine.id, {
							plannerTurn: 1,
							plannerSaved: false,
						}, undefined),
					).toBe(true);
					expect(
						await storage.machines.lease(
							setupLease,
							runnerB.machine.id,
							{ key: runnerKey(archivedChannelIdB, userId), document: archivedChannelIdB, userId },
							now,
						),
					).toBe(true);
					expect(
						await storage.machines.plannerRecord(setupLease, runnerB.machine.id, {
							plannerTurn: 1,
							plannerSaved: false,
						}, undefined),
					).toBe(true);

					// Archive both documents while their pool runners still hold leases pointing at them.
					let archived = await storage.channels.archive({
						id: archivedChannelId,
						now,
						lease: setupLease,
					});
					archivedRevisionBefore = archived.channel.revision;
					let archivedB = await storage.channels.archive({
						id: archivedChannelIdB,
						now,
						lease: setupLease,
					});
					archivedRevisionBeforeB = archivedB.channel.revision;
				} finally {
					await storage.leases.release(setupLease);
				}

				let stdoutSink = { text: "" };
				let stderrSink = { text: "" };
				let child = spawnServer({ TEST_OPERATOR_USER_ID: userId });
				let stderrDraining = drainStream(child.stderr as ReadableStream<Uint8Array>, stderrSink);
				await waitForOutput(child.stdout as ReadableStream<Uint8Array>, "chopin http", stdoutSink);
				let stdoutDraining = drainStream(child.stdout as ReadableStream<Uint8Array>, stdoutSink);
				let port = listenedOn(stdoutSink.text);
				await waitReady(port);

				let origin = `http://127.0.0.1:${port}`;
				let leaseBefore = await storage.leases.peek("chopin:writer");
				expect(leaseBefore?.lease.owner).toBeDefined();

				// Open a connector connection for Runner A first so readPoolRunners() has loaded both
				// leased runners into memory (matching a live pool machine on production).
				let connectA = await fetch(`${origin}/api/connector/connections`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${runnerA.token}`,
						"content-type": "application/json",
						[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
						[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,size:8,image:1",
						...MICROVMS,
					},
					body: JSON.stringify({ label: runnerA.machine.label, checkouts: [] }),
				});
				let connectAText = await connectA.text();
				expect(connectA.status, connectAText).toBe(200);
				// Trigger wait_for_work so readPoolRunners() loads runnerA and runnerB before revocation.
				let { token: connTokenA } = JSON.parse(connectAText) as { token: string };
				let pollA = await fetch(`${origin}/connector/mcp`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${connTokenA}`,
						"content-type": "application/json",
						[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: {
							name: "wait_for_work",
							arguments: { planners: [archivedChannelId] },
						},
					}),
				});
				expect(pollA.status).toBe(200);

				// 1. Runner A self-revokes via POST /api/connector/machine/revoke -> gone -> stop ->
				//    notice=unconfirmed-dropped for archivedChannelId -> plannerNotice -> announceBuildNotice.
				let selfRevoke = await fetch(`${origin}/api/connector/machine/revoke`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${runnerA.token}`,
						[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
					},
				});
				expect(selfRevoke.status).toBe(200);
				expect(await selfRevoke.json()).toEqual({ revoked: true });
				await Bun.sleep(500);
				expect(stderrSink.text).not.toContain("plan persistence failed");
				expect(child.exitCode, `stderr=${stderrSink.text}\nstdout=${stdoutSink.text}`).toBeNull();

				// 2. Operator revokes Runner B via POST /api/pool/machines/:id/revoke -> gone -> stop ->
				//    notice=unconfirmed-dropped for archivedChannelIdB -> plannerNotice -> announceBuildNotice.
				let opRevoke = await fetch(`${origin}/api/pool/machines/${runnerB.machine.id}/revoke`, {
					method: "POST",
					headers: {
						authorization: "Bearer gho_operator",
						origin: APP_ORIGIN,
						"content-type": "application/json",
					},
					body: JSON.stringify({}),
				});
				let opRevokeText = await opRevoke.text();
				expect(opRevoke.status, `opRevoke=${opRevokeText} stderr=${stderrSink.text}`).toBe(200);

				// Give the asynchronous plannerNotice / announceBuildNotice path time to settle.
				await Bun.sleep(500);

				// Server must still be running, holding the SAME writer lease, and answering /api/health/ready 200.
				expect(child.exitCode).toBeNull();
				let readyRes = await fetch(`${origin}/api/health/ready`);
				expect(readyRes.status).toBe(200);
				let leaseAfter = await storage.leases.peek("chopin:writer");
				expect(leaseAfter?.lease.owner).toBe(leaseBefore?.lease.owner);
				expect(stderrSink.text).not.toContain("plan persistence failed");
				expect(stdoutSink.text).toContain(`for archived document ${archivedChannelId}`);
				expect(stdoutSink.text).toContain(`for archived document ${archivedChannelIdB}`);

				// Runner A gets clean refusal (401 machine-revoked) on a follow-up connector call.
				let followUp = await fetch(`${origin}/api/connector/machine`, {
					headers: {
						authorization: `Bearer ${runnerA.token}`,
						[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
					},
				});
				expect(followUp.status).toBe(401);
				expect(await followUp.json()).toMatchObject({ error: "machine-revoked" });

				// Both archived docs stayed archived with unchanged revisions and zero notices written.
				for (
					let [docId, expectedRev] of [
						[archivedChannelId, archivedRevisionBefore],
						[archivedChannelIdB, archivedRevisionBeforeB],
					] as const
				) {
					let archivedNow = await storage.channels.get(docId);
					expect(archivedNow?.archivedAt).toBeInstanceOf(Date);
					expect(archivedNow?.revision).toBe(expectedRev);
					let archivedStored = await storage.collaboration.load(docId, new Date());
					let archivedSidecar = JSON.stringify(archivedStored?.sidecar ?? {});
					expect(archivedSidecar).not.toContain("couldn't confirm");
				}

				// Open sibling doc still accepts writes cleanly on the same writer.
				let noticeRes = await fetch(`${origin}/api/pool/notices`, {
					method: "POST",
					headers: {
						authorization: "Bearer gho_operator",
						origin: APP_ORIGIN,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						id: "canary-check",
						text: "Writer still healthy.",
						documents: [archivedChannelId, openChannelId],
					}),
				});
				expect(noticeRes.status).toBe(200);
				expect(await noticeRes.json()).toEqual({
					documents: {
						[archivedChannelId]: "skipped",
						[openChannelId]: "posted",
					},
				});

				child.kill("SIGTERM");
				expect(await child.exited).toBe(0);
				await Promise.all([stdoutDraining, stderrDraining]);
				await storage.close();
			},
			60_000,
		);

		it("does not invoke backend.fatal on archived or deleted channels, but still invokes fatal on WriterLeaseLost and revision conflicts", async () => {
			let storage = new PostgresStorage(database);
			await storage.migrate();
			let now = new Date();
			let userId = `user-${crypto.randomUUID()}`;
			let archivedId = crypto.randomUUID();
			let deletedId = crypto.randomUUID();
			let divergedId = crypto.randomUUID();
			let repositoryId = `repo-${crypto.randomUUID()}`;

			await storage.users.put({ id: userId, login: "mona", avatarUrl: "", now });
			for (
				let [id, title] of [
					[archivedId, "Archived doc"],
					[deletedId, "Deleted doc"],
					[divergedId, "Diverged doc"],
				] as const
			) {
				await storage.channels.create({
					id,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title,
					createdBy: userId,
					now,
				});
			}

			let lease = await storage.leases.acquire("chopin:writer", crypto.randomUUID(), 30_000);
			if (!lease) throw new Error("could not acquire lease");
			let fatalErrors: unknown[] = [];
			let backend: Service.Backend = {
				storage,
				lease: () => lease,
				fatal: err => fatalErrors.push(err),
			};
			let server = { publish: () => 0 } as unknown as Server<SocketData>;

			// 1. Archived channel commit -> rejects with conflict StorageError, zero fatal calls, chat rolled back.
			await storage.channels.archive({ id: archivedId, now, lease });
			let archivedPlan = await Service.open(archivedId, backend, server);
			try {
				let err: unknown;
				try {
					await Chat.noticeOnce(
						{ chat: archivedPlan.chat, plan: archivedPlan, server, room: archivedId },
						"notice-archived",
						"Should be refused without stepping down",
					);
				} catch (caught) {
					err = caught;
				}
				expect(err).toBeInstanceOf(StorageError);
				expect((err as StorageError).failure).toBe("conflict");
				expect(fatalErrors).toEqual([]);
				expect(archivedPlan.chat.entries.find(e => e.id === "notice-archived")).toBeUndefined();
			} finally {
				await Service.close(archivedPlan);
			}
			expect(fatalErrors).toEqual([]);

			// 2. Deleted channel commit + close -> rejects with missing StorageError, zero fatal calls.
			let deletedPlan = await Service.open(deletedId, backend, server);
			await storage.channels.delete({ id: deletedId, lease });
			try {
				let err: unknown;
				try {
					await Chat.noticeOnce(
						{ chat: deletedPlan.chat, plan: deletedPlan, server, room: deletedId },
						"notice-deleted",
						"Should be refused without stepping down",
					);
				} catch (caught) {
					err = caught;
				}
				expect(err).toBeInstanceOf(StorageError);
				expect((err as StorageError).failure).toBe("missing");
				expect(fatalErrors).toEqual([]);
			} finally {
				await Service.close(deletedPlan);
			}
			expect(fatalErrors).toEqual([]);

			// 3. Revision divergence (another writer bumped revision) -> MUST still call backend.fatal!
			let divergedPlan = await Service.open(divergedId, backend, server);
			try {
				await storage.collaboration.commit({
					channelId: divergedId,
					lease,
					expectedRevision: divergedPlan.persistence.revision,
					operationId: `external:${crypto.randomUUID()}`,
					epoch: divergedPlan.document.epoch,
					sidecar: { external: true },
					openCards: [],
					events: [],
					now,
				});
				let err: unknown;
				try {
					await Chat.noticeOnce(
						{ chat: divergedPlan.chat, plan: divergedPlan, server, room: divergedId },
						"notice-diverged",
						"Must escalate revision conflict",
					);
				} catch (caught) {
					err = caught;
				}
				expect(err).toBeInstanceOf(StorageError);
				expect((err as StorageError).failure).toBe("conflict");
				expect(fatalErrors).toHaveLength(1);
			} finally {
				// Avoid triggering fatal again on close after intentional divergence.
				fatalErrors = [];
			}

			// 4. WriterLeaseLost -> MUST still call backend.fatal!
			await storage.leases.release(lease);
			let otherLease = await storage.leases.acquire("chopin:writer", crypto.randomUUID(), 30_000);
			if (!otherLease) throw new Error("could not acquire replacement lease");
			try {
				let err: unknown;
				try {
					await Chat.noticeOnce(
						{ chat: divergedPlan.chat, plan: divergedPlan, server, room: divergedId },
						"notice-lost-lease",
						"Must escalate lease loss",
					);
				} catch (caught) {
					err = caught;
				}
				expect(err).toBeInstanceOf(WriterLeaseLost);
				expect(fatalErrors).toHaveLength(1);
			} finally {
				await storage.leases.release(otherLease);
				await storage.close();
			}
		});

		it("discards refused live edits and browser batches on PG17 so maintenance saves and close checkpoints never persist them", async () => {
			let storage = new PostgresStorage(database);
			let now = new Date();
			let lease = await storage.leases.acquire("chopin:writer", crypto.randomUUID(), 60_000);
			if (!lease) throw new Error("could not acquire writer lease");
			let server = { publish() {} } as unknown as Server<SocketData>;
			let fatalErrors: unknown[] = [];
			let discardedIds: string[] = [];
			let backend: Service.Backend = {
				storage,
				lease: () => lease,
				fatal: err => fatalErrors.push(err),
				onDiscard: id => discardedIds.push(id),
			};
			try {
				let userId = `U_pg_refuse_${crypto.randomUUID().slice(0, 8)}`;
				await storage.users.put({ id: userId, login: "octocat", avatarUrl: "", now });

				// 1. Live Edit.replace + Service.publish refusal against an archived channel on PG17.
				let docId = crypto.randomUUID();
				await storage.channels.create({
					id: docId,
					repositoryId: "R_pg_refuse",
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Release",
					createdBy: userId,
					now,
				});
				let plan = await Service.open(docId, backend, server);
				let seed = Edit.replace(plan, plan.revision, "# Release\n\nOriginal on PG17.\n");
				expect(seed.ok && seed.mutation).toBeTruthy();
				await Service.publish(plan, server, docId, seed.mutation!);
				await Service.settle(plan);
				let original = Service.source(plan);
				let revBefore = plan.revision;

				await storage.channels.archive({ id: docId, now, lease });
				let edited = Edit.replace(plan, plan.revision, "# Release\n\nREFUSED PG17 EDIT\n");
				expect(edited.ok && edited.mutation).toBeTruthy();
				await expect(Service.publish(plan, server, docId, edited.mutation!))
					.rejects.toBeInstanceOf(ChannelArchived);

				expect(fatalErrors).toEqual([]);
				expect(discardedIds).toContain(docId);
				expect(Service.discarded(plan)).toBe(true);
				expect(Service.source(plan)).toBe(original);

				// Sidecar maintenance + close/checkpoint must never write refused prose to PG17.
				plan.chat.initiativePaused = true;
				await expect(Service.persistExclusive(plan, true)).rejects.toBeInstanceOf(ChannelArchived);
				await Service.close(plan);

				let storedAfter = (await storage.collaboration.load(docId, now))!;
				expect(storedAfter.channel.archivedAt).toBeInstanceOf(Date);
				expect(storedAfter.channel.revision).toBe(revBefore);
				expect(storedAfter.snapshot?.source).toBe(original);

				let reopened = await Service.open(docId, backend, server);
				try {
					expect(Service.source(reopened)).toBe(original);
					expect(Service.source(reopened)).not.toContain("REFUSED PG17 EDIT");
				} finally {
					await Service.close(reopened);
				}

				// 2. Live browser batch (Service.submit + Service.drain) against an archived channel on PG17.
				let browserDocId = crypto.randomUUID();
				await storage.channels.create({
					id: browserDocId,
					repositoryId: "R_pg_refuse",
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Browser PG17",
					createdBy: userId,
					now,
				});
				let browserPlan = await Service.open(browserDocId, backend, server);
				let browserOriginal = Service.source(browserPlan);
				let peer = await Room.restore(
					browserPlan.document.epoch,
					Y.encodeStateAsUpdate(browserPlan.document.doc),
					browserOriginal,
					[],
				);
				try {
					let beforeVec = Y.encodeStateVector(peer.doc);
					peer.editor.update(() => {
						let paragraph = $getRoot().getFirstChild();
						if (!$isParagraphNode(paragraph)) throw new Error("seed paragraph is missing");
						paragraph.append($createTextNode(" REFUSED PG17 BROWSER"));
					}, { discrete: true });
					await Room.settle();
					let update = Y.encodeStateAsUpdate(peer.doc, beforeVec);

					await storage.channels.archive({ id: browserDocId, now, lease });
					let clientFrames: Array<Record<string, unknown>> = [];
					let ws = {
						data: { room: browserDocId, handle: "octocat", client: "pg-c1", canEdit: true },
						send(value: string) {
							clientFrames.push(JSON.parse(value) as Record<string, unknown>);
						},
						publish() {},
						close() {},
					} as unknown as Socket;
					Service.submit(browserPlan, ws, {
						kind: "plan:update",
						ts: 0,
						rid: "pg-req-1",
						id: "pg-upd-1",
						epoch: browserPlan.document.epoch,
						update: Buffer.from(update).toString("base64"),
					});
					await Service.drain(browserPlan);

					expect(fatalErrors).toEqual([]);
					expect(discardedIds).toContain(browserDocId);
					expect(Service.discarded(browserPlan)).toBe(true);
					expect(Service.source(browserPlan)).toBe(browserOriginal);
					expect(clientFrames).toContainEqual(
						expect.objectContaining({
							kind: "session:error",
							rid: "pg-req-1",
							message: "document is archived",
						}),
					);

					browserPlan.chat.initiativePaused = true;
					await Service.close(browserPlan);
					let reopenedBrowser = await Service.open(browserDocId, backend, server);
					try {
						expect(Service.source(reopenedBrowser)).toBe(browserOriginal);
						expect(Service.source(reopenedBrowser)).not.toContain("REFUSED PG17 BROWSER");
					} finally {
						await Service.close(reopenedBrowser);
					}
					expect(fatalErrors).toEqual([]);
				} finally {
					peer.doc.destroy();
				}
			} finally {
				await storage.leases.release(lease);
				await storage.close();
			}
		});
	});
} else {
	describe("PG17 archived-document runner notices", () => {
		it.skip("needs TEST_DATABASE_URL", () => {});
	});
}
