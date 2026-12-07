import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { $getRoot, $isParagraphNode, $isTextNode } from "lexical";
import * as Y from "yjs";

import { admitFrame, letIn } from "../conversation-plan/service-opening";
import { Readiness } from "../http/health";
import * as room from "../plan/room";
import * as Service from "../plan/service";
import { contractId } from "../storage/contract-support";
import { WriterLeaseLost } from "../storage/errors";
import { MemoryStorage } from "../storage/memory/adapter";
import { PostgresStorage } from "../storage/postgres/adapter";
import { cut } from "./cut";

import type { Server } from "bun";
import type { Room } from "../rooms";
import type { Lease } from "../storage/model";
import type { StorageAdapter } from "../storage/port";
import type { Socket, SocketData } from "../wire";

const QUIET = { info() {}, warn() {} };

async function makeUpdate(
	plan: Service.Plan,
	paragraphIndex: number,
	word: string,
): Promise<Uint8Array> {
	let peer = await room.restore(
		plan.document.epoch,
		Y.encodeStateAsUpdate(plan.document.doc),
		Service.source(plan),
		[],
	);
	let updates: Uint8Array[] = [];
	let take = (update: Uint8Array) => updates.push(update);
	peer.doc.on("update", take);
	try {
		peer.editor.update(() => {
			let para = $getRoot().getChildren().filter($isParagraphNode)[paragraphIndex]!;
			let text = para.getFirstChild();
			if (!$isTextNode(text)) throw new Error("expected a paragraph with text");
			text.setTextContent(`${text.getTextContent()} ${word}`);
		}, { discrete: true });
		await room.settle();
	} finally {
		peer.doc.off("update", take);
		peer.doc.destroy();
	}
	return Y.mergeUpdates(updates);
}

function fakeServer(): Server<SocketData> {
	return { publish() {} } as unknown as Server<SocketData>;
}

/**
 * Verifies edit acknowledgement across `cut.unready`, `cut.commit`, `cut.release`, and takeover:
 * - Edits sent during `cut.unready` (readiness off, lease held, `!cutting`) are durably committed
 *   and acknowledged by the old writer before `cut.commit` begins.
 * - Edits sent once `cut.commit` sets `cutting = true` receive zero acknowledgement from the old
 *   writer (and nothing is committed or acknowledged after `cut.release`), remain in the client's
 *   outbox, and are acknowledged exactly once by the next writer after replay.
 */
