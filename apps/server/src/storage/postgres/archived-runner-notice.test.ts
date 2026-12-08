import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
} from "@chopin/protocol/connector";
import { SERVICE_RESTART } from "@chopin/protocol/restart";
import { SQL } from "bun";
import { $createTextNode, $getRoot, $isParagraphNode } from "lexical";
import * as Y from "yjs";
import { PlanProvider } from "../../../../../packages/editor/src/provider";
import { Machines } from "../../auth/machines";
import { Sessions } from "../../auth/session";
import * as Chat from "../../chat/service";
import { CONNECTOR_PROTOCOLS } from "../../experiments/routes";
import { runnerKey } from "../../experiments/runner-key";
import * as Edit from "../../plan/edit";
import * as Room from "../../plan/room";
import * as Service from "../../plan/service";
import { MICROVMS } from "../../testing/microvms";
import { ChannelArchived, ChannelEpochChanged, StorageError, WriterLeaseLost } from "../errors";
import { PostgresStorage } from "./adapter";

import type { Plan } from "@chopin/protocol";
import type { Subprocess } from "bun";
import type { Server } from "bun";
import type { Transport, Unsubscribe } from "../../../../../packages/editor/src/transport";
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
	if (url.startsWith("https://api.github.com/user/installations/123/repositories")) {
		return Promise.resolve(
			new Response(
				JSON.stringify({
					total_count: 1,
					repositories: [{
						id: 1,
						node_id: "R_pg_arch",
						full_name: "octo-org/score",
						name: "score",
						owner: { login: "octo-org", avatar_url: "" },
						html_url: "https://github.com/octo-org/score",
						default_branch: "main",
						private: false,
						permissions: { pull: true, push: true, admin: true },
					}],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
	}
	if (url.startsWith("https://api.github.com/user/installations")) {
		return Promise.resolve(
			new Response(
				JSON.stringify({
					total_count: 1,
					installations: [{
						id: 123,
						account: { login: "octo-org", avatar_url: "", type: "Organization" },
						repository_selection: "all",
						html_url: "https://github.com/organizations/octo-org/settings/installations/123",
						suspended_at: null,
						permissions: { contents: "write", pull_requests: "write" },
					}],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
	}
	if (url === "https://api.github.com/repos/octo-org/score") {
		return Promise.resolve(
			new Response(
				JSON.stringify({
					id: 1,
					node_id: "R_pg_arch",
					full_name: "octo-org/score",
					name: "score",
					owner: { login: "octo-org", avatar_url: "" },
					html_url: "https://github.com/octo-org/score",
					default_branch: "main",
					private: false,
					permissions: { pull: true, push: true, admin: true },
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
				if (!seed.ok || !seed.mutation) throw new Error("expected seed mutation");
				await Service.publish(plan, server, docId, seed.mutation);
				await Service.settle(plan);
				let original = Service.source(plan);
				let revBefore = plan.revision;

				await storage.channels.archive({ id: docId, now, lease });
				let edited = Edit.replace(plan, plan.revision, "# Release\n\nREFUSED PG17 EDIT\n");
				if (!edited.ok || !edited.mutation) throw new Error("expected archived edit mutation");
				await expect(Service.publish(plan, server, docId, edited.mutation))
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

		it("resets the refused sender immediately, drops a retained peer's pre-archive outbox on restore with warning, reconciles lost restore replies on retry, and saves fresh post-restore edits", async () => {
			let storage = new PostgresStorage(database);
			let now = new Date();
			let userId = `U_ws_arch_${crypto.randomUUID().slice(0, 8)}`;
			let docId = crypto.randomUUID();
			let sidecarDocId = crypto.randomUUID();
			let replyLossDocId = crypto.randomUUID();
			let cookie: string;

			let setupLease = await storage.leases.acquire(
				"chopin:writer",
				`setup-ws-${crypto.randomUUID().slice(0, 8)}`,
				60_000,
			);
			if (!setupLease) throw new Error("could not acquire setup lease");
			try {
				await storage.users.put({ id: userId, login: "mona", avatarUrl: "", now });
				let sessions = new Sessions(storage, false, () => now, {
					persistence: {
						key: Buffer.from(SESSION_KEY_HEX, "hex"),
						origin: APP_ORIGIN,
						clientId: "client-id",
					},
				});
				let issued = await sessions.issue(userId, {
					accessToken: "gho_operator",
					accessExpiresIn: 28_800,
					refreshToken: "ghr_operator",
					refreshExpiresIn: 15_897_600,
				});
				cookie = issued.cookie.split(";", 1)[0]!;

				let seedServer = { publish() {} } as unknown as Server<SocketData>;
				for (
					let [id, title, body] of [
						[docId, "Connected", "# Connected\n\nOriginal.\n"],
						[sidecarDocId, "SidecarPeer", "# SidecarPeer\n\nInitial.\n"],
						[replyLossDocId, "ReplyLossLive", "# ReplyLossLive\n\nBefore.\n"],
					] as const
				) {
					await storage.channels.create({
						id,
						repositoryId: "R_pg_arch",
						repositoryOwner: "octo-org",
						repositoryName: "score",
						title,
						createdBy: userId,
						now,
					});
					let seedPlan = await Service.open(
						id,
						{
							documentTitles: true,
							storage,
							lease: () => setupLease,
							fatal: err => {
								throw err;
							},
						},
						seedServer,
					);
					try {
						let seed = Edit.replace(seedPlan, seedPlan.revision, body);
						if (!seed.ok || !seed.mutation) throw new Error("expected seed mutation");
						await Service.publish(seedPlan, seedServer, id, seed.mutation);
						await Service.settle(seedPlan);
					} finally {
						await Service.close(seedPlan);
					}
				}
			} finally {
				await storage.leases.release(setupLease);
			}

			let child = spawnServer({ TEST_OPERATOR_USER_ID: userId });
			let stdoutSink = { text: "" };
			let stderrSink = { text: "" };
			void drainStream(child.stderr as ReadableStream<Uint8Array>, stderrSink);

			let connectEditor = async (wsOrigin: string, channelId = docId) => {
				let frames: Array<Record<string, unknown>> = [];
				let closed = Promise.withResolvers<{ code: number; reason: string }>();
				let opened = Promise.withResolvers<void>();
				let ws = new WebSocket(`${wsOrigin}/ws?channel=${channelId}`, {
					headers: { origin: APP_ORIGIN, cookie },
				} as unknown as string[]);
				ws.addEventListener("open", () => opened.resolve());
				ws.addEventListener("error", async () => {
					let probe = await fetch(
						`${wsOrigin.replace("ws:", "http:")}/ws?channel=${channelId}`,
						{
							headers: { origin: APP_ORIGIN, cookie, "x-chopin-socket-probe": "1" },
						},
					).catch(() => undefined);
					let body = probe ? `${probe.status} ${await probe.text()}` : "no-probe";
					opened.reject(new Error(`ws open error (${body}) stderr=${stderrSink.text}`));
				});
				ws.addEventListener("message", event => {
					frames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
				});
				ws.addEventListener("close", event => {
					closed.resolve({ code: event.code, reason: event.reason });
				});
				await opened.promise;
				let waitFrame = async (
					predicate: (frame: Record<string, unknown>) => boolean,
					timeoutMs = 5_000,
				) => {
					let deadline = Date.now() + timeoutMs;
					while (Date.now() < deadline) {
						let found = frames.find(predicate);
						if (found) return found;
						await Bun.sleep(10);
					}
					throw new Error(`timed out waiting for frame; saw ${JSON.stringify(frames)}`);
				};
				return { ws, frames, closed: closed.promise, waitFrame };
			};

			let sockets: WebSocket[] = [];
			try {
				await waitForOutput(
					child.stdout as ReadableStream<Uint8Array>,
					"test listening on ",
					stdoutSink,
				);
				let port = listenedOn(stdoutSink.text);
				void drainStream(child.stdout as ReadableStream<Uint8Array>, stdoutSink);
				let origin = `http://127.0.0.1:${port}`;
				let wsOrigin = `ws://127.0.0.1:${port}`;
				await waitReady(port);
				let leaseBefore = await storage.leases.peek("chopin:writer");

				let sender = await connectEditor(wsOrigin);
				let peer = await connectEditor(wsOrigin);
				sockets.push(sender.ws, peer.ws);

				let openSenderRid = crypto.randomUUID();
				let openPeerRid = crypto.randomUUID();
				sender.ws.send(JSON.stringify({ kind: "plan:open", ts: 0, rid: openSenderRid }));
				peer.ws.send(JSON.stringify({ kind: "plan:open", ts: 0, rid: openPeerRid }));
				let openSender = await sender.waitFrame(
					frame => frame.kind === "plan:open" && frame.rid === openSenderRid,
				);
				let openPeer = await peer.waitFrame(
					frame => frame.kind === "plan:open" && frame.rid === openPeerRid,
				);
				let epoch = String(openSender.epoch);
				expect(String(openPeer.epoch)).toBe(epoch);

				// Build a real Yjs update off the opened document state.
				let initialUpdate = Buffer.from(String(openSender.update), "base64");
				let localDoc = await Room.restore(epoch, initialUpdate, "# Connected\n\nOriginal.\n", []);
				let refusedUpdate: Uint8Array;
				try {
					let beforeVec = Y.encodeStateVector(localDoc.doc);
					localDoc.editor.update(() => {
						let last = $getRoot().getLastChild();
						if (!$isParagraphNode(last)) throw new Error("expected body paragraph");
						last.append($createTextNode(" REFUSED BROWSER EDIT"));
					}, { discrete: true });
					await Room.settle();
					refusedUpdate = Y.encodeStateAsUpdate(localDoc.doc, beforeVec);
				} finally {
					localDoc.doc.destroy();
				}

				// Hold a PG FOR UPDATE lock on the channel row so `refreshAccess` (plain SELECT) sees it
				// unarchived and admits `plan:update`, while `collaboration.commit` (SELECT ... FOR UPDATE)
				// blocks until our transaction archives the channel and commits.
				let editArchivedRid = crypto.randomUUID();
				let sql = new SQL(database);
				let archived = false;
				let archiveTx = sql.begin(async tx => {
					await tx`SELECT 1 FROM channels WHERE id = ${docId} FOR UPDATE`;
					// Send the optimistic browser edit while the row is still unarchived.
					sender.ws.send(JSON.stringify({
						kind: "plan:update",
						ts: 0,
						rid: editArchivedRid,
						id: "upd-archived-1",
						epoch,
						update: Buffer.from(refusedUpdate).toString("base64"),
					}));
					// Wait for `plan:update` to pass `refreshAccess` + GROUP_MS debounce and block on FOR UPDATE.
					await Bun.sleep(100);
					await tx`UPDATE channels SET archived_at = NOW(), updated_at = NOW() WHERE id = ${docId}`;
					archived = true;
				});
				await archiveTx;
				await sql.close();
				expect(archived).toBe(true);

				let [senderClose, peerClose] = await Promise.race([
					Promise.all([sender.closed, peer.closed]),
					Bun.sleep(3_000).then(() => {
						throw new Error(
							`did not close in 3s; sender=${JSON.stringify(sender.frames)} peer=${
								JSON.stringify(peer.frames)
							} stderr=${stderrSink.text}`,
						);
					}),
				]);
				expect(senderClose.code).toBe(SERVICE_RESTART);
				expect(peerClose.code).toBe(SERVICE_RESTART);

				// Sender received session:error BEFORE plan:reset with a rotated/empty epoch.
				let errIdx = sender.frames.findIndex(
					frame => frame.kind === "session:error" && frame.rid === editArchivedRid,
				);
				let resetIdx = sender.frames.findIndex(
					frame => frame.kind === "plan:reset" && frame.epoch !== epoch,
				);
				expect(errIdx).toBeGreaterThanOrEqual(0);
				expect(resetIdx).toBeGreaterThan(errIdx);
				expect(sender.frames[errIdx]).toMatchObject({ message: "document is archived" });

				// Non-sender peer closes cleanly via SERVICE_RESTART WITHOUT plan:reset (outbox preserved).
				expect(peer.frames.some(frame => frame.kind === "plan:reset")).toBe(false);
				expect(peer.frames.some(frame => frame.kind === "session:error")).toBe(false);

				// Server stays writer and ready with zero fatal persistence failures.
				expect(child.exitCode).toBeNull();
				expect((await fetch(`${origin}/api/health/ready`)).status).toBe(200);
				expect(stderrSink.text).not.toContain("plan persistence failed");
				let leaseAfter = await storage.leases.peek("chopin:writer");
				expect(leaseAfter?.lease.owner).toBe(leaseBefore?.lease.owner);

				// Reconnecting reloads authoritative archived content (refused edit absent, canEdit false).
				let reloaded = await connectEditor(wsOrigin);
				sockets.push(reloaded.ws);
				let helloFrame = await reloaded.waitFrame(frame => frame.kind === "session:hello");
				expect(helloFrame.canEdit).toBe(false);
				expect(typeof helloFrame.archivedAt).toBe("string");
				let openReloadedRid = crypto.randomUUID();
				reloaded.ws.send(JSON.stringify({ kind: "plan:open", ts: 0, rid: openReloadedRid }));
				let openReloaded = await reloaded.waitFrame(
					frame => frame.kind === "plan:open" && frame.rid === openReloadedRid,
				);
				let reloadedDoc = await Room.restore(
					String(openReloaded.epoch),
					Buffer.from(String(openReloaded.update), "base64"),
					"# Connected\n\nOriginal.\n",
					[],
				);
				try {
					expect(Room.project(reloadedDoc)).toBe("# Connected\n\nOriginal.\n");
					expect(Room.project(reloadedDoc)).not.toContain("REFUSED BROWSER EDIT");
				} finally {
					reloadedDoc.doc.destroy();
				}

				// Restoring the document rotates the epoch cleanly and allows editing on the reopened room.
				let restoreRes = await fetch(`${origin}/api/channels/${docId}/restore`, {
					method: "POST",
					headers: { cookie, origin: APP_ORIGIN },
				});
				expect(restoreRes.status).toBe(200);
				let restoreReset = await reloaded.waitFrame(
					frame => frame.kind === "plan:reset" && frame.epoch !== openReloaded.epoch,
				);
				await reloaded.waitFrame(frame =>
					frame.kind === "session:access" && frame.canEdit === true
				);
				let openRestoredRid = crypto.randomUUID();
				reloaded.ws.send(JSON.stringify({ kind: "plan:open", ts: 0, rid: openRestoredRid }));
				let openRestored = await reloaded.waitFrame(
					frame => frame.kind === "plan:open" && frame.rid === openRestoredRid,
				);
				let restoredEpoch = String(openRestored.epoch);
				expect(restoredEpoch).toBe(String(restoreReset.epoch));
				expect(restoredEpoch).not.toBe(epoch);
				let afterRestoreDoc = await Room.restore(
					restoredEpoch,
					Buffer.from(String(openRestored.update), "base64"),
					"# Connected\n\nOriginal.\n",
					[],
				);
				let restoreEdit: Uint8Array;
				try {
					let beforeVec = Y.encodeStateVector(afterRestoreDoc.doc);
					afterRestoreDoc.editor.update(() => {
						let last = $getRoot().getLastChild();
						if (!$isParagraphNode(last)) throw new Error("expected body paragraph");
						last.append($createTextNode(" AFTER RESTORE"));
					}, { discrete: true });
					await Room.settle();
					restoreEdit = Y.encodeStateAsUpdate(afterRestoreDoc.doc, beforeVec);
				} finally {
					afterRestoreDoc.doc.destroy();
				}
				let editRestoredRid = crypto.randomUUID();
				reloaded.ws.send(JSON.stringify({
					kind: "plan:update",
					ts: 0,
					rid: editRestoredRid,
					id: "upd-restored-1",
					epoch: restoredEpoch,
					update: Buffer.from(restoreEdit).toString("base64"),
				}));
				let acked = await reloaded.waitFrame(
					frame => frame.kind === "plan:ack" && frame.rid === editRestoredRid,
				);
				expect(acked.id).toBe("upd-restored-1");

				let storedFinal = (await storage.collaboration.load(docId, new Date()))!;
				let finalRead = await Service.readStored(storedFinal);
				expect(finalRead.source).toContain("AFTER RESTORE");
				expect(finalRead.source).not.toContain("REFUSED BROWSER EDIT");

				// Subtest B: Real retained PlanProvider across sidecar-only archived refusal + restore:
				// - Sidecar refusal closes the socket via SERVICE_RESTART without plan:reset (outbox
				//   remains intact while disconnected, preserving ordinary restart behavior).
				// - Restore rotates the epoch atomically, so reconnecting the SAME PlanProvider
				//   instance triggers onReset("replaced", true) (loss warning shown), drops the
				//   pre-archive outbox without replaying it, and a remounted provider saves a
				//   genuinely fresh post-restore edit cleanly.
				let connectProviderTransport = async (channelId: string) => {
					let listeners = new Map<string, Set<(frame: unknown) => void>>();
					let pending = new Map<
						string,
						{ kind: string; resolve: (value: unknown) => void; reject: (err: Error) => void }
					>();
					let frames: Array<Record<string, unknown>> = [];
					let sent: Array<{ generation: number; kind: string; payload: Record<string, unknown> }> =
						[];
					let connected = false;
					let generation = 0;
					let holdUpdates = false;
					let ws: WebSocket | undefined;
					let closed = Promise.withResolvers<{ code: number; reason: string }>();

					let attach = async () => {
						let opened = Promise.withResolvers<void>();
						closed = Promise.withResolvers<{ code: number; reason: string }>();
						let next = new WebSocket(`${wsOrigin}/ws?channel=${channelId}`, {
							headers: { origin: APP_ORIGIN, cookie },
						} as unknown as string[]);
						sockets.push(next);
						next.addEventListener("open", () => {
							ws = next;
							connected = true;
							generation++;
							opened.resolve();
						});
						next.addEventListener(
							"error",
							() => opened.reject(new Error(`ws error for ${channelId}`)),
						);
						next.addEventListener("message", event => {
							let frame = JSON.parse(String(event.data)) as Record<string, unknown>;
							frames.push(frame);
							let rid = typeof frame.rid === "string" ? frame.rid : undefined;
							if (rid && pending.has(rid)) {
								let waiter = pending.get(rid)!;
								if (frame.kind === waiter.kind) {
									pending.delete(rid);
									waiter.resolve(frame);
								} else if (frame.kind === "session:error") {
									pending.delete(rid);
									waiter.reject(new Error(String(frame.message ?? "session:error")));
								}
							}
							for (let handler of listeners.get(String(frame.kind)) ?? []) handler(frame);
						});
						next.addEventListener("close", event => {
							if (ws === next) connected = false;
							for (let [rid, waiter] of pending) {
								pending.delete(rid);
								waiter.reject(new Error(`socket closed (${event.code})`));
							}
							closed.resolve({ code: event.code, reason: event.reason });
						});
						await opened.promise;
					};
					await attach();

					let transport: Transport = {
						get connected() {
							return connected;
						},
						get generation() {
							return generation;
						},
						on<T>(kind: string, handler: (frame: T) => void): Unsubscribe {
							let set = listeners.get(kind) ?? new Set();
							set.add(handler as (frame: unknown) => void);
							listeners.set(kind, set);
							return () => set.delete(handler as (frame: unknown) => void);
						},
						send(kind: string, payload: Record<string, unknown> = {}) {
							if (!connected || !ws || ws.readyState !== WebSocket.OPEN) return;
							if (holdUpdates && kind === "plan:update") return;
							sent.push({ generation, kind, payload });
							ws.send(JSON.stringify({ kind, ts: 0, ...payload }));
						},
						ask<T>(kind: string, payload: Record<string, unknown> = {}): Promise<T> {
							if (!connected || !ws || ws.readyState !== WebSocket.OPEN) {
								return Promise.reject(new Error("socket not open"));
							}
							let rid = crypto.randomUUID();
							let waiter = Promise.withResolvers<unknown>();
							pending.set(rid, { kind, resolve: waiter.resolve, reject: waiter.reject });
							sent.push({ generation, kind, payload: { rid, ...payload } });
							ws.send(JSON.stringify({ kind, ts: 0, rid, ...payload }));
							return waiter.promise as Promise<T>;
						},
					};
					return {
						transport,
						frames,
						sent,
						set holdUpdates(value: boolean) {
							holdUpdates = value;
						},
						get generation() {
							return generation;
						},
						get closed() {
							return closed.promise;
						},
						reconnect: attach,
					};
				};

				let peerTransport = await connectProviderTransport(sidecarDocId);
				let peerResets: Array<[Plan.Reset["reason"], boolean]> = [];
				let peerDoc = new Y.Doc();
				let peerProvider = new PlanProvider({
					wire: peerTransport.transport,
					doc: peerDoc,
					onReset: (reason, lost) => peerResets.push([reason, lost]),
				});
				await peerProvider.connect();
				expect(peerProvider.synced).toBe(true);
				let firstOpen = peerTransport.frames.find(frame => frame.kind === "plan:open")!;
				let sidecarEpoch = String(firstOpen.epoch);

				// Build a real local Lexical edit on top of the opened state and hold it in
				// PlanProvider's unacknowledged outbox (never sent or refused by storage).
				let stagedPeerDoc = await Room.restore(
					sidecarEpoch,
					Y.encodeStateAsUpdate(peerDoc),
					"# SidecarPeer\n\nInitial.\n",
					[],
				);
				let peerUnsentUpdate: Uint8Array;
				try {
					let beforeVec = Y.encodeStateVector(stagedPeerDoc.doc);
					stagedPeerDoc.editor.update(() => {
						let last = $getRoot().getLastChild();
						if (!$isParagraphNode(last)) throw new Error("expected body paragraph");
						last.append($createTextNode(" PEER UNSENT EDIT"));
					}, { discrete: true });
					await Room.settle();
					peerUnsentUpdate = Y.encodeStateAsUpdate(stagedPeerDoc.doc, beforeVec);
				} finally {
					stagedPeerDoc.doc.destroy();
				}
				peerTransport.holdUpdates = true;
				Y.applyUpdate(peerDoc, peerUnsentUpdate, "local-editor");
				expect(peerProvider.unsaved).toBe(true);

				// Trigger a sidecar-only archived refusal via POST /api/pool/notices racing archive.
				let sqlSidecar = new SQL(database);
				let noticePromise: Promise<Response> | undefined;
				await sqlSidecar.begin(async tx => {
					await tx`SELECT 1 FROM channels WHERE id = ${sidecarDocId} FOR UPDATE`;
					noticePromise = fetch(`${origin}/api/pool/notices`, {
						method: "POST",
						headers: {
							authorization: "Bearer gho_operator",
							origin: APP_ORIGIN,
							"content-type": "application/json",
						},
						body: JSON.stringify({
							id: "sidecar-archived-race",
							text: "Sidecar notice racing archive.",
							documents: [sidecarDocId],
						}),
					});
					await Bun.sleep(100);
					await tx`UPDATE channels SET archived_at = NOW(), updated_at = NOW() WHERE id = ${sidecarDocId}`;
				});
				await sqlSidecar.close();
				let noticeRes = await noticePromise!;
				expect(noticeRes.status).toBe(200);
				expect(await noticeRes.json()).toEqual({ documents: { [sidecarDocId]: "skipped" } });

				let sidecarPeerClose = await Promise.race([
					peerTransport.closed,
					Bun.sleep(3_000).then(() => {
						throw new Error(
							`sidecarPeer did not close; frames=${JSON.stringify(peerTransport.frames)}`,
						);
					}),
				]);
				expect(sidecarPeerClose.code).toBe(SERVICE_RESTART);
				// Unaffected peer receives NO plan:reset and NO session:error at discard time,
				// keeping its outbox intact while disconnected (as for ordinary restarts).
				expect(peerTransport.frames.some(frame => frame.kind === "plan:reset")).toBe(false);
				expect(peerTransport.frames.some(frame => frame.kind === "session:error")).toBe(false);
				expect(peerProvider.unsaved).toBe(true);
				expect(peerResets).toEqual([]);

				// Restore rotates the persisted epoch atomically. Reconnecting the SAME retained
				// PlanProvider triggers onReset("replaced", true) (standard loss warning), discards
				// the pre-archive outbox, and replays nothing on the new connection.
				peerTransport.holdUpdates = false;
				let restoreSidecarRes = await fetch(`${origin}/api/channels/${sidecarDocId}/restore`, {
					method: "POST",
					headers: { cookie, origin: APP_ORIGIN },
				});
				expect(restoreSidecarRes.status).toBe(200);
				await peerTransport.reconnect();
				let reconnectGen = peerTransport.generation;
				await peerProvider.resume();
				expect(peerResets).toEqual([["replaced", true]]);
				expect(peerProvider.unsaved).toBe(false);
				expect(peerProvider.synced).toBe(false);
				expect(
					peerTransport.sent.filter(
						item => item.generation === reconnectGen && item.kind === "plan:update",
					),
				).toEqual([]);
				peerProvider.disconnect();
				peerDoc.destroy();

				// Remount a fresh PlanProvider after reset (matching editor reload), make a genuinely
				// fresh edit on the rotated epoch, and verify PG17 persists only the fresh edit.
				let rebuiltDoc = new Y.Doc();
				let rebuiltProvider = new PlanProvider({
					wire: peerTransport.transport,
					doc: rebuiltDoc,
				});
				await rebuiltProvider.connect();
				expect(rebuiltProvider.synced).toBe(true);
				let openRebuilt = peerTransport.frames.findLast(frame => frame.kind === "plan:open")!;
				let rotatedSidecarEpoch = String(openRebuilt.epoch);
				expect(rotatedSidecarEpoch).not.toBe(sidecarEpoch);

				let freshStage = await Room.restore(
					rotatedSidecarEpoch,
					Y.encodeStateAsUpdate(rebuiltDoc),
					"# SidecarPeer\n\nInitial.\n",
					[],
				);
				let freshPostRestoreUpdate: Uint8Array;
				try {
					let beforeVec = Y.encodeStateVector(freshStage.doc);
					freshStage.editor.update(() => {
						let last = $getRoot().getLastChild();
						if (!$isParagraphNode(last)) throw new Error("expected body paragraph");
						last.append($createTextNode(" FRESH POST-RESTORE EDIT"));
					}, { discrete: true });
					await Room.settle();
					freshPostRestoreUpdate = Y.encodeStateAsUpdate(freshStage.doc, beforeVec);
				} finally {
					freshStage.doc.destroy();
				}
				Y.applyUpdate(rebuiltDoc, freshPostRestoreUpdate, "local-editor");
				expect(rebuiltProvider.unsaved).toBe(true);
				for (let deadline = Date.now() + 5_000; rebuiltProvider.unsaved && Date.now() < deadline;) {
					await Bun.sleep(15);
				}
				expect(rebuiltProvider.unsaved).toBe(false);
				rebuiltProvider.disconnect();
				rebuiltDoc.destroy();

				let storedSidecar = (await storage.collaboration.load(sidecarDocId, new Date()))!;
				let sidecarFinalSource = (await Service.readStored(storedSidecar)).source;
				expect(sidecarFinalSource).toContain("FRESH POST-RESTORE EDIT");
				expect(sidecarFinalSource).not.toContain("PEER UNSENT EDIT");

				// Subtest C: Live server restore retry after a post-commit reply loss:
				// Storage already committed the restore and rotated the epoch while the server's
				// open room still holds the pre-restore epoch; the idempotent HTTP restore retry
				// returns changed:false with the authoritative epoch, reconciles the live room,
				// and the first genuinely fresh edit commits cleanly without hitting ChannelEpochChanged.
				let rlEditor = await connectEditor(wsOrigin, replyLossDocId);
				sockets.push(rlEditor.ws);
				let openRlRid = crypto.randomUUID();
				rlEditor.ws.send(JSON.stringify({ kind: "plan:open", ts: 0, rid: openRlRid }));
				let openedRl = await rlEditor.waitFrame(
					frame => frame.kind === "plan:open" && frame.rid === openRlRid,
				);
				let rlArchRes = await fetch(`${origin}/api/channels/${replyLossDocId}/archive`, {
					method: "POST",
					headers: { cookie, origin: APP_ORIGIN },
				});
				expect(rlArchRes.status).toBe(200);
				let rlArchReset = await rlEditor.waitFrame(
					frame => frame.kind === "plan:reset" && frame.epoch !== openedRl.epoch,
				);
				let rlArchivedEpoch = String(rlArchReset.epoch);

				// Commit restore + epoch rotation directly in PG17 without notifying the running server,
				// matching a restore transaction that committed before its reply (and catch read) failed.
				let lostReplyEpoch = `lost-${crypto.randomUUID()}`;
				let sqlLost = new SQL(database);
				await sqlLost.begin(async tx => {
					await tx`
						UPDATE channels
						SET archived_at = NULL, updated_at = updated_at + interval '1 millisecond'
						WHERE id = ${replyLossDocId}
					`;
					await tx`
						UPDATE channel_snapshots
						SET epoch = ${lostReplyEpoch}
						WHERE channel_id = ${replyLossDocId}
					`;
					await tx`
						UPDATE channel_updates
						SET epoch = ${lostReplyEpoch}
						WHERE channel_id = ${replyLossDocId}
					`;
				});
				await sqlLost.close();

				// Idempotent HTTP retry takes the changed:false no-op branch (preserving lostReplyEpoch
				// in PG17) and must reconcile the live room to lostReplyEpoch before announcing writable.
				let rlRetryRes = await fetch(`${origin}/api/channels/${replyLossDocId}/restore`, {
					method: "POST",
					headers: { cookie, origin: APP_ORIGIN },
				});
				expect(rlRetryRes.status).toBe(200);
				let rlReconciledReset = await rlEditor.waitFrame(
					frame => frame.kind === "plan:reset" && frame.epoch === lostReplyEpoch,
				);
				expect(String(rlReconciledReset.epoch)).toBe(lostReplyEpoch);
				expect(rlArchivedEpoch).not.toBe(lostReplyEpoch);
				await rlEditor.waitFrame(frame =>
					frame.kind === "session:access" && frame.canEdit === true
				);

				let openRlReconciledRid = crypto.randomUUID();
				rlEditor.ws.send(JSON.stringify({ kind: "plan:open", ts: 0, rid: openRlReconciledRid }));
				let openedRlReconciled = await rlEditor.waitFrame(
					frame => frame.kind === "plan:open" && frame.rid === openRlReconciledRid,
				);
				expect(String(openedRlReconciled.epoch)).toBe(lostReplyEpoch);

				let rlFreshDoc = await Room.restore(
					lostReplyEpoch,
					Buffer.from(String(openedRlReconciled.update), "base64"),
					"# ReplyLossLive\n\nBefore.\n",
					[],
				);
				let rlFreshEdit: Uint8Array;
				try {
					let beforeVec = Y.encodeStateVector(rlFreshDoc.doc);
					rlFreshDoc.editor.update(() => {
						let last = $getRoot().getLastChild();
						if (!$isParagraphNode(last)) throw new Error("expected body paragraph");
						last.append($createTextNode(" FRESH AFTER LOST RESTORE REPLY"));
					}, { discrete: true });
					await Room.settle();
					rlFreshEdit = Y.encodeStateAsUpdate(rlFreshDoc.doc, beforeVec);
				} finally {
					rlFreshDoc.doc.destroy();
				}
				let rlFreshRid = crypto.randomUUID();
				rlEditor.ws.send(JSON.stringify({
					kind: "plan:update",
					ts: 0,
					rid: rlFreshRid,
					id: "upd-rl-fresh-1",
					epoch: lostReplyEpoch,
					update: Buffer.from(rlFreshEdit).toString("base64"),
				}));
				let rlAck = await rlEditor.waitFrame(
					frame => frame.kind === "plan:ack" && frame.rid === rlFreshRid,
				);
				expect(rlAck.id).toBe("upd-rl-fresh-1");
				expect(rlEditor.frames.some(frame => frame.kind === "session:error")).toBe(false);
				let storedRl = (await storage.collaboration.load(replyLossDocId, new Date()))!;
				expect(storedRl.snapshot?.epoch).toBe(lostReplyEpoch);
				expect((await Service.readStored(storedRl)).source).toContain(
					"FRESH AFTER LOST RESTORE REPLY",
				);
			} finally {
				for (let ws of sockets) {
					if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
						ws.close();
					}
				}
				await storage.close();
			}
		});

		it("fences stale PG17 checkpoints, pre-checkpoint updates, and stale-epoch-plus-newer-revision writes across rotation and writer restart", async () => {
			let storage = new PostgresStorage(database);
			let now = new Date();
			let userId = `U_pg_rot_${crypto.randomUUID().slice(0, 8)}`;
			let docId = crypto.randomUUID();
			let preSnapId = crypto.randomUUID();
			let cookie: string;

			let setupLease = await storage.leases.acquire(
				"chopin:writer",
				`setup-rot-${crypto.randomUUID().slice(0, 8)}`,
				60_000,
			);
			if (!setupLease) throw new Error("could not acquire setup lease");
			let fatalErrors: unknown[] = [];
			let seedServer = { publish() {} } as unknown as Server<SocketData>;
			let backend: Service.Backend = {
				documentTitles: true,
				storage,
				lease: () => setupLease,
				fatal: err => fatalErrors.push(err),
			};
			try {
				await storage.users.put({ id: userId, login: "mona", avatarUrl: "", now });
				let sessions = new Sessions(storage, false, () => now, {
					persistence: {
						key: Buffer.from(SESSION_KEY_HEX, "hex"),
						origin: APP_ORIGIN,
						clientId: "client-id",
					},
				});
				let issued = await sessions.issue(userId, {
					accessToken: "gho_operator",
					accessExpiresIn: 28_800,
					refreshToken: "ghr_operator",
					refreshExpiresIn: 15_897_600,
				});
				cookie = issued.cookie.split(";", 1)[0]!;

				await storage.channels.create({
					id: docId,
					repositoryId: "R_pg_arch",
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Authoritative",
					createdBy: userId,
					now,
				});

				// 1. Held stale PG17 checkpoint across archive + restore -> ChannelEpochChanged, zero fatals.
				let plan = await Service.open(docId, backend, seedServer);
				let first = Edit.replace(plan, plan.revision, "# Authoritative\n\nOriginal.\n");
				if (!first.ok || !first.mutation) throw new Error("expected first mutation");
				await Service.publish(plan, seedServer, docId, first.mutation);
				await Service.settle(plan);
				let oldEpoch = plan.document.epoch;

				let second = Edit.replace(plan, plan.revision, "# Authoritative\n\nCommitted.\n");
				if (!second.ok || !second.mutation) throw new Error("expected second mutation");
				await Service.publish(plan, seedServer, docId, second.mutation);

				let origCheckpoint = storage.collaboration.checkpoint.bind(storage.collaboration);
				let entered = Promise.withResolvers<void>();
				let release = Promise.withResolvers<void>();
				let gate = true;
				(storage.collaboration as { checkpoint: typeof origCheckpoint }).checkpoint =
					async input => {
						if (gate && input.channelId === docId) {
							gate = false;
							entered.resolve();
							await release.promise;
						}
						return origCheckpoint(input);
					};
				let settling = Service.settle(plan);
				await entered.promise;

				let archived = await storage.channels.archive({ id: docId, now, lease: setupLease });
				let restored = await storage.channels.restore({
					id: docId,
					now: new Date(now.getTime() + 1_000),
				});
				expect(archived.epoch).not.toBe(oldEpoch);
				expect(restored.epoch).not.toBe(oldEpoch);
				expect(restored.epoch).not.toBe(archived.epoch);

				release.resolve();
				await expect(settling).rejects.toBeInstanceOf(ChannelEpochChanged);
				expect(fatalErrors).toEqual([]);
				expect(Service.discarded(plan)).toBe(true);
				await Service.close(plan);
				(storage.collaboration as { checkpoint: typeof origCheckpoint }).checkpoint =
					origCheckpoint;

				let afterHeld = (await storage.collaboration.load(docId, new Date()))!;
				expect(afterHeld.snapshot?.epoch).toBe(restored.epoch);
				expect((await Service.readStored(afterHeld)).source).toBe(
					"# Authoritative\n\nCommitted.\n",
				);

				// 2. Stale old epoch PLUS newer revision on PG17 stays document-local (ChannelEpochChanged).
				let staleUpdatePlan = await Service.open(docId, backend, seedServer);
				let staleCheckpointPlan = await Service.open(docId, backend, seedServer);
				staleCheckpointPlan.persistence.checkpointed = undefined;

				await storage.channels.archive({
					id: docId,
					now: new Date(now.getTime() + 2_000),
					lease: setupLease,
				});
				let restoredAdv = await storage.channels.restore({
					id: docId,
					now: new Date(now.getTime() + 3_000),
				});
				let freshPlan = await Service.open(docId, backend, seedServer);
				let advBump = Edit.replace(
					freshPlan,
					freshPlan.revision,
					"# Authoritative\n\nAdvanced PG.\n",
				);
				if (!advBump.ok || !advBump.mutation) throw new Error("expected advanced PG mutation");
				await Service.publish(freshPlan, seedServer, docId, advBump.mutation);
				await Service.settle(freshPlan);
				await Service.close(freshPlan);

				let staleEdit = Edit.replace(
					staleUpdatePlan,
					staleUpdatePlan.revision,
					"# Authoritative\n\nSTALE PG EPOCH\n",
				);
				if (!staleEdit.ok || !staleEdit.mutation) throw new Error("expected stale PG mutation");
				await expect(Service.publish(staleUpdatePlan, seedServer, docId, staleEdit.mutation))
					.rejects.toBeInstanceOf(ChannelEpochChanged);
				expect(fatalErrors).toEqual([]);
				expect(Service.discarded(staleUpdatePlan)).toBe(true);
				await Service.close(staleUpdatePlan);

				await expect(Service.settle(staleCheckpointPlan)).rejects.toBeInstanceOf(
					ChannelEpochChanged,
				);
				expect(fatalErrors).toEqual([]);
				expect(Service.discarded(staleCheckpointPlan)).toBe(true);
				await Service.close(staleCheckpointPlan);

				let afterAdv = (await storage.collaboration.load(docId, new Date()))!;
				expect(afterAdv.snapshot?.epoch).toBe(restoredAdv.epoch);
				expect((await Service.readStored(afterAdv)).source).toBe(
					"# Authoritative\n\nAdvanced PG.\n",
				);

				// 3. Pre-checkpoint PG17 channel (update row exists, no snapshot row yet): archive + restore
				//    rotates update epoch and fences stale old-epoch commits and checkpoints.
				await storage.channels.create({
					id: preSnapId,
					repositoryId: "R_pg_arch",
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "PreCheckpointPG",
					createdBy: userId,
					now,
				});
				let preEpoch = `pre-${crypto.randomUUID()}`;
				await storage.collaboration.commit({
					channelId: preSnapId,
					lease: setupLease,
					expectedRevision: 0,
					operationId: "pg-pre-1",
					epoch: preEpoch,
					update: new Uint8Array([1, 2, 3]),
					events: [],
					now,
				});
				await storage.channels.archive({
					id: preSnapId,
					now: new Date(now.getTime() + 4_000),
					lease: setupLease,
				});
				await storage.channels.restore({
					id: preSnapId,
					now: new Date(now.getTime() + 5_000),
				});
				await expect(
					storage.collaboration.commit({
						channelId: preSnapId,
						lease: setupLease,
						expectedRevision: 1,
						operationId: "pg-pre-stale",
						epoch: preEpoch,
						update: new Uint8Array([4, 5, 6]),
						events: [],
						now: new Date(now.getTime() + 6_000),
					}),
				).rejects.toBeInstanceOf(ChannelEpochChanged);
				await expect(
					storage.collaboration.checkpoint({
						channelId: preSnapId,
						lease: setupLease,
						expectedRevision: 1,
						generation: crypto.randomUUID(),
						revision: 1,
						throughSequence: 1,
						epoch: preEpoch,
						source: "",
						sourceHash: Service.sourceHash(""),
						document: new Uint8Array([1, 2, 3]),
						sidecar: {},
						createdAt: new Date(now.getTime() + 6_000),
					}),
				).rejects.toBeInstanceOf(ChannelEpochChanged);

				// 3b. PG17 idempotent no-op retry (changed: false) returns authoritative stored epoch
				//     on both pre-checkpoint and snapshot-backed channels, reconciling a lagging live
				//     room so its first fresh edit commits cleanly.
				let preRetryPg = await storage.channels.restore({
					id: preSnapId,
					now: new Date(now.getTime() + 6_500),
				});
				expect(preRetryPg.changed).toBe(false);
				expect(preRetryPg.epoch).toBeDefined();
				expect(preRetryPg.epoch).not.toBe(preEpoch);

				let rlDocId = crypto.randomUUID();
				await storage.channels.create({
					id: rlDocId,
					repositoryId: "R_pg_arch",
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "PgReplyLoss",
					createdBy: userId,
					now,
				});
				let rlPlan = await Service.open(rlDocId, backend, seedServer);
				let rlArchived = await storage.channels.archive({
					id: rlDocId,
					now: new Date(now.getTime() + 7_000),
					lease: setupLease,
				});
				let rlArchiveRetry = await storage.channels.archive({
					id: rlDocId,
					now: new Date(now.getTime() + 7_500),
					lease: setupLease,
				});
				expect(rlArchiveRetry.changed).toBe(false);
				expect(rlArchiveRetry.epoch).toBe(rlArchived.epoch);
				await Service.syncEpoch(rlPlan, now, rlArchived.epoch);
				let rlEpochBefore = rlPlan.document.epoch;
				// Commit restore in PG17, then run an idempotent retry (changed: false -> returns stored epoch).
				let rlRestoredFirst = await storage.channels.restore({
					id: rlDocId,
					now: new Date(now.getTime() + 8_000),
				});
				expect(rlRestoredFirst.changed).toBe(true);
				expect(rlRestoredFirst.epoch).toBeDefined();
				let rlRetry = await storage.channels.restore({
					id: rlDocId,
					now: new Date(now.getTime() + 9_000),
				});
				expect(rlRetry.changed).toBe(false);
				expect(rlRetry.epoch).toBe(rlRestoredFirst.epoch);
				await Service.syncEpoch(rlPlan, now, rlRetry.epoch);
				expect(rlPlan.document.epoch).toBe(rlRestoredFirst.epoch!);
				expect(rlPlan.document.epoch).not.toBe(rlEpochBefore);
				let rlFresh = Edit.replace(rlPlan, rlPlan.revision, "# PgReplyLoss\n\nFresh on PG17.\n");
				if (!rlFresh.ok || !rlFresh.mutation) throw new Error("expected PG fresh mutation");
				await Service.publish(rlPlan, seedServer, rlDocId, rlFresh.mutation);
				expect(Service.discarded(rlPlan)).toBe(false);
				expect(Service.source(rlPlan)).toBe("# PgReplyLoss\n\nFresh on PG17.\n");
				await Service.close(rlPlan);

				// Restore canonical text for part 4.
				let resetPlan = await Service.open(docId, backend, seedServer);
				let resetEdit = Edit.replace(
					resetPlan,
					resetPlan.revision,
					"# Authoritative\n\nCommitted.\n",
				);
				if (!resetEdit.ok || !resetEdit.mutation) throw new Error("expected reset mutation");
				await Service.publish(resetPlan, seedServer, docId, resetEdit.mutation);
				await Service.settle(resetPlan);
				await Service.close(resetPlan);
			} finally {
				await storage.leases.release(setupLease);
			}

			// 4. Writer 1 -> origin socket drops mid-batch before refusal -> archive -> Writer 1 killed ->
			//    Writer 2 starts & restores -> retained client reconnecting on old epoch gets rotated epoch.
			let connectWs = async (wsOrigin: string) => {
				let frames: Array<Record<string, unknown>> = [];
				let opened = Promise.withResolvers<void>();
				let ws = new WebSocket(`${wsOrigin}/ws?channel=${docId}`, {
					headers: { origin: APP_ORIGIN, cookie },
				} as unknown as string[]);
				ws.addEventListener("open", () => opened.resolve());
				ws.addEventListener("error", () => opened.reject(new Error("ws open error")));
				ws.addEventListener("message", event => {
					frames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
				});
				await opened.promise;
				let waitFrame = async (predicate: (frame: Record<string, unknown>) => boolean) => {
					for (let deadline = Date.now() + 5_000; Date.now() < deadline;) {
						let found = frames.find(predicate);
						if (found) return found;
						await Bun.sleep(10);
					}
					throw new Error(`timed out waiting for frame; saw ${JSON.stringify(frames)}`);
				};
				return { ws, frames, waitFrame };
			};

			let sockets: WebSocket[] = [];
			try {
				let writer1 = spawnServer({ TEST_OPERATOR_USER_ID: userId });
				let out1 = { text: "" };
				let err1 = { text: "" };
				void drainStream(writer1.stderr as ReadableStream<Uint8Array>, err1);
				await waitForOutput(
					writer1.stdout as ReadableStream<Uint8Array>,
					"test listening on ",
					out1,
				);
				let port1 = listenedOn(out1.text);
				void drainStream(writer1.stdout as ReadableStream<Uint8Array>, out1);
				await waitReady(port1);

				let originClient = await connectWs(`ws://127.0.0.1:${port1}`);
				sockets.push(originClient.ws);
				let openRid1 = crypto.randomUUID();
				originClient.ws.send(JSON.stringify({ kind: "plan:open", ts: 0, rid: openRid1 }));
				let opened1 = await originClient.waitFrame(
					frame => frame.kind === "plan:open" && frame.rid === openRid1,
				);
				let epoch1 = String(opened1.epoch);

				let localDoc = await Room.restore(
					epoch1,
					Buffer.from(String(opened1.update), "base64"),
					"# Authoritative\n\nCommitted.\n",
					[],
				);
				let refusedUpdate: Uint8Array;
				try {
					let beforeVec = Y.encodeStateVector(localDoc.doc);
					localDoc.editor.update(() => {
						let last = $getRoot().getLastChild();
						if (!$isParagraphNode(last)) throw new Error("expected body paragraph");
						last.append($createTextNode(" REFUSED OFFLINE OUTBOX"));
					}, { discrete: true });
					await Room.settle();
					refusedUpdate = Y.encodeStateAsUpdate(localDoc.doc, beforeVec);
				} finally {
					localDoc.doc.destroy();
				}

				let sql = new SQL(database);
				await sql.begin(async tx => {
					await tx`SELECT 1 FROM channels WHERE id = ${docId} FOR UPDATE`;
					originClient.ws.send(JSON.stringify({
						kind: "plan:update",
						ts: 0,
						rid: crypto.randomUUID(),
						id: "upd-offline-1",
						epoch: epoch1,
						update: Buffer.from(refusedUpdate).toString("base64"),
					}));
					await Bun.sleep(80);
					originClient.ws.close();
					await tx`UPDATE channels SET archived_at = NOW(), updated_at = NOW() WHERE id = ${docId}`;
				});
				await sql.close();
				expect(originClient.frames.some(frame => frame.kind === "plan:reset")).toBe(false);

				let writer1Lease = (await storage.leases.peek("chopin:writer"))!.lease;
				writer1.kill();
				await writer1.exited;
				await storage.leases.release(writer1Lease);

				let writer2 = spawnServer({ TEST_OPERATOR_USER_ID: userId });
				let out2 = { text: "" };
				let err2 = { text: "" };
				void drainStream(writer2.stderr as ReadableStream<Uint8Array>, err2);
				await waitForOutput(
					writer2.stdout as ReadableStream<Uint8Array>,
					"test listening on ",
					out2,
				);
				let port2 = listenedOn(out2.text);
				void drainStream(writer2.stdout as ReadableStream<Uint8Array>, out2);
				await waitReady(port2);

				let restoreRes = await fetch(`http://127.0.0.1:${port2}/api/channels/${docId}/restore`, {
					method: "POST",
					headers: { cookie, origin: APP_ORIGIN },
				});
				expect(restoreRes.status).toBe(200);

				let reconnected = await connectWs(`ws://127.0.0.1:${port2}`);
				sockets.push(reconnected.ws);
				let openRid2 = crypto.randomUUID();
				reconnected.ws.send(JSON.stringify({
					kind: "plan:open",
					ts: 0,
					rid: openRid2,
					epoch: epoch1,
				}));
				let opened2 = await reconnected.waitFrame(
					frame => frame.kind === "plan:open" && frame.rid === openRid2,
				);
				let epoch2 = String(opened2.epoch);
				expect(epoch2).not.toBe(epoch1);

				reconnected.ws.send(JSON.stringify({
					kind: "plan:update",
					ts: 0,
					rid: crypto.randomUUID(),
					id: "upd-stale-replay",
					epoch: epoch1,
					update: Buffer.from(refusedUpdate).toString("base64"),
				}));
				await Bun.sleep(50);

				let storedFinal = (await storage.collaboration.load(docId, new Date()))!;
				let finalRead = await Service.readStored(storedFinal);
				expect(finalRead.source).toBe("# Authoritative\n\nCommitted.\n");
				expect(finalRead.source).not.toContain("REFUSED OFFLINE OUTBOX");
				expect(err2.text).not.toContain("plan persistence failed");
			} finally {
				for (let ws of sockets) {
					if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
						ws.close();
					}
				}
				await storage.close();
			}
		});
	});
} else {
	describe("PG17 archived-document runner notices", () => {
		it.skip("needs TEST_DATABASE_URL", () => {});
	});
}