function runUnreadyAckSuite(name: string, createStorage: () => Promise<StorageAdapter>) {
	describe(`${name}: edit acknowledgement across cut.unready, cut.commit, and lease takeover`, () => {
		it("durably acknowledges edits during unready, drops post-commit edits without ack, and acknowledges replayed outbox once on the next writer", async () => {
			let storage = await createStorage();
			let leaseName = `chopin:unready-ack-${crypto.randomUUID()}`;
			let now = new Date();
			let userId = contractId("user");
			let channelId = contractId("channel");
			let repositoryId = contractId("repo");
			let oldLease: Lease | undefined;
			let newLease: Lease | undefined;
			let oldPlan: Service.Plan | undefined;
			let newPlan: Service.Plan | undefined;

			try {
				await storage.users.put({ id: userId, login: "ana", avatarUrl: "", now });
				await storage.channels.create({
					id: channelId,
					repositoryId,
					repositoryOwner: "acme",
					repositoryName: "score",
					title: "Release",
					createdBy: userId,
					now,
				});
				oldLease = (await storage.leases.acquire(leaseName, "writer-1", 30_000))!;
				expect(oldLease).toBeDefined();

				let held = true;
				let leaseForOld = () => {
					if (!held || !oldLease) throw new Error("old writer no longer holds lease");
					return oldLease;
				};
				let server = fakeServer();
				let initial = await room.create("# Release\n\nAlpha paragraph.\n\nBeta paragraph.\n");
				try {
					let initialSource = room.project(initial);
					await storage.collaboration.replace({
						channelId,
						lease: oldLease,
						expectedRevision: 0,
						generation: `gen-${crypto.randomUUID()}`,
						operationId: `init:${crypto.randomUUID()}`,
						epoch: initial.epoch,
						document: Y.encodeStateAsUpdate(initial.doc),
						source: initialSource,
						sourceHash: `sha256:${createHash("sha256").update(initialSource).digest("hex")}`,
						sidecar: {
							version: 1,
							revision: 1,
							documentSeq: 1,
							threads: [],
							questions: [],
							openQuestions: [],
							transcript: [],
						},
						now,
					});
				} finally {
					initial.doc.destroy();
				}

				oldPlan = await Service.open(
					channelId,
					{
						storage,
						lease: leaseForOld,
						fatal: err => {
							throw err;
						},
					},
					server,
				);
				let liveRoom = {
					id: channelId,
					plan: oldPlan,
					members: new Map<string, Socket>(),
					closing: false,
				};
				let acksOld: string[] = [];
				let wsOldData = {
					room: channelId,
					handle: "ana",
					client: "editor-1",
					canEdit: true,
					canManage: true,
					closed: false,
				};
				let wsOld = {
					data: wsOldData,
					send(raw: string) {
						let frame = JSON.parse(raw) as { kind: string; id?: string };
						if (frame.kind === "plan:ack" && frame.id) acksOld.push(frame.id);
					},
					publish() {},
					close() {
						wsOldData.closed = true;
					},
				} as unknown as Socket;
				liveRoom.members.set("editor-1", wsOld);

				let readiness = new Readiness(() => held);
				readiness.started();
				let cutting = false;
				let admitting = {
					cutting: () => cutting,
					rooms: (id: string) => id === channelId ? liveRoom as unknown as Room : undefined,
					deleting: () => false,
					viewer: () => false,
					access: async () => "allowed" as const,
					fail() {},
				};

				let submitThroughAdmit = async (
					ws: Socket,
					plan: Service.Plan,
					id: string,
					updateBytes: Uint8Array,
				) => {
					let frame = {
						kind: "plan:update" as const,
						ts: 0,
						rid: `rid-${id}`,
						id,
						epoch: plan.document.epoch,
						update: Buffer.from(updateBytes).toString("base64"),
					};
					let admitted = await admitFrame(ws, frame, admitting);
					if (admitted && letIn(ws, frame, admitted, admitting)) {
						Service.submit(plan, ws, frame);
					}
				};

				// Client outbox holds unacknowledged updates; an ack settles its entry.
				let outbox = new Map<string, Uint8Array>();
				let unreadyBytes = await makeUpdate(oldPlan, 0, "UnreadyEdit");
				let postCommitBytes = await makeUpdate(oldPlan, 1, "PostCommitEdit");
				let unreadyAckedBeforeCommit = false;
				let oldReleasedAt: number | undefined;
				let oldEpochBeforeClose = oldPlan.document.epoch;
				let oldRevisionBeforeClose = oldPlan.revision;
				let unreadyDone = Promise.withResolvers<void>();

				let cuttingRun = cut(
					{
						unready: () => {
							readiness.draining();
							expect(readiness.check()).toBe("draining");
							// While readiness is off (503 draining) and before commit begins, send UnreadyEdit.
							outbox.set("upd-unready", unreadyBytes);
							void submitThroughAdmit(wsOld, oldPlan!, "upd-unready", unreadyBytes).then(
								async () => {
									await Service.drain(oldPlan!);
									unreadyDone.resolve();
								},
							);
						},
						refused: () => readiness.refusedWhileDraining,
						stopListening: async () => {
							await unreadyDone.promise;
						},
						finishRequests: async () => [],
						commit: async () => {
							// UnreadyEdit must already be durably acked BEFORE cut.commit stops admitting edits.
							unreadyAckedBeforeCommit = acksOld.includes("upd-unready");
							if (unreadyAckedBeforeCommit) outbox.delete("upd-unready");

							cutting = true;
							// Edit arriving once commit has begun gets dropped with zero ack from the old writer.
							outbox.set("upd-after-commit", postCommitBytes);
							await submitThroughAdmit(wsOld, oldPlan!, "upd-after-commit", postCommitBytes);

							await Service.drain(oldPlan!);
							oldEpochBeforeClose = oldPlan!.document.epoch;
							oldRevisionBeforeClose = oldPlan!.revision;
							await Service.close(oldPlan!);
							oldPlan = undefined;
						},
						persistLinkState: async () => {},
						release: async () => {
							held = false;
							expect(await storage.leases.release(oldLease!)).toBe(true);
							oldReleasedAt = performance.now();
						},
						closeClients: async () => {
							// Even an edit arriving after lease release and before close gets zero ack.
							await submitThroughAdmit(
								wsOld,
								{ document: { epoch: "closed" } } as unknown as Service.Plan,
								"upd-after-release",
								postCommitBytes,
							);
							wsOld.close(1012, "server restarting");
						},
					},
					{ unreadyMs: 30, requestWaitMs: 50 },
					QUIET,
				);

				let report = await cuttingRun;
				expect(report.errors).toEqual([]);
				expect(unreadyAckedBeforeCommit).toBe(true);
				expect(oldReleasedAt).toBeDefined();
				// Old writer acked ONLY the unready edit, NEVER the post-commit or post-release edit.
				expect(acksOld).toEqual(["upd-unready"]);
				expect([...outbox.keys()]).toEqual(["upd-after-commit"]);

				// Stale old lease is rejected specifically by writer-lease fencing (using valid epoch
				// and expected revision so no other validation error can mask the lease check).
				let staleError = await storage.collaboration.commit({
					channelId,
					lease: oldLease,
					expectedRevision: oldRevisionBeforeClose,
					operationId: `stale:${crypto.randomUUID()}`,
					epoch: oldEpochBeforeClose,
					events: [],
					now: new Date(),
				}).then(() => undefined, err => err);
				expect(staleError).toBeInstanceOf(WriterLeaseLost);

				// Next writer acquires the writer lease with bumped fencing token and opens the document.
				newLease = (await storage.leases.acquire(leaseName, "writer-2", 30_000))!;
				expect(newLease.fencing).toBe(oldLease.fencing + 1);
				newPlan = await Service.open(
					channelId,
					{
						storage,
						lease: () => newLease!,
						fatal: err => {
							throw err;
						},
					},
					server,
				);
				// UnreadyEdit survived the hand-over intact; PostCommitEdit is not yet applied.
				expect(Service.source(newPlan)).toContain("UnreadyEdit");
				expect(Service.source(newPlan)).not.toContain("PostCommitEdit");

				// Client reconnects to the new writer and replays its unacknowledged outbox.
				let acksNew: string[] = [];
				let wsNew = {
					data: {
						room: channelId,
						handle: "ana",
						client: "editor-1",
						canEdit: true,
						canManage: true,
						closed: false,
					},
					send(raw: string) {
						let frame = JSON.parse(raw) as { kind: string; id?: string };
						if (frame.kind === "plan:ack" && frame.id) acksNew.push(frame.id);
					},
					publish() {},
					close() {},
				} as unknown as Socket;
				for (let [id, bytes] of outbox) {
					Service.submit(newPlan, wsNew, {
						kind: "plan:update",
						ts: 0,
						rid: `rid-new-${id}`,
						id,
						epoch: newPlan.document.epoch,
						update: Buffer.from(bytes).toString("base64"),
					});
				}
				await Service.drain(newPlan);

				// PostCommitEdit receives exactly one ack from the new writer; both edits appear once.
				expect(acksNew).toEqual(["upd-after-commit"]);
				let finalSource = Service.source(newPlan);
				expect(finalSource.match(/UnreadyEdit/g)).toHaveLength(1);
				expect(finalSource.match(/PostCommitEdit/g)).toHaveLength(1);

				await Service.close(newPlan);
				newPlan = undefined;
				let reloaded = await storage.collaboration.load(channelId, new Date());
				expect(reloaded?.snapshot?.source).toBe(finalSource);
			} finally {
				if (oldPlan) await Service.close(oldPlan).catch(() => {});
				if (newPlan) await Service.close(newPlan).catch(() => {});
				if (newLease) await storage.leases.release(newLease).catch(() => {});
				await storage.close();
			}
		});
	});
}

runUnreadyAckSuite("memory", async () => {
	let storage = new MemoryStorage();
	await storage.migrate();
	return storage;
});

if (process.env.TEST_DATABASE_URL) {
	runUnreadyAckSuite("postgres", async () => {
		let storage = new PostgresStorage(process.env.TEST_DATABASE_URL!);
		await storage.migrate();
		return storage;
	});
}

describe("main.ts cut phase binding", () => {
	it("sets cutting = true only in cut.commit, never during unready, stopListening, or finishRequests", () => {
		let mainSource = readFileSync(join(import.meta.dir, "../main.ts"), "utf8");
		let cutStart = mainSource.indexOf("let report = await cut({");
		expect(cutStart).toBeGreaterThan(-1);
		let commitStart = mainSource.indexOf("commit: async () => {", cutStart);
		expect(commitStart).toBeGreaterThan(cutStart);
		let persistStart = mainSource.indexOf("persistLinkState: async () => {", commitStart);
		expect(persistStart).toBeGreaterThan(commitStart);

		let beforeCommit = mainSource.slice(cutStart, commitStart);
		let commitBody = mainSource.slice(commitStart, persistStart);
		expect(beforeCommit).toContain("unready: () => readiness.draining()");
		expect(beforeCommit).not.toContain("cutting = true");
		expect(commitBody).toContain("cutting = true");
	});
});
