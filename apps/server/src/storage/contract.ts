import { researchWorkspace } from "./research-inline-contract-fixtures";
import { channelBatchContract } from "./channel-batch-contract";
import { childChannelContract } from "./child-channel-contract";
import { createdFromContract } from "./created-from-contract";
import { experimentContract } from "./experiment-contract";
import { chatAttachmentContract } from "./chat-attachment-contract";
import { imageContract } from "./image-contract";
import { decisionAnswerContract } from "./decision-answer-contract";
import { decisionInboxContract } from "./decision-inbox-contract";
import { deletionContract } from "./deletion-contract";
import { versionContract } from "./version-contract";
import { threadRowsContract } from "./thread-rows-contract";
import { machineContract } from "./machine-contract";
import { poolWorkContract } from "./pool-work-contract";
import { snapshotCollectionContract } from "./snapshot-collection-contract";
import { plannerAttachmentContract } from "./planner-attachment-contract";
import { plannerHoldContract } from "./planner-hold-contract";
import { plannerModelChoiceContract } from "./planner-model-choice-contract";
import { plannerCatalogContract } from "./planner-catalog-contract";
import { allowedTeamContract } from "./allowed-team-contract";
import { documentRefContract } from "./document-ref-contract";
import { githubRevocationContract } from "./github-revocation-contract";
import { githubRefusalContract } from "./github-refusal-contract";
import { oauthContract } from "./oauth-contract";
import { heldLoginContract } from "./held-login-contract";
import { copilotAnswerContract } from "./copilot-answer-contract";
import { chatThreadContract } from "./chat-thread-contract";
import { plannerCredentialContract } from "./planner-credential-contract";
import { machineDatabaseContract } from "./machine-database-contract";
import { repositoryLoginContract } from "./repository-login-contract";
import { revocationOwedContract } from "./revocation-owed-contract";
import { aiCredentialContract } from "./ai-credential-contract";
import { aiUsageContract } from "./ai-usage-contract";
import { deferredTurnContract } from "./deferred-turn-contract";
import { waitingChatContract } from "./waiting-chat-contract";
import { buildHoldContract } from "./build-hold-contract";
import { mcpInvocationContract } from "./mcp-invocation-contract";
import { mcpSessionContract } from "./mcp-session-contract";
import { leasePeekContract } from "./lease-peek-contract";
import { userContract } from "./user-contract";
import { researchInlineContract } from "./research-inline-contract";
import { describe, expect, it } from "bun:test";

import {
	backgroundJob,
	contractId as id,
	openedStorage as opened,
	testLease,
	userAndChannel,
} from "./contract-support";
import { researchPublicationContract } from "./research-publication-contract";
import { StorageError } from "./errors";
import { BACKGROUND_JOB_PROGRESS_LIMIT, CHECKPOINT_RETAIN_UPDATES } from "./model";

import type { StorageFactory as Factory } from "./contract-support";
import type { JsonValue } from "./model";

function decisionRecord(id: string, status: string, ...questions: string[]): JsonValue {
	return {
		id,
		status,
		definition: {
			questions: questions.map(question => ({ id: question, header: question, options: [] })),
		},
	};
}

function attempt<T>(action: () => Promise<T>): Promise<T> {
	return Promise.resolve().then(action);
}

/** The behavioral gate every built-in storage adapter must pass. */
export function storageContract(name: string, factory: Factory): void {
	experimentContract(name, factory);
	imageContract(name, factory);
	chatAttachmentContract(name, factory);
	decisionAnswerContract(name, factory);
	decisionInboxContract(name, factory);
	deletionContract(name, factory);
	versionContract(name, factory);
	threadRowsContract(name, factory);
	machineContract(name, factory);
	poolWorkContract(name, factory);
	snapshotCollectionContract(name, factory);
	channelBatchContract(name, factory);
	childChannelContract(name, factory);
	createdFromContract(name, factory);
	plannerAttachmentContract(name, factory);
	plannerHoldContract(name, factory);
	plannerModelChoiceContract(name, factory);
	plannerCatalogContract(name, factory);
	chatThreadContract(name, factory);
	plannerCredentialContract(name, factory);
	machineDatabaseContract(name, factory);
	repositoryLoginContract(name, factory);
	revocationOwedContract(name, factory);
	aiCredentialContract(name, factory);
	copilotAnswerContract(name, factory);
	allowedTeamContract(name, factory);
	githubRefusalContract(name, factory);
	documentRefContract(name, factory);
	githubRevocationContract(name, factory);
	heldLoginContract(name, factory);
	aiUsageContract(name, factory);
	deferredTurnContract(name, factory);
	waitingChatContract(name, factory);
	buildHoldContract(name, factory);
	mcpSessionContract(name, factory);
	mcpInvocationContract(name, factory);
	oauthContract(name, factory);
	leasePeekContract(name, factory);
	userContract(name, factory);
	describe(`${name} storage`, () => {
		it("supports expiring metadata-only sessions for local authentication", async () => {
			let storage = await opened(factory);
			try {
				let now = new Date("2026-01-02T03:04:05.000Z");
				let userId = id("user");
				let sessionId = id("session");
				await storage.users.put({
					id: userId,
					login: "mona",
					avatarUrl: "https://example.test/mona",
					now,
				});
				await storage.sessions.create({
					id: sessionId,
					userId,
					expiresAt: new Date("2026-01-02T04:04:05.000Z"),
					createdAt: now,
				});

				let active = await storage.sessions.get(
					sessionId,
					new Date("2026-01-02T03:30:00.000Z"),
				);
				expect(active).toMatchObject({ id: sessionId, userId });
				expect(
					await storage.sessions.get(sessionId, new Date("2026-01-02T04:04:05.000Z")),
				).toBeUndefined();
				expect(await storage.sessions.deleteExpired(new Date("2026-01-02T05:00:00.000Z")))
					.toBe(1);
				expect(await storage.sessions.get(sessionId, now)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("deletes process-only sessions while preserving durable agent context", async () => {
			let storage = await opened(factory);
			try {
				let { sessionId, channelId, lease } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let claimed = await storage.channels.claimAgentOwner(channelId, sessionId, now);
				await storage.channels.updateAgentContext({
					channelId,
					ownerSessionId: sessionId,
					generation: claimed.generation,
					summary: "durable summary",
					transcriptCursor: 7,
					status: "ready",
					now,
				});
				let reset = await storage.sessions.reset(now, lease, 60_000);
				expect(reset.deleted).toBeGreaterThan(0);
				expect(reset.lease.fencing).toBe(lease.fencing);
				expect(await storage.sessions.get(sessionId, now)).toBeUndefined();
				let saved = await storage.collaboration.load(channelId, now);
				expect(saved!.agent).toMatchObject({
					generation: claimed.generation,
					summary: "durable summary",
					transcriptCursor: 7,
					status: "unavailable",
				});
				expect(saved!.agent!.ownerSessionId).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("preserves encrypted sessions across a fenced reset and clears their Planner ownership", async () => {
			let storage = await opened(factory);
			try {
				let { userId, sessionId, channelId, lease } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let persistentId = id("persistent-session");
				let credentials = {
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				};
				let persistent = {
					id: persistentId,
					userId,
					createdAt: now,
					expiresAt: new Date(now.getTime() + 60_000),
					credentials,
				};
				await storage.sessions.create(persistent);
				let expiredId = id("expired-persistent-session");
				await storage.sessions.create({ ...persistent, id: expiredId, expiresAt: now });
				await storage.channels.claimAgentOwner(channelId, persistentId, now);
				await expect(storage.sessions.reset(now, { ...lease, fencing: lease.fencing + 1 }, 60_000))
					.rejects.toBeInstanceOf(StorageError);
				expect((await storage.channels.readAgent(channelId, now))?.agent?.ownerSessionId).toBe(
					persistentId,
				);
				await storage.sessions.reset(now, lease, 60_000);
				expect(await storage.sessions.get(persistentId, now)).toEqual(persistent);
				expect(await storage.sessions.get(sessionId, now)).toBeUndefined();
				expect(await storage.sessions.get(expiredId, new Date(now.getTime() - 1))).toBeUndefined();
				expect((await storage.channels.readAgent(channelId, now))?.agent?.ownerSessionId)
					.toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("lists every unexpired login whose credentials it keeps sealed, newest first", async () => {
			let storage = await opened(factory);
			try {
				let { userId, sessionId } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let credentials = {
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				};
				let older = {
					id: id("older-session"),
					userId,
					createdAt: new Date(now.getTime() - 60_000),
					expiresAt: new Date(now.getTime() + 60_000),
					credentials,
				};
				let newer = { ...older, id: id("newer-session"), createdAt: now };
				await storage.sessions.create(older);
				await storage.sessions.create(newer);
				await storage.sessions.create({ ...older, id: id("expired-session"), expiresAt: now });
				// Its storage may hold other tests' logins: only this user's are looked at.
				let sealed = async () =>
					(await storage.sessions.sealed(now)).filter(found => found.userId === userId);
				// `userAndChannel`'s own login keeps no credentials: it is a browser's alone.
				expect((await sealed()).map(found => found.id)).not.toContain(sessionId);
				expect(await sealed()).toEqual([newer, older]);
				await storage.sessions.delete(newer.id);
				expect((await sealed()).map(found => found.id)).toEqual([older.id]);
				// GitHub refused this person's authorization since they last signed in: none of theirs is
				// restored, though a row's delete failed, until they sign in again.
				expect(await storage.githubRefusals.refuse(userId, now, older.createdAt)).toBe(true);
				expect(await sealed()).toEqual([]);
				await storage.githubRefusals.signedIn(userId, new Date(now.getTime() + 1));
				expect((await sealed()).map(found => found.id)).toEqual([older.id]);
			} finally {
				await storage.close();
			}
		});

		it("rotates a login's credentials with a lease only while that lease is held", async () => {
			let storage = await opened(factory);
			try {
				let { userId, lease } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let sessionId = id("fenced-session");
				let credentials = {
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				};
				await storage.sessions.create({
					id: sessionId,
					userId,
					createdAt: now,
					expiresAt: new Date(now.getTime() + 60_000),
					credentials,
				});
				let next = { ...credentials, ciphertext: new Uint8Array(64).fill(3), revision: 2 };
				// A lease another process took since, as its fencing says, rotates nothing.
				await expect(
					storage.sessions.rotate(sessionId, 1, next, { ...lease, fencing: lease.fencing + 1 }),
				).rejects.toMatchObject({ failure: "unavailable" });
				expect((await storage.sessions.get(sessionId, now))?.credentials).toEqual(credentials);
				expect(await storage.sessions.rotate(sessionId, 1, next, lease)).toBe(true);
				expect((await storage.sessions.get(sessionId, now))?.credentials).toEqual(next);
				// The revision is checked as without a lease.
				expect(await storage.sessions.rotate(sessionId, 1, next, lease)).toBe(false);
			} finally {
				await storage.close();
			}
		});

		it("deletes the logins of a person GitHub's refusal still standing covers, while the lease is held, and says which it holds no more", async () => {
			let storage = await opened(factory);
			try {
				// `userAndChannel` signs them in a day earlier too.
				let { userId, sessionId: first, lease } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let later = (ms: number) => new Date(now.getTime() + ms);
				let login = async (name: string, createdAt: Date) => {
					let sessionId = id(name);
					await storage.sessions.create({
						id: sessionId,
						userId,
						createdAt,
						expiresAt: later(600_000),
					});
					return sessionId;
				};
				let early = await login("early-session", now);
				let late = await login("late-session", later(2_000));
				let kept = async (sessionId: string) => !!await storage.sessions.get(sessionId, now);
				let gone = id("gone-session");
				let held = [early, late, gone];
				// No refusal: nothing ends, and only one never stored is gone.
				expect(await storage.sessions.deleteRefusedOf(userId, held, { lease })).toEqual({
					deleted: [],
					absent: [gone],
				});
				expect(await storage.githubRefusals.refuse(userId, later(1_000), later(-1))).toBe(true);
				// Past the lease, nothing.
				await expect(
					storage.sessions.deleteRefusedOf(userId, held, {
						lease: { ...lease, fencing: lease.fencing + 1 },
					}),
				).rejects.toMatchObject({ failure: "unavailable" });
				expect(await kept(early)).toBe(true);
				// Bounded by a time before the early login began, only the one before it.
				expect(
					(await storage.sessions.deleteRefusedOf(userId, held, { lease, notAfter: later(-1) }))
						.deleted,
				).toEqual([first]);
				// The refusal covers the early login, not the one begun after it was recorded.
				expect(await storage.sessions.deleteRefusedOf(userId, held, { lease })).toEqual({
					deleted: [early],
					absent: [gone],
				});
				expect(await kept(early)).toBe(false);
				expect(await kept(late)).toBe(true);
				expect(await storage.sessions.deleteRefusedOf(userId, [early], { lease })).toEqual({
					deleted: [],
					absent: [early],
				});
			} finally {
				await storage.close();
			}
		});

		it("rotates encrypted credentials by revision without recreating deleted sessions", async () => {
			let storage = await opened(factory);
			try {
				let { userId } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let sessionId = id("persistent-session");
				let credentials = {
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				};
				await storage.sessions.create({
					id: sessionId,
					userId,
					createdAt: now,
					expiresAt: new Date(now.getTime() + 60_000),
					credentials,
				});
				let next = { ...credentials, ciphertext: new Uint8Array(64).fill(3), revision: 2 };
				expect(await storage.sessions.rotate(sessionId, 1, next)).toBe(true);
				expect(
					await storage.sessions.rotate(sessionId, 1, {
						...next,
						ciphertext: new Uint8Array(64).fill(4),
					}),
				).toBe(false);
				expect((await storage.sessions.get(sessionId, now))?.credentials).toEqual(next);
				// Rotated with when it was made, it is taken as made then, in the same write.
				let earlier = new Date(now.getTime() - 60_000);
				let moved = { ...next, ciphertext: new Uint8Array(64).fill(5), revision: 3 };
				expect(await storage.sessions.rotate(sessionId, 2, moved, undefined, earlier)).toBe(true);
				let rotated = await storage.sessions.get(sessionId, now);
				expect(rotated?.createdAt).toEqual(earlier);
				expect(rotated?.credentials).toEqual(moved);
				await storage.sessions.delete(sessionId);
				expect(await storage.sessions.rotate(sessionId, 3, { ...moved, revision: 4 })).toBe(false);
				expect(await storage.sessions.get(sessionId, now)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("seals a login again only while no renewal claims its refresh token, leaving a claimed one as the renewal found it", async () => {
			let storage = await opened(factory);
			try {
				let { userId } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let sessionId = id("resealed-session");
				let credentials = {
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				};
				await storage.sessions.create({
					id: sessionId,
					userId,
					createdAt: now,
					expiresAt: new Date(now.getTime() + 60_000),
					credentials,
				});
				let claim = new Uint8Array(48).fill(9);
				expect(await storage.sessions.present(sessionId, 1, claim, undefined, now)).toBe(true);
				// A renewal presents revision 1's refresh token: sealing it again changes nothing.
				let again = { ...credentials, ciphertext: new Uint8Array(64).fill(3), revision: 2 };
				expect(await storage.sessions.reseal(sessionId, 1, again)).toBe("claimed");
				let kept = await storage.sessions.get(sessionId, now);
				expect(kept?.credentials).toEqual(credentials);
				expect(kept?.presented).toEqual(claim);
				// So the renewal stores what GitHub gave it.
				let renewed = { ...credentials, ciphertext: new Uint8Array(64).fill(4), revision: 2 };
				expect(await storage.sessions.rotate(sessionId, 1, renewed)).toBe(true);
				// A revision storage keeps no more is sealed again nowhere.
				expect(await storage.sessions.reseal(sessionId, 1, again)).toBe(false);
				// Unclaimed, it is sealed again as the next revision.
				let moved = { ...renewed, ciphertext: new Uint8Array(64).fill(5), revision: 3 };
				expect(await storage.sessions.reseal(sessionId, 2, moved)).toBe(true);
				expect((await storage.sessions.get(sessionId, now))?.credentials).toEqual(moved);
			} finally {
				await storage.close();
			}
		});

		it("deletes a login under a lease only while that lease is held, so the process that took it over keeps what it restored", async () => {
			let storage = await opened(factory);
			try {
				let { userId } = await userAndChannel(storage);
				let now = new Date();
				let login = async (sessionId: string) => {
					await storage.sessions.create({
						id: sessionId,
						userId,
						createdAt: now,
						expiresAt: new Date(now.getTime() + 60_000),
						credentials: {
							secretHash: new Uint8Array(32).fill(1),
							ciphertext: new Uint8Array(64).fill(2),
							revision: 1,
						},
					});
					return sessionId;
				};
				let name = id("writer");
				let first = (await storage.leases.acquire(name, "leaving", 60_000))!;
				let signedOut = await login(id("signed-out-session"));
				let kept = await login(id("kept-session"));
				expect(await storage.sessions.delete(signedOut, first)).toBe(true);
				expect(await storage.sessions.get(signedOut, now)).toBeUndefined();
				expect(await storage.leases.release(first)).toBe(true);
				let next = (await storage.leases.acquire(name, "taking", 60_000))!;
				await expect(storage.sessions.delete(kept, first)).rejects.toMatchObject({
					failure: "unavailable",
				});
				expect(await storage.sessions.get(kept, now)).toBeDefined();
				expect(await storage.sessions.delete(kept, next)).toBe(true);
				expect(await storage.sessions.get(kept, now)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("reports whether adding a project changed navigation and keeps its original order", async () => {
			let storage = await opened(factory);
			try {
				let now = new Date("2026-01-02T03:04:05.000Z");
				let userId = id("user");
				await storage.users.put({
					id: userId,
					login: "mona",
					avatarUrl: "https://example.test/mona",
					now,
				});
				let first = await storage.navigation.addProject({
					userId,
					repositoryId: "R_first",
					repositoryOwner: "githubnext",
					repositoryName: "chopin",
					now,
				});
				let second = await storage.navigation.addProject({
					userId,
					repositoryId: "R_second",
					repositoryOwner: "githubnext",
					repositoryName: "second",
					now: new Date(now.getTime() + 1),
				});
				let repeated = await storage.navigation.addProject({
					userId,
					repositoryId: "R_first",
					repositoryOwner: "githubnext",
					repositoryName: "chopin",
					now: new Date(now.getTime() + 2),
				});

				expect(first.added).toBe(true);
				expect(second.added).toBe(true);
				expect(repeated).toEqual({ project: first.project, added: false });
				expect((await storage.navigation.projects(userId)).map(project => project.repositoryId))
					.toEqual(["R_first", "R_second"]);
				expect(await storage.navigation.snapshot(userId)).toMatchObject({
					projects: [{ repositoryId: "R_first" }, { repositoryId: "R_second" }],
					navigation: undefined,
					lastDocumentRepositoryId: undefined,
				});
			} finally {
				await storage.close();
			}
		});

		it("removes a project, forgetting the last document only when it is in that repository", async () => {
			let storage = await opened(factory);
			try {
				let now = new Date("2026-01-02T03:04:05.000Z");
				let { userId, channelId, repositoryId } = await userAndChannel(storage);
				let channel = (await storage.channels.get(channelId))!;
				for (let [id, name] of [[repositoryId, channel.repositoryName], ["R_other", "other"]]) {
					await storage.navigation.addProject({
						userId,
						repositoryId: id!,
						repositoryOwner: channel.repositoryOwner,
						repositoryName: name!,
						now,
					});
				}
				let visited = await storage.navigation.setLastDocument(userId, channelId, now);

				// Another repository: the last document stays.
				expect(await storage.navigation.removeProject(userId, "R_other", now)).toBe(true);
				expect(await storage.navigation.get(userId)).toEqual(visited);
				expect(await storage.navigation.removeProject(userId, "R_other", now)).toBe(false);

				// The last document's own repository: it is forgotten, with a new revision.
				let later = new Date(now.getTime() + 1);
				expect(await storage.navigation.removeProject(userId, repositoryId, later)).toBe(true);
				expect(await storage.navigation.projects(userId)).toEqual([]);
				expect(await storage.navigation.get(userId)).toMatchObject({
					lastDocumentId: undefined,
					revision: visited.revision + 1,
				});

				// Visiting one of its documents adds it back.
				await storage.navigation.recordVisit({
					userId,
					repositoryId,
					repositoryOwner: channel.repositoryOwner,
					repositoryName: channel.repositoryName,
					documentId: channelId,
					now: later,
				});
				expect((await storage.navigation.projects(userId)).map(value => value.repositoryId))
					.toEqual([repositoryId]);
			} finally {
				await storage.close();
			}
		});

		it("stores the last document with a monotonic navigation revision", async () => {
			let storage = await opened(factory);
			try {
				let now = new Date("2026-01-02T03:04:05.000Z");
				let { userId, channelId } = await userAndChannel(storage);
				let first = await storage.navigation.setLastDocument(userId, channelId, now);
				let repeated = await storage.navigation.setLastDocument(userId, channelId, now);

				expect(first.revision).toBe(0);
				expect(repeated).toEqual({ ...first, revision: 1 });
				expect(await storage.navigation.get(userId)).toEqual(repeated);
				expect(await storage.navigation.snapshot(userId)).toEqual(expect.objectContaining({
					navigation: expect.objectContaining(repeated),
					lastDocumentRepositoryId: expect.any(String),
				}));
				expect(
					await storage.navigation.setLastDocumentIfCurrent(
						userId,
						repeated.revision + 1,
						undefined,
						new Date(now.getTime() + 1),
					),
				).toEqual({ navigation: repeated, updated: false });
				expect(
					await storage.navigation.setLastDocumentIfCurrent(
						userId,
						repeated.revision,
						undefined,
						new Date(now.getTime() + 2),
					),
				).toMatchObject({ navigation: { lastDocumentId: undefined }, updated: true });
			} finally {
				await storage.close();
			}
		});

		it("rejects a last document that does not exist", async () => {
			let storage = await opened(factory);
			try {
				let { userId } = await userAndChannel(storage);
				await expect(storage.navigation.setLastDocument(
					userId,
					id("missing-channel"),
					new Date("2026-01-02T03:04:05.000Z"),
				)).rejects.toMatchObject({ failure: "missing" });
				expect(await storage.navigation.get(userId)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("records a deep-link visit without adding a project when its document is missing", async () => {
			let storage = await opened(factory);
			try {
				let { userId } = await userAndChannel(storage);
				await expect(storage.navigation.recordVisit({
					userId,
					repositoryId: "R_missing",
					repositoryOwner: "githubnext",
					repositoryName: "missing",
					documentId: id("missing-channel"),
					now: new Date("2026-01-02T03:04:05.000Z"),
				})).rejects.toMatchObject({ failure: "missing" });
				expect(await storage.navigation.projects(userId)).toEqual([]);
				expect(await storage.navigation.get(userId)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("rejects a deep-link visit whose document belongs to another repository", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId } = await userAndChannel(storage);
				await expect(storage.navigation.recordVisit({
					userId,
					repositoryId: id("other-repository"),
					repositoryOwner: "githubnext",
					repositoryName: "other",
					documentId: channelId,
					now: new Date("2026-01-02T03:04:05.000Z"),
				})).rejects.toMatchObject({ failure: "missing" });
				expect(await storage.navigation.projects(userId)).toEqual([]);
				expect(await storage.navigation.get(userId)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("adds a project and records a deep-link visit together", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, repositoryId } = await userAndChannel(storage);
				let saved = await storage.navigation.recordVisit({
					userId,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					documentId: channelId,
					now: new Date("2026-01-02T03:04:05.000Z"),
				});
				expect(saved.lastDocumentId).toBe(channelId);
				expect(await storage.navigation.projects(userId)).toMatchObject([{ repositoryId }]);
				expect(await storage.navigation.firstDocument(userId, [repositoryId])).toBe(channelId);
				expect(await storage.navigation.firstDocument(userId, ["R_unavailable"]))
					.toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("lists only a repository's channels in stable order", async () => {
			let storage = await opened(factory);
			try {
				let { userId, repositoryId } = await userAndChannel(storage);
				let other = id("repository");
				await storage.channels.create({
					id: id("other-channel"),
					repositoryId: other,
					repositoryOwner: "elsewhere",
					repositoryName: "private",
					title: "Not this repository",
					createdBy: userId,
					now: new Date("2026-01-03T03:04:05.000Z"),
				});

				let page = await storage.channels.list(repositoryId, 20);
				expect(page.channels).toHaveLength(1);
				expect(page.channels[0]!.repositoryId).toBe(repositoryId);
				expect(page.next).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("stores only one level of repository-local child channels", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId: parentChannelId, repositoryId } = await userAndChannel(storage);
				let emptyParentChildId = id("empty-parent-child");
				await expect(storage.channels.create({
					id: emptyParentChildId,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Invalid child",
					createdBy: userId,
					parentChannelId: "",
					now: new Date("2026-01-03T02:04:05.000Z"),
				})).rejects.toMatchObject({
					failure: "missing",
					message: "parent channel id is required",
				});
				expect(await storage.channels.get(emptyParentChildId)).toBeUndefined();

				let childId = id("child-channel");
				let child = await storage.channels.create({
					id: childId,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Research report",
					createdBy: userId,
					parentChannelId,
					now: new Date("2026-01-03T03:04:05.000Z"),
					initial: {
						generation: id("generation"),
						epoch: "epoch-child",
						source: "# Research report\n",
						sourceHash: "sha256:child",
						document: new Uint8Array([1, 2, 3]),
						sidecar: { version: 1, revision: 0 },
					},
				});

				expect(child.parentChannelId).toBe(parentChannelId);
				expect((await storage.channels.get(childId))?.parentChannelId).toBe(parentChannelId);
				expect((await storage.channels.list(repositoryId, 20)).channels)
					.toContainEqual(child);
				let stored = await storage.collaboration.load(childId, child.createdAt);
				expect(stored?.channel.parentChannelId).toBe(parentChannelId);
				expect(stored?.snapshot).toMatchObject({
					channelId: childId,
					epoch: "epoch-child",
					source: "# Research report\n",
				});

				await expect(storage.channels.create({
					id: id("cross-repository-child"),
					repositoryId: id("other-repository"),
					repositoryOwner: "githubnext",
					repositoryName: "other",
					title: "Cross-repository child",
					createdBy: userId,
					parentChannelId,
					now: new Date("2026-01-04T03:04:05.000Z"),
				})).rejects.toMatchObject({ failure: "conflict" });
				await expect(storage.channels.create({
					id: id("grandchild-channel"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Nested child",
					createdBy: userId,
					parentChannelId: childId,
					now: new Date("2026-01-04T03:04:05.000Z"),
				})).rejects.toMatchObject({ failure: "conflict" });

				// A child goes only with its parent, and deleting the parent takes it, archived or not.
				let lease = await testLease(storage);
				await expect(storage.channels.delete({ id: childId, lease }))
					.rejects.toMatchObject({ failure: "conflict" });
				expect(await storage.channels.get(childId)).toBeDefined();
				await storage.channels.archive({
					id: parentChannelId,
					now: new Date("2026-01-05T03:04:05.000Z"),
					lease,
				});
				let deleted = await storage.channels.delete({ id: parentChannelId, lease });
				expect(deleted.map(item => item.id)).toEqual([parentChannelId, childId]);
				expect(deleted[1]).toMatchObject({ parentChannelId, title: "Research report" });
				expect(await storage.channels.get(parentChannelId)).toBeUndefined();
				expect(await storage.channels.get(childId)).toBeUndefined();
				expect(await storage.collaboration.load(childId, new Date())).toBeUndefined();
				expect((await storage.channels.list(repositoryId, 20, undefined, undefined, true))
					.channels.map(item => item.id)).not.toContain(childId);
			} finally {
				await storage.close();
			}
		});

		it("lists child channels in their parent's catalogue state across pagination", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId: activeParentId, repositoryId } = await userAndChannel(storage);
				let archivedChild = await storage.channels.create({
					id: id("archived-child"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Archived child of active parent",
					createdBy: userId,
					parentChannelId: activeParentId,
					now: new Date("2026-01-03T03:04:05.000Z"),
				});
				archivedChild = (await storage.channels.archive({
					id: archivedChild.id,
					now: new Date("2026-01-04T03:04:05.000Z"),
					lease: await testLease(storage),
				})).channel;
				let archivedParent = await storage.channels.create({
					id: id("archived-parent"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Archived parent",
					createdBy: userId,
					now: new Date("2026-01-05T03:04:05.000Z"),
				});
				let activeChild = await storage.channels.create({
					id: id("active-child"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Active child of archived parent",
					createdBy: userId,
					parentChannelId: archivedParent.id,
					now: new Date("2026-01-06T03:04:05.000Z"),
				});
				archivedParent = (await storage.channels.archive({
					id: archivedParent.id,
					now: new Date("2026-01-07T03:04:05.000Z"),
					lease: await testLease(storage),
				})).channel;

				let first = await storage.channels.list(repositoryId, 1);
				expect(first.channels.map(channel => channel.id)).toEqual([archivedChild.id]);
				expect(first.next).toBeDefined();
				let second = await storage.channels.list(repositoryId, 1, first.next);
				expect(second.channels.map(channel => channel.id)).toEqual([activeParentId]);
				expect(second.next).toBeUndefined();

				let inclusive = await storage.channels.list(
					repositoryId,
					20,
					undefined,
					undefined,
					true,
				);
				expect(new Set(inclusive.channels.map(channel => channel.id))).toEqual(
					new Set([
						activeParentId,
						archivedChild.id,
						archivedParent.id,
						activeChild.id,
					]),
				);
			} finally {
				await storage.close();
			}
		});

		it("counts unanswered decisions from committed question records", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, repositoryId, lease } = await userAndChannel(storage);
				let commit = async (target: string, sidecar: JsonValue, expectedRevision = 0) =>
					storage.collaboration.commit({
						channelId: target,
						lease,
						expectedRevision,
						operationId: id("decisions"),
						epoch: "epoch-decisions",
						sidecar,
						events: [],
						now: new Date("2026-01-06T03:04:05.000Z"),
					});
				let channel = async (input: {
					title: string;
					parentChannelId?: string;
					repository?: string;
				}) =>
					storage.channels.create({
						id: id("decision-channel"),
						repositoryId: input.repository ?? repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						title: input.title,
						createdBy: userId,
						...(input.parentChannelId ? { parentChannelId: input.parentChannelId } : {}),
						now: new Date("2026-01-03T03:04:05.000Z"),
					});

				expect((await storage.channels.get(channelId))?.unansweredDecisions).toBe(0);
				expect(await storage.channels.unansweredDecisions(repositoryId)).toBe(0);

				await commit(channelId, {
					questions: [
						decisionRecord("open", "open", "a", "b"),
						decisionRecord("answered", "answered", "c"),
						decisionRecord("discarded", "discarded", "d"),
					],
				});
				let child = await channel({ title: "Child decisions", parentChannelId: channelId });
				await commit(child.id, { questions: [decisionRecord("reopened", "reopened", "e")] });
				let archivedChild = await channel({
					title: "Archived child decisions",
					parentChannelId: channelId,
				});
				await commit(archivedChild.id, { questions: [decisionRecord("open", "open", "f")] });
				await storage.channels.archive({
					id: archivedChild.id,
					now: new Date("2026-01-07T03:04:05.000Z"),
					lease: await testLease(storage),
				});
				let archived = await channel({ title: "Archived decisions" });
				await commit(archived.id, { questions: [decisionRecord("open", "open", "g", "h", "i")] });
				await storage.channels.archive({
					id: archived.id,
					now: new Date("2026-01-07T03:04:05.000Z"),
					lease: await testLease(storage),
				});
				let elsewhere = await channel({ title: "Elsewhere", repository: id("repository") });
				await commit(elsewhere.id, { questions: [decisionRecord("open", "open", "j")] });

				expect((await storage.channels.get(channelId))?.unansweredDecisions).toBe(2);
				expect((await storage.channels.get(child.id))?.unansweredDecisions).toBe(1);
				expect((await storage.channels.get(archived.id))?.unansweredDecisions).toBe(3);
				let listed = await storage.channels.list(repositoryId, 1);
				let pages = [...listed.channels];
				while (listed.next) {
					listed = await storage.channels.list(repositoryId, 1, listed.next);
					pages.push(...listed.channels);
				}
				expect(Object.fromEntries(pages.map(item => [item.id, item.unansweredDecisions])))
					.toEqual({ [channelId]: 2, [child.id]: 1, [archivedChild.id]: 1 });
				expect(await storage.channels.unansweredDecisions(repositoryId)).toBe(4);
				let requested = await storage.channels.unansweredDecisionCounts(repositoryId, [
					channelId,
					child.id,
					archived.id,
					elsewhere.id,
					id("missing-channel"),
				]);
				expect(requested.toSorted((a, b) => a.channelId.localeCompare(b.channelId))).toEqual(
					[
						{ channelId, revision: 1, unansweredDecisions: 2 },
						{ channelId: child.id, revision: 1, unansweredDecisions: 1 },
						{ channelId: archived.id, revision: 1, unansweredDecisions: 3 },
					].toSorted((a, b) => a.channelId.localeCompare(b.channelId)),
				);
				expect(await storage.channels.unansweredDecisionCounts(repositoryId, [])).toEqual([]);

				await storage.collaboration.replace({
					channelId: child.id,
					lease,
					expectedRevision: 1,
					operationId: id("decisions-replace"),
					generation: id("generation"),
					epoch: "epoch-replaced",
					source: "# Replaced\n",
					sourceHash: "sha256:replaced",
					document: new Uint8Array([1]),
					sidecar: { questions: [decisionRecord("reopened", "answered", "e")] },
					now: new Date("2026-01-08T03:04:05.000Z"),
				});
				await commit(channelId, { questions: [decisionRecord("open", "open", "a")] }, 1);
				await commit(channelId, { version: 1 }, 2);

				expect((await storage.channels.get(child.id))?.unansweredDecisions).toBe(0);
				expect((await storage.channels.get(channelId))?.unansweredDecisions).toBe(0);
				expect(await storage.channels.unansweredDecisions(repositoryId)).toBe(1);
				await storage.channels.archive({
					id: channelId,
					now: new Date("2026-01-09T03:04:05.000Z"),
					lease: await testLease(storage),
				});
				expect(await storage.channels.unansweredDecisions(repositoryId)).toBe(0);
			} finally {
				await storage.close();
			}
		});

		it("lists the top-level documents whose latest build is still going", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, repositoryId, lease } = await userAndChannel(storage);
				let build = (state: string) => ({ id: id("build"), state, machineId: "M_laptop" });
				let commit = (target: string, sidecar: JsonValue, expectedRevision = 0) =>
					storage.collaboration.commit({
						channelId: target,
						lease,
						expectedRevision,
						operationId: id("builds"),
						epoch: "epoch-builds",
						sidecar,
						events: [],
						now: new Date("2026-01-06T03:04:05.000Z"),
					});
				let channel = (title: string, parentChannelId?: string) =>
					storage.channels.create({
						id: id("build-channel"),
						repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						title,
						createdBy: userId,
						...(parentChannelId ? { parentChannelId } : {}),
						now: new Date("2026-01-03T03:04:05.000Z"),
					});
				await commit(channelId, { builds: [build("failed"), build("queued")] });
				let running = await channel("Running");
				await commit(running.id, { builds: [build("running")] });
				let ended = await channel("Ended");
				await commit(ended.id, { builds: [build("queued"), build("stopped")] });
				let none = await channel("No builds");
				await commit(none.id, { questions: [] });
				let child = await channel("Child", channelId);
				await commit(child.id, { builds: [build("queued")] });
				let archived = await channel("Archived");
				await commit(archived.id, { builds: [build("starting")] });
				await storage.channels.archive({
					id: archived.id,
					now: new Date("2026-01-07T03:04:05.000Z"),
					lease: await testLease(storage),
				});
				let ids = async () => (await storage.channels.building()).map(value => value.id);
				let listed = await storage.channels.building();
				expect(listed).toEqual(
					expect.arrayContaining([channelId, running.id, archived.id].map(value => ({
						id: value,
						machineId: "M_laptop",
					}))),
				);
				for (let value of [ended.id, none.id, child.id]) expect(await ids()).not.toContain(value);
				await commit(channelId, { builds: [build("queued"), build("failed")] }, 1);
				expect(await ids()).not.toContain(channelId);
			} finally {
				await storage.close();
			}
		});

		it("archives and restores channels without hiding direct reads", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, repositoryId } = await userAndChannel(storage);
				let original = (await storage.channels.get(channelId))!;
				let fallback = await storage.channels.create({
					id: id("fallback-channel"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Fallback plan",
					createdBy: userId,
					now: new Date("2026-01-01T03:04:05.000Z"),
				});
				await storage.navigation.recordVisit({
					userId,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					documentId: channelId,
					now: original.updatedAt,
				});

				let archived = await storage.channels.archive({
					id: channelId,
					now: original.updatedAt,
					lease: await testLease(storage),
				});
				expect(archived).toMatchObject({
					changed: true,
					channel: {
						id: channelId,
						title: original.title,
						slug: original.slug,
						revision: original.revision,
					},
				});
				expect(archived.channel.updatedAt.getTime()).toBeGreaterThan(original.updatedAt.getTime());
				expect(archived.channel.archivedAt).toEqual(archived.channel.updatedAt);
				expect(
					await storage.channels.archive({
						id: channelId,
						now: new Date("2026-01-05T03:04:05.000Z"),
						lease: await testLease(storage),
					}),
				).toEqual({ channel: archived.channel, changed: false });

				expect((await storage.channels.list(repositoryId, 1)).channels.map(value => value.id))
					.toEqual([fallback.id]);
				expect(
					(await storage.channels.list(repositoryId, 1, undefined, undefined, true)).channels
						.map(value => value.id),
				).toEqual([channelId]);
				expect((await storage.channels.scan(repositoryId, 1)).channels.map(value => value.id))
					.toEqual([fallback.id]);
				expect(
					(await storage.channels.scan(repositoryId, 1, undefined, true)).channels
						.map(value => value.id),
				).toEqual([channelId]);
				expect((await storage.channels.get(channelId))?.archivedAt)
					.toEqual(archived.channel.archivedAt);
				expect((await storage.channels.resolve(repositoryId, original.slug))?.id).toBe(channelId);
				await expect(storage.channels.rename({
					id: channelId,
					title: original.title,
					now: new Date("2026-01-06T03:04:05.000Z"),
				})).rejects.toMatchObject({ failure: "conflict" });
				await expect(storage.navigation.setLastDocument(
					userId,
					channelId,
					new Date("2026-01-06T03:04:05.000Z"),
				)).rejects.toMatchObject({ failure: "conflict" });
				await expect(storage.navigation.recordVisit({
					userId,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					documentId: channelId,
					now: new Date("2026-01-06T03:04:05.000Z"),
				})).rejects.toMatchObject({ failure: "conflict" });

				let snapshot = await storage.navigation.snapshot(userId);
				expect(snapshot.navigation?.lastDocumentId).toBe(channelId);
				expect(snapshot.lastDocumentRepositoryId).toBeUndefined();
				expect(await storage.navigation.firstDocument(userId, [repositoryId])).toBe(fallback.id);
				expect(
					await storage.navigation.setLastDocumentIfCurrent(
						userId,
						snapshot.navigation?.revision,
						fallback.id,
						new Date("2026-01-06T03:04:05.000Z"),
					),
				).toMatchObject({ navigation: { lastDocumentId: fallback.id }, updated: true });

				let restored = await storage.channels.restore({
					id: channelId,
					now: archived.channel.updatedAt,
				});
				expect(restored.changed).toBe(true);
				expect(restored.channel.archivedAt).toBeUndefined();
				expect(restored.channel.revision).toBe(original.revision);
				expect(restored.channel.updatedAt.getTime())
					.toBeGreaterThan(archived.channel.updatedAt.getTime());
				expect((await storage.channels.list(repositoryId, 1)).channels[0]?.id).toBe(channelId);
				expect(
					await storage.channels.restore({
						id: channelId,
						now: new Date("2026-01-07T03:04:05.000Z"),
					}),
				).toEqual({ channel: restored.channel, changed: false });
			} finally {
				await storage.close();
			}
		});

		it("deletes a document whole, active or archived, and permits clean identity reuse", async () => {
			let storage = await opened(factory);
			try {
				let { userId, sessionId, channelId, repositoryId, lease } = await userAndChannel(storage);
				let operationId = id("delete-operation");
				let workspaceInput = researchWorkspace(channelId, userId, lease, {
					id: id("delete-workspace"),
					idempotencyKey: id("delete-workspace-request"),
					fingerprint: "sha256:delete-workspace",
				});
				let createdWorkspace = await storage.research.create(workspaceInput);
				let confirmation = {
					channelId,
					workspaceId: createdWorkspace.workspace.id,
					turnId: id("delete-turn"),
					messageId: id("delete-member-message"),
					requestId: id("delete-confirmation"),
					fingerprint: "sha256:delete-confirmation",
					confirmedQuery: "Which state must be deleted?",
					confirmedBy: userId,
					now: new Date("2026-01-07T03:05:05.000Z"),
					lease,
				};
				let confirmed = await storage.research.confirm(confirmation);
				let jobInput = backgroundJob(channelId, lease, {
					id: id("delete-job"),
					type: "research-answer",
					targetKey:
						`research-answer:workspace:${workspaceInput.id}:turn:${confirmation.turnId}:answer`,
					idempotencyKey: id("delete-job-request"),
					fingerprint: "sha256:delete-job",
					now: new Date("2026-01-07T03:06:05.000Z"),
					availableAt: new Date("2026-01-07T03:06:05.000Z"),
				});
				let queued = await storage.jobs.enqueue(jobInput);
				let [claimed] = await storage.jobs.claim({
					channelId,
					claimOwner: "delete-worker",
					count: 1,
					ttlMs: 60_000,
					now: new Date("2026-01-07T03:06:06.000Z"),
					lease,
				});
				await storage.jobs.settle({
					channelId,
					jobId: queued.job.id,
					claimOwner: "delete-worker",
					claimGeneration: claimed!.claimGeneration,
					artifact: { answer: "all channel-owned state" },
					now: new Date("2026-01-07T03:06:07.000Z"),
					lease,
				});
				await storage.research.linkJob({
					channelId,
					workspaceId: workspaceInput.id,
					turnId: confirmed.turn.id,
					role: "answer",
					jobId: jobInput.id,
					now: new Date("2026-01-07T03:06:08.000Z"),
					lease,
				});
				let agentMessage = {
					channelId,
					workspaceId: workspaceInput.id,
					id: id("delete-agent-message"),
					turnId: confirmed.turn.id,
					text: "Delete this transcript with its document.",
					sourceJobId: jobInput.id,
					now: new Date("2026-01-07T03:06:09.000Z"),
					lease,
				};
				await storage.research.appendAgentMessage(agentMessage);
				await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 0,
					operationId,
					epoch: "delete-epoch",
					update: new Uint8Array([1, 2, 3]),
					sidecar: { deletion: "seeded" },
					events: [{
						id: id("delete-event"),
						kind: "delete:test",
						payload: { seeded: true },
						createdAt: new Date("2026-01-07T03:07:05.000Z"),
					}],
					now: new Date("2026-01-07T03:07:05.000Z"),
				});
				await storage.collaboration.checkpoint({
					channelId,
					lease,
					expectedRevision: 1,
					generation: id("delete-generation"),
					revision: 1,
					throughSequence: 1,
					epoch: "delete-epoch",
					source: "# Delete me\n",
					sourceHash: "sha256:delete-me",
					document: new Uint8Array([4, 5, 6]),
					sidecar: { deletion: "seeded" },
					createdAt: new Date("2026-01-07T03:08:05.000Z"),
				});
				await storage.channels.claimAgentOwner(
					channelId,
					sessionId,
					new Date("2026-01-07T03:09:05.000Z"),
				);
				await storage.navigation.setLastDocument(
					userId,
					channelId,
					new Date("2026-01-07T03:09:05.000Z"),
				);
				let renamed = await storage.channels.rename({
					id: channelId,
					title: "Launch plan",
					now: new Date("2026-01-08T03:04:05.000Z"),
				});
				// A process that no longer holds the writer lease deletes nothing: all of it or none.
				expect(await storage.leases.release(lease)).toBe(true);
				await expect(storage.channels.delete({ id: channelId, lease }))
					.rejects.toMatchObject({ failure: "conflict" });
				expect(await storage.channels.get(channelId)).toMatchObject({ id: channelId });
				expect((await storage.collaboration.load(channelId, new Date()))?.snapshot)
					.toBeDefined();
				expect(await storage.research.get(channelId, workspaceInput.id)).toBeDefined();
				lease = await testLease(storage);
				// An active document is deleted as it is; a second delete finds nothing.
				expect((await storage.channels.delete({ id: channelId, lease })).map(item => item.id))
					.toEqual([channelId]);
				expect(await storage.channels.delete({ id: channelId, lease })).toEqual([]);

				expect(await storage.channels.get(channelId)).toBeUndefined();
				expect(await storage.channels.resolve(repositoryId, "release-plan")).toBeUndefined();
				expect(await storage.channels.resolve(repositoryId, renamed.channel.slug)).toBeUndefined();
				expect(await storage.collaboration.load(channelId, new Date())).toBeUndefined();
				expect(await storage.channels.readAgent(channelId, new Date())).toBeUndefined();
				expect(await storage.jobs.list(channelId, 10)).toBeUndefined();
				expect(await storage.jobs.get(channelId, jobInput.id)).toBeUndefined();
				expect(await storage.research.list(channelId, 10)).toEqual([]);
				expect(await storage.research.get(channelId, workspaceInput.id)).toBeUndefined();
				expect((await storage.navigation.get(userId))?.lastDocumentId).toBeUndefined();
				expect((await storage.navigation.snapshot(userId)).lastDocumentRepositoryId)
					.toBeUndefined();

				let recreated = await storage.channels.create({
					id: channelId,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Release plan",
					createdBy: userId,
					now: new Date("2026-01-10T03:04:05.000Z"),
				});
				expect(recreated).toMatchObject({ id: channelId, slug: "release-plan", revision: 0 });
				expect(recreated.archivedAt).toBeUndefined();
				let aliasReuse = await storage.channels.create({
					id: id("alias-reuse-channel"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Launch plan",
					createdBy: userId,
					now: new Date("2026-01-10T03:04:06.000Z"),
				});
				expect(aliasReuse.slug).toBe("launch-plan");
				let clean = (await storage.collaboration.load(channelId, new Date()))!;
				expect(clean).toMatchObject({
					latestSequence: 0,
					snapshot: undefined,
					updates: [],
					events: [],
					sidecar: null,
					agent: undefined,
				});
				expect(
					await storage.collaboration.commit({
						channelId,
						lease,
						expectedRevision: 0,
						operationId,
						epoch: "recreated-epoch",
						events: [],
						now: new Date("2026-01-10T03:05:05.000Z"),
					}),
				).toEqual({ revision: 1, sequence: 1, repeated: false });

				let recreatedWorkspace = await storage.research.create({
					...workspaceInput,
					lease,
					now: new Date("2026-01-10T03:06:05.000Z"),
				});
				expect(recreatedWorkspace.repeated).toBe(false);
				let recreatedConfirmation = await storage.research.confirm({
					...confirmation,
					lease,
					now: new Date("2026-01-10T03:06:06.000Z"),
				});
				expect(recreatedConfirmation.repeated).toBe(false);
				let recreatedJob = await storage.jobs.enqueue({
					...jobInput,
					lease,
					availableAt: new Date("2026-01-10T03:06:07.000Z"),
					now: new Date("2026-01-10T03:06:07.000Z"),
				});
				expect(recreatedJob.repeated).toBe(false);
				expect((await storage.jobs.get(channelId, jobInput.id))?.artifact).toBeUndefined();
				expect(
					(await storage.research.linkJob({
						channelId,
						workspaceId: workspaceInput.id,
						turnId: confirmation.turnId,
						role: "answer",
						jobId: jobInput.id,
						now: new Date("2026-01-10T03:06:08.000Z"),
						lease,
					})).repeated,
				).toBe(false);
				expect(
					(await storage.research.appendAgentMessage({
						...agentMessage,
						lease,
						now: new Date("2026-01-10T03:06:09.000Z"),
					})).repeated,
				).toBe(false);
			} finally {
				await storage.close();
			}
		});

		it("renames channel metadata without advancing its collaboration revision", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease, repositoryId } = await userAndChannel(storage);
				let before = await storage.channels.get(channelId);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let renamed = await storage.channels.rename({
					id: channelId,
					title: "Launch plan",
					now,
				});

				expect(renamed).toMatchObject({ changed: true, channel: { title: "Launch plan" } });
				expect(renamed.channel.updatedAt).toEqual(now);
				expect(renamed.channel.revision).toBe(before!.revision);
				expect((await storage.channels.list(repositoryId, 20, undefined, "launch")).channels)
					.toHaveLength(1);
				expect((await storage.channels.list(repositoryId, 20, undefined, "release")).channels)
					.toEqual([]);
				await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: id("operation"),
					epoch: "epoch-1",
					events: [],
					now: new Date("2026-01-02T12:00:00.000Z"),
				});
				expect((await storage.channels.get(channelId))!.updatedAt).toEqual(now);

				let repeated = await storage.channels.rename({
					id: channelId,
					title: "Launch plan",
					now: new Date("2026-01-04T03:04:05.000Z"),
				});
				expect(repeated.changed).toBe(false);
				expect(repeated.channel.updatedAt).toEqual(now);
			} finally {
				await storage.close();
			}
		});

		it("keeps when a document's Planner was last reset, each reset after the one before", async () => {
			let storage = await opened(factory);
			try {
				let { channelId } = await userAndChannel(storage);
				expect(await storage.channels.plannerReset(channelId)).toBeUndefined();
				let now = new Date("2026-01-03T03:04:05.000Z");
				await storage.channels.markPlannerReset(channelId, now);
				expect(await storage.channels.plannerReset(channelId)).toEqual(now);
				// Another in the same moment, or with a clock behind, still reads as a new reset.
				await storage.channels.markPlannerReset(channelId, new Date("2026-01-02T00:00:00.000Z"));
				expect(await storage.channels.plannerReset(channelId))
					.toEqual(new Date("2026-01-03T03:04:05.001Z"));
				await storage.channels.markPlannerReset(channelId, new Date("2026-01-04T00:00:00.000Z"));
				expect(await storage.channels.plannerReset(channelId))
					.toEqual(new Date("2026-01-04T00:00:00.000Z"));
				await expect(
					storage.channels.markPlannerReset("01ARZ3NDEKTSV4RRFFQ69G5FAV", now),
				).rejects.toMatchObject({ failure: "missing" });
				expect(await storage.channels.plannerReset("01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("keeps a document's Full width with the document, readable column by default", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, repositoryId } = await userAndChannel(storage);
				let before = (await storage.channels.get(channelId))!;
				expect(before.fullWidth).toBeUndefined();

				let now = new Date("2026-01-03T03:04:05.000Z");
				let widened = await storage.channels.setFullWidth({ id: channelId, fullWidth: true, now });
				expect(widened.changed).toBe(true);
				expect(widened.channel.fullWidth).toBe(true);
				expect(widened.channel.updatedAt).toEqual(now);
				expect(widened.channel.revision).toBe(before.revision);
				expect(widened.channel.slug).toBe(before.slug);
				expect((await storage.channels.get(channelId))!.fullWidth).toBe(true);
				expect(
					(await storage.channels.list(repositoryId, 20)).channels.find(channel =>
						channel.id === channelId
					)?.fullWidth,
				).toBe(true);

				let repeated = await storage.channels.setFullWidth({
					id: channelId,
					fullWidth: true,
					now: new Date("2026-01-04T03:04:05.000Z"),
				});
				expect(repeated.changed).toBe(false);
				expect(repeated.channel.updatedAt).toEqual(now);

				let narrowed = await storage.channels.setFullWidth({
					id: channelId,
					fullWidth: false,
					now: new Date("2026-01-05T03:04:05.000Z"),
				});
				expect(narrowed.changed).toBe(true);
				expect(narrowed.channel.fullWidth).toBeUndefined();
				expect((await storage.channels.get(channelId))!.fullWidth).toBeUndefined();

				await storage.channels.archive({
					id: channelId,
					now: new Date("2026-01-06T00:00:00Z"),
					lease: await testLease(storage),
				});
				await expect(storage.channels.setFullWidth({
					id: channelId,
					fullWidth: true,
					now: new Date("2026-01-07T00:00:00Z"),
				})).rejects.toMatchObject({ failure: "conflict" });
				await expect(storage.channels.setFullWidth({
					id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
					fullWidth: true,
					now,
				})).rejects.toMatchObject({ failure: "missing" });
			} finally {
				await storage.close();
			}
		});

		it("publishes searchable document descriptions without changing document recency", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease, repositoryId } = await userAndChannel(storage);
				let before = (await storage.channels.get(channelId))!;
				let first = await storage.channels.publishDescription({
					channelId,
					description: "RFC about payment migration",
					planRevision: 3,
					sourceHash: `sha256:${"a".repeat(64)}`,
					generatorVersion: 1,
					jobId: id("description-job"),
					now: new Date("2026-01-03T03:04:05.000Z"),
					lease,
				});
				expect(first).toMatchObject({
					changed: true,
					channel: {
						description: {
							value: "RFC about payment migration",
							revision: 1,
							planRevision: 3,
							generatorVersion: 1,
						},
					},
				});
				expect(first.channel.revision).toBe(before.revision);
				expect(first.channel.updatedAt).toEqual(before.updatedAt);
				expect((await storage.channels.get(channelId))?.description).toEqual(
					first.channel.description,
				);
				expect((await storage.channels.resolve(repositoryId, before.slug))?.description)
					.toEqual(first.channel.description);
				expect((await storage.channels.list(repositoryId, 20, undefined, "PAYMENT")).channels)
					.toHaveLength(1);
				expect((await storage.channels.scan(repositoryId, 20)).channels[0]?.description)
					.toEqual(first.channel.description);
				expect((await storage.collaboration.load(channelId, new Date()))?.channel.description)
					.toEqual(first.channel.description);

				let repeated = await storage.channels.publishDescription({
					channelId,
					description: "RFC about payment migration",
					planRevision: 3,
					sourceHash: `sha256:${"a".repeat(64)}`,
					generatorVersion: 1,
					jobId: first.channel.description!.jobId,
					now: new Date("2026-01-04T03:04:05.000Z"),
					lease,
				});
				expect(repeated).toEqual({ channel: first.channel, changed: false });

				let newer = await storage.channels.publishDescription({
					channelId,
					description: "Plan for payment migration",
					planRevision: 4,
					sourceHash: `sha256:${"b".repeat(64)}`,
					generatorVersion: 1,
					jobId: id("description-job"),
					now: new Date("2026-01-05T03:04:05.000Z"),
					lease,
				});
				expect(newer.channel.description).toMatchObject({
					value: "Plan for payment migration",
					revision: 2,
					planRevision: 4,
				});
				expect(newer.channel.updatedAt).toEqual(before.updatedAt);
			} finally {
				await storage.close();
			}
		});

		it("allows duplicate display titles while reserving distinct slugs", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, repositoryId } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let other = await storage.channels.create({
					id: id("channel"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Launch plan",
					createdBy: userId,
					now,
				});

				let duplicate = await storage.channels.rename({ id: channelId, title: "launch PLAN", now });
				expect(duplicate.channel.title).toBe("launch PLAN");
				expect(duplicate.channel.slug).toBe("launch-plan-2");
				let recased = await storage.channels.rename({
					id: other.id,
					title: "LAUNCH PLAN",
					now,
				});
				expect(recased.channel.title).toBe("LAUNCH PLAN");
			} finally {
				await storage.close();
			}
		});

		it("allows duplicate titles at creation without reusing a slug", async () => {
			let storage = await opened(factory);
			try {
				let { userId, repositoryId } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let first = await storage.channels.create({
					id: id("channel"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Release notes",
					createdBy: userId,
					now,
				});
				let second = await storage.channels.create({
					id: id("channel"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "release NOTES",
					createdBy: userId,
					now,
				});
				expect(first.slug).toBe("release-notes");
				expect(second.slug).toBe("release-notes-2");
			} finally {
				await storage.close();
			}
		});

		it("resolves canonical and historical document slugs without rebinding aliases", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, repositoryId } = await userAndChannel(storage);
				let original = await storage.channels.get(channelId);
				expect(original?.slug).toBe("release-plan");
				expect(await storage.channels.earlierSlugs(channelId)).toEqual([]);
				expect((await storage.channels.resolve(repositoryId, "release-plan"))?.id)
					.toBe(channelId);

				let renamed = await storage.channels.rename({
					id: channelId,
					title: "Résumé 計画",
					now: new Date("2026-01-03T03:04:05.000Z"),
				});
				expect(renamed.channel.slug).toBe("résumé-計画");
				expect((await storage.channels.resolve(repositoryId, "release-plan"))?.id)
					.toBe(channelId);
				expect((await storage.channels.resolve(repositoryId, "résumé-計画"))?.id)
					.toBe(channelId);

				let restored = await storage.channels.rename({
					id: channelId,
					title: "Release plan",
					now: new Date("2026-01-04T03:04:05.000Z"),
				});
				expect(restored.channel.slug).toBe("release-plan");
				await storage.channels.rename({
					id: channelId,
					title: "Launch plan",
					now: new Date("2026-01-05T03:04:05.000Z"),
				});

				let replacement = await storage.channels.create({
					id: id("replacement-channel"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Release plan",
					createdBy: userId,
					now: new Date("2026-01-06T03:04:05.000Z"),
				});
				expect(replacement.slug).toBe("release-plan-2");
				expect(await storage.channels.earlierSlugs(channelId))
					.toEqual(["résumé-計画", "release-plan"]);
				expect(await storage.channels.earlierSlugs(replacement.id)).toEqual([]);
				expect((await storage.channels.resolve(repositoryId, "release-plan"))?.id)
					.toBe(channelId);
				expect((await storage.channels.resolve(repositoryId, "release-plan-2"))?.id)
					.toBe(replacement.id);
				expect(await storage.channels.resolve(repositoryId, "missing"))
					.toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("atomically disambiguates different titles with the same document slug", async () => {
			let storage = await opened(factory);
			try {
				let { userId, repositoryId } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let create = (channelId: string, title: string) =>
					storage.channels.create({
						id: channelId,
						repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						title,
						createdBy: userId,
						now,
					});
				let channels = await Promise.all([
					create(id("channel"), "Bright road"),
					create(id("channel"), "Bright-road!"),
				]);
				expect(channels.map(channel => channel.slug).sort()).toEqual([
					"bright-road",
					"bright-road-2",
				]);
			} finally {
				await storage.close();
			}
		});

		it("atomically reserves distinct slugs for concurrent same-title creators", async () => {
			let storage = await opened(factory);
			try {
				let { userId, repositoryId } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let create = (id: string) =>
					storage.channels.create({
						id,
						repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						title: "bright-road",
						createdBy: userId,
						now,
					});
				let results = await Promise.allSettled([create(id("channel")), create(id("channel"))]);
				expect(results.filter(result => result.status === "fulfilled")).toHaveLength(2);
				expect(results.filter(result => result.status === "rejected")).toHaveLength(0);
			} finally {
				await storage.close();
			}
		});

		it("paginates a case-insensitive title search independently from the full list", async () => {
			let storage = await opened(factory);
			try {
				let { userId, repositoryId } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				for (let title of ["Draft map", "Draft release", "Roadmap"]) {
					await storage.channels.create({
						id: id("channel"),
						repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						title,
						createdBy: userId,
						now,
					});
				}
				let first = await storage.channels.list(repositoryId, 1, undefined, "DRAFT");
				expect(first.channels.map(channel => channel.title)).toHaveLength(1);
				expect(first.channels[0]!.title).toMatch(/^Draft/);
				let second = await storage.channels.list(repositoryId, 1, first.next, "draft");
				expect(second.channels.map(channel => channel.title)).toHaveLength(1);
				expect(second.channels[0]!.title).toMatch(/^Draft/);
				expect(second.next).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("treats title-search punctuation as literal text", async () => {
			let storage = await opened(factory);
			try {
				let { userId, repositoryId } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				for (let title of ["Budget 100%_\\plan", "Budget 100abcplan"]) {
					await storage.channels.create({
						id: id("channel"),
						repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						title,
						createdBy: userId,
						now,
					});
				}
				let page = await storage.channels.list(repositoryId, 20, undefined, "100%_\\plan");
				expect(page.channels.map(channel => channel.title)).toEqual(["Budget 100%_\\plan"]);
			} finally {
				await storage.close();
			}
		});

		it("scans repository channels through updates without changing its creation cursor", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, repositoryId, lease } = await userAndChannel(storage);
				let second = id("channel");
				let third = id("channel");
				await storage.channels.create({
					id: second,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Second plan",
					createdBy: userId,
					now: new Date("2026-01-03T03:04:05.000Z"),
				});
				await storage.channels.create({
					id: third,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Third plan",
					createdBy: userId,
					now: new Date("2026-01-04T03:04:05.000Z"),
				});

				let first = await storage.channels.scan(repositoryId, 2);
				await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: id("operation"),
					epoch: "epoch-1",
					events: [],
					now: new Date("2026-01-05T03:04:05.000Z"),
				});
				let next = await storage.channels.scan(repositoryId, 2, first.next);

				expect(first.channels.map(channel => channel.id)).toEqual([third, second]);
				expect(next.channels.map(channel => channel.id)).toEqual([channelId]);
				expect(next.next).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("publishes an initialized channel and checkpoint atomically", async () => {
			let storage = await opened(factory);
			try {
				let now = new Date("2026-01-02T03:04:05.000Z");
				let userId = id("user");
				let channelId = id("channel");
				let sidecar = {
					version: 1,
					revision: 0,
					origin: { idempotencyKey: "create-plan-1", fingerprint: "request-1" },
				};
				await storage.users.put({
					id: userId,
					login: "octocat",
					avatarUrl: "https://example.test/a",
					now,
				});
				await storage.channels.create({
					id: channelId,
					repositoryId: id("repository"),
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Created plan",
					createdBy: userId,
					now,
					initial: {
						generation: id("generation"),
						epoch: "epoch-created",
						source: "# Created\n",
						sourceHash: "sha256:created",
						document: new Uint8Array([1, 2, 3]),
						sidecar,
					},
				});

				let stored = await storage.collaboration.load(channelId, now);
				expect(stored).toBeDefined();
				expect(stored!.latestSequence).toBe(0);
				expect(stored!.sidecar).toEqual(sidecar);
				expect(stored!.snapshot).toEqual(expect.objectContaining({
					channelId,
					revision: 0,
					throughSequence: 0,
					epoch: "epoch-created",
					source: "# Created\n",
					createdAt: now,
				}));
				expect([...stored!.snapshot!.document]).toEqual([1, 2, 3]);
			} finally {
				await storage.close();
			}
		});

		it("assigns the first active session as the agent owner", async () => {
			let storage = await opened(factory);
			try {
				let { userId, sessionId, channelId } = await userAndChannel(storage);
				let second = id("session");
				let now = new Date("2026-01-03T03:04:05.000Z");
				await storage.sessions.create({
					id: second,
					userId,
					expiresAt: new Date("2026-02-03T03:04:05.000Z"),
					createdAt: now,
				});

				let first = await storage.channels.claimAgentOwner(channelId, sessionId, now);
				expect(first.ownerSessionId).toBe(sessionId);
				expect(await storage.channels.readAgent(channelId, now)).toMatchObject({
					channel: { id: channelId },
					agent: { ownerSessionId: sessionId, generation: first.generation },
				});
				expect(await storage.channels.readAgent(id("missing-channel"), now)).toBeUndefined();
				expect((await storage.channels.claimAgentOwner(channelId, second, now)).ownerSessionId)
					.toBe(sessionId);
				expect(await storage.channels.clearAgentOwner(channelId, second, first.generation, now))
					.toBe(false);
				expect(
					await storage.channels.clearAgentOwner(channelId, sessionId, first.generation, now),
				).toBe(true);
				let reclaimed = await storage.channels.claimAgentOwner(channelId, sessionId, now);
				expect(reclaimed.generation).toBeGreaterThan(first.generation);
				expect(
					await storage.channels.clearAgentOwner(channelId, sessionId, first.generation, now),
				).toBe(false);
				expect(
					await storage.channels.clearAgentOwner(
						channelId,
						sessionId,
						reclaimed.generation,
						now,
					),
				).toBe(true);
				expect((await storage.channels.claimAgentOwner(channelId, second, now)).ownerSessionId)
					.toBe(second);
			} finally {
				await storage.close();
			}
		});

		it("revokes agent ownership when its login session expires", async () => {
			let storage = await opened(factory);
			try {
				let { sessionId, channelId } = await userAndChannel(storage);
				let claimed = await storage.channels.claimAgentOwner(
					channelId,
					sessionId,
					new Date("2026-01-03T03:04:05.000Z"),
				);
				await storage.sessions.deleteExpired(new Date("2026-03-03T03:04:05.000Z"));

				let stored = await storage.collaboration.load(
					channelId,
					new Date("2026-03-03T03:04:05.000Z"),
				);
				expect(stored!.agent!.ownerSessionId).toBeUndefined();
				expect(stored!.agent!.status).toBe("unavailable");
				try {
					await storage.channels.updateAgentContext({
						channelId,
						ownerSessionId: sessionId,
						generation: claimed.generation,
						summary: "stale",
						transcriptCursor: 1,
						status: "ready",
						now: new Date("2026-03-03T03:04:05.000Z"),
					});
					expect.unreachable();
				} catch (err) {
					expect(err).toBeInstanceOf(StorageError);
					expect((err as StorageError).failure).toBe("conflict");
				}
			} finally {
				await storage.close();
			}
		});

		it("commits authored titles with source, returns metadata, and rolls back stale replacements", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, repositoryId, lease } = await userAndChannel(storage);
				let now = new Date();
				let input = {
					channelId,
					lease,
					expectedRevision: 0,
					operationId: id("title-replace"),
					generation: "title-generation",
					epoch: "title-epoch",
					title: "Launch plan",
					source: "# Launch plan\n\nBody.\n",
					sourceHash: "title-hash",
					document: new Uint8Array([1]),
					sidecar: null,
					now,
				};
				let committed = await storage.collaboration.replace(input);
				expect(committed.channel).toMatchObject({
					title: "Launch plan",
					slug: "launch-plan",
					revision: 1,
				});
				expect((await storage.collaboration.load(channelId, now))?.snapshot?.source).toBe(
					"# Launch plan\n\nBody.\n",
				);
				await expect(
					attempt(() =>
						storage.collaboration.replace({
							...input,
							operationId: id("stale-title"),
							title: "Rejected",
							source: "# Rejected\n",
						})
					),
				).rejects.toMatchObject({ failure: "conflict" });
				expect((await storage.channels.get(channelId))?.title).toBe("Launch plan");
				expect(await storage.channels.resolve(repositoryId, "rejected")).toBeUndefined();
				expect((await storage.channels.resolve(repositoryId, "release-plan"))?.id).toBe(channelId);
				let renamed = await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 1,
					operationId: id("title-delta"),
					epoch: "title-epoch",
					update: new Uint8Array([2]),
					title: "Release plan",
					events: [],
					now,
				});
				expect(renamed.channel).toMatchObject({
					title: "Release plan",
					slug: "release-plan",
					revision: 2,
				});
				expect((await storage.channels.resolve(repositoryId, "launch-plan"))?.id).toBe(channelId);
				expect(
					(await storage.collaboration.commit({
						channelId,
						lease,
						expectedRevision: 1,
						operationId: id("title-delta-repeat"),
						epoch: "title-epoch",
						title: "Never saved",
						events: [],
						now,
					}).catch(error => error)).failure,
				).toBe("conflict");
				expect(await storage.channels.resolve(repositoryId, "never-saved")).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("commits updates, sidecar state and events once", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let operationId = id("operation");
				let sidecar: JsonValue = { questions: [{ id: "question-1", status: "open" }] };
				let input = {
					channelId,
					lease,
					expectedRevision: 0,
					operationId,
					epoch: "epoch-1",
					update: new Uint8Array([99, 100]),
					sidecar,
					events: [{
						id: id("event"),
						kind: "chat:message",
						payload: { text: "hello" },
						createdAt: new Date("2026-01-04T03:04:05.000Z"),
					}],
					now: new Date("2026-01-04T03:04:05.000Z"),
				};

				let committed = await storage.collaboration.commit(input);
				expect(committed).toEqual({ revision: 1, sequence: 1, repeated: false });
				expect(await storage.collaboration.commit(input)).toEqual({
					revision: 1,
					sequence: 1,
					repeated: true,
				});

				let stored = await storage.collaboration.load(
					channelId,
					new Date("2026-01-04T03:04:05.000Z"),
				);
				expect(stored!.channel.revision).toBe(1);
				expect([...stored!.updates[0]!.update]).toEqual([99, 100]);
				expect(stored!.events).toHaveLength(1);
				expect(stored!.sidecar).toEqual(sidecar);

				try {
					await storage.collaboration.commit({
						...input,
						expectedRevision: 1,
						operationId: id("duplicate-event"),
					});
					expect.unreachable();
				} catch (err) {
					expect(err).toBeInstanceOf(StorageError);
					expect((err as StorageError).failure).toBe("conflict");
				}

				try {
					await storage.collaboration.commit({ ...input, operationId: id("stale") });
					expect.unreachable();
				} catch (err) {
					expect(err).toBeInstanceOf(StorageError);
					expect((err as StorageError).failure).toBe("conflict");
				}
			} finally {
				await storage.close();
			}
		});

		it("fences archived collaboration writes except sidecar-only maintenance", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let archivedAt = new Date("2026-01-04T03:04:05.000Z");
				await storage.channels.archive({
					id: channelId,
					now: archivedAt,
					lease: await testLease(storage),
				});

				await expect(attempt(() =>
					storage.collaboration.commit({
						channelId,
						lease,
						expectedRevision: 0,
						operationId: id("archived-normal-commit"),
						epoch: "archived-epoch",
						sidecar: { maintenance: false },
						events: [],
						now: archivedAt,
					})
				)).rejects.toMatchObject({ failure: "conflict" });

				let maintenance = await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: id("archived-sidecar-commit"),
					epoch: "archived-epoch",
					sidecar: { maintenance: true },
					events: [],
					now: new Date(archivedAt.getTime() + 1),
					allowArchived: true,
				});
				expect(maintenance).toEqual({ revision: 1, sequence: 1, repeated: false });

				await expect(attempt(() =>
					storage.collaboration.commit({
						channelId,
						lease,
						expectedRevision: 1,
						operationId: id("archived-update-commit"),
						epoch: "archived-epoch",
						update: new Uint8Array([1]),
						events: [],
						now: new Date(archivedAt.getTime() + 2),
						allowArchived: true,
					})
				)).rejects.toMatchObject({ failure: "conflict" });
				await expect(attempt(() =>
					storage.collaboration.commit({
						channelId,
						lease,
						expectedRevision: 1,
						operationId: id("archived-event-commit"),
						epoch: "archived-epoch",
						events: [{
							id: id("archived-event"),
							kind: "archive:test",
							payload: { rejected: true },
							createdAt: new Date(archivedAt.getTime() + 3),
						}],
						now: new Date(archivedAt.getTime() + 3),
						allowArchived: true,
					})
				)).rejects.toMatchObject({ failure: "conflict" });

				await expect(attempt(() =>
					storage.collaboration.replace({
						channelId,
						lease,
						expectedRevision: 1,
						operationId: id("archived-replacement"),
						generation: id("archived-generation"),
						epoch: "replacement-epoch",
						source: "# Rejected replacement\n",
						sourceHash: "sha256:archived-replacement",
						document: new Uint8Array([2]),
						sidecar: { maintenance: false },
						now: new Date(archivedAt.getTime() + 4),
					})
				)).rejects.toMatchObject({ failure: "conflict" });

				let stored = await storage.collaboration.load(channelId, new Date());
				expect(stored).toEqual(expect.objectContaining({
					channel: expect.objectContaining({ revision: 1, archivedAt }),
					latestSequence: 1,
					sidecar: expect.objectContaining({ maintenance: true }),
					updates: [],
					events: [],
				}));
			} finally {
				await storage.close();
			}
		});

		it("replays only updates newer than the checkpoint", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: id("operation"),
					epoch: "epoch-1",
					update: new Uint8Array([1]),
					events: [],
					now: new Date("2026-01-04T03:04:05.000Z"),
				});
				let checkpoint = {
					channelId,
					lease,
					expectedRevision: 1,
					generation: id("generation"),
					revision: 1,
					throughSequence: 1,
					epoch: "epoch-1",
					source: "# Plan\n",
					sourceHash: "hash-1",
					document: new Uint8Array([2, 3]),
					sidecar: { questions: [] },
					createdAt: new Date("2026-01-04T03:05:05.000Z"),
				};
				try {
					await storage.collaboration.checkpoint({ ...checkpoint, throughSequence: 2 });
					expect.unreachable();
				} catch (err) {
					expect(err).toBeInstanceOf(StorageError);
					expect((err as StorageError).failure).toBe("conflict");
				}
				await storage.collaboration.checkpoint(checkpoint);

				let stored = await storage.collaboration.load(
					channelId,
					new Date("2026-01-04T03:05:05.000Z"),
				);
				expect(stored!.updates).toEqual([]);
				expect(stored!.latestSequence).toBe(1);
				expect([...stored!.snapshot!.document]).toEqual([2, 3]);
				expect(stored!.snapshot!.source).toBe("# Plan\n");

				let next = await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 1,
					operationId: id("operation"),
					epoch: "epoch-1",
					update: new Uint8Array([4]),
					events: [],
					now: new Date("2026-01-04T03:06:05.000Z"),
				});
				expect(next.sequence).toBe(2);
				expect((await storage.collaboration.load(channelId, new Date()))!.latestSequence).toBe(2);
			} finally {
				await storage.close();
			}
		});

		it("reads a checkpoint's sidecar on a lean load only where the channel's own is unsaved", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: id("operation"),
					epoch: "epoch-1",
					update: new Uint8Array([1]),
					events: [],
					now: new Date("2026-01-04T03:04:05.000Z"),
				});
				await storage.collaboration.checkpoint({
					channelId,
					lease,
					expectedRevision: 1,
					generation: id("generation"),
					revision: 1,
					throughSequence: 1,
					epoch: "epoch-1",
					source: "# Plan\n",
					sourceHash: "hash-1",
					document: new Uint8Array([2, 3]),
					sidecar: { checkpointed: true },
					createdAt: new Date("2026-01-04T03:05:05.000Z"),
				});
				let unsaved = await storage.collaboration.load(channelId, new Date(), true);
				expect(unsaved!.sidecar).toBeNull();
				expect(unsaved!.snapshot!.sidecar).toEqual({ checkpointed: true });

				await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 1,
					operationId: id("operation"),
					epoch: "epoch-1",
					sidecar: { saved: true },
					events: [],
					now: new Date("2026-01-04T03:06:05.000Z"),
				});
				let lean = await storage.collaboration.load(channelId, new Date(), true);
				expect(lean!.sidecar).toEqual({ saved: true });
				expect(lean!.snapshot!.sidecar).toBeNull();
				expect([...lean!.snapshot!.document]).toEqual([2, 3]);
				let whole = await storage.collaboration.load(channelId, new Date());
				expect(whole!.snapshot!.sidecar).toEqual({ checkpointed: true });
			} finally {
				await storage.close();
			}
		});

		it("loads lean exactly what it loads whole, less the copies it reads later or never", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let at = new Date("2026-01-04T03:04:05.000Z");
				let message = { id: "m1", author: { kind: "member", handle: "mona" }, text: "Hi", ts: 1 };
				// Revision 0, checkpointed and never saved: the checkpoint's sidecar is the one to read.
				await storage.collaboration.checkpoint({
					channelId,
					lease,
					expectedRevision: 0,
					generation: id("generation"),
					revision: 0,
					throughSequence: 0,
					epoch: "epoch-1",
					source: "# Plan\n",
					sourceHash: "hash-0",
					document: new Uint8Array([1]),
					sidecar: { version: 1, transcript: [message] },
					createdAt: at,
				});
				let pristine = await storage.collaboration.load(channelId, at, true);
				expect(pristine).toEqual(await storage.collaboration.load(channelId, at));

				// Saved since, with updates and events past the checkpoint.
				let saves: Array<[number, JsonValue | undefined]> = [
					[0, { version: 1, transcript: [message] }],
					[1, undefined],
				];
				for (let [revision, sidecar] of saves) {
					await storage.collaboration.commit({
						channelId,
						lease,
						expectedRevision: revision,
						operationId: id("operation"),
						epoch: "epoch-1",
						update: new Uint8Array([revision + 2]),
						...(sidecar ? { sidecar } : {}),
						events: [{ id: id("event"), kind: "edit", payload: { revision }, createdAt: at }],
						now: at,
					});
				}
				let lean = (await storage.collaboration.load(channelId, at, true))!;
				let whole = (await storage.collaboration.load(channelId, at))!;
				let { transcript, ...core } = whole.sidecar as Record<string, JsonValue>;
				expect(lean.updates).toHaveLength(2);
				expect(lean.events).toHaveLength(2);
				expect(lean).toEqual({
					...whole,
					sidecar: core,
					snapshot: { ...whole.snapshot!, sidecar: null },
					transcriptRows: true,
				});
				expect(await storage.collaboration.transcript(channelId, lean.channel.revision))
					.toEqual(transcript as JsonValue[]);
			} finally {
				await storage.close();
			}
		});

		it("keeps a document's Chat in its own rows, read lean at the revision they are true at", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let said = (id: string, text: string, more: Record<string, JsonValue> = {}) => ({
					id,
					author: { kind: "member", handle: "mona" },
					text,
					ts: 1,
					...more,
				});
				let sidecar = (transcript: JsonValue[]) => ({ version: 1, revision: 1, transcript });
				let commit = (expectedRevision: number, value?: JsonValue) =>
					storage.collaboration.commit({
						channelId,
						lease,
						expectedRevision,
						operationId: id("operation"),
						epoch: "epoch-1",
						update: new Uint8Array([expectedRevision + 1]),
						...(value === undefined ? {} : { sidecar: value }),
						events: [],
						now: new Date("2026-01-04T03:04:05.000Z"),
					});
				let both = async () => {
					let lean = (await storage.collaboration.load(channelId, new Date(), true))!;
					let whole = (await storage.collaboration.load(channelId, new Date()))!;
					let { transcript, ...core } = whole.sidecar as Record<string, JsonValue>;
					expect(lean.transcriptRows).toBe(true);
					expect(lean.sidecar).toEqual(core);
					let rows = await storage.collaboration.transcript(channelId, whole.channel.revision);
					expect(rows).toEqual(transcript as JsonValue[]);
					return rows;
				};

				await commit(0, sidecar([said("a", "first"), said("b", "second")]));
				expect(await both()).toHaveLength(2);
				// A commit of the document alone keeps the rows true at its revision.
				await commit(1);
				expect(await both()).toHaveLength(2);
				// An edit, a reaction, a removal, an addition and a move are all row changes.
				await commit(
					2,
					sidecar([
						said("c", "third"),
						said("a", "first, edited", { reactions: [{ emoji: "👍", handles: ["ana"] }] }),
					]),
				);
				expect((await both())!.map(entry => (entry as { id: string }).id)).toEqual(["c", "a"]);
				expect(await storage.collaboration.transcript(channelId, 2)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("keeps the Chat it holds for a commit that says so, and saves the rest of the sidecar", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let said = (id: string, text: string) => ({
					id,
					author: { kind: "member", handle: "mona" },
					text,
					ts: 1,
				});
				let held = [said("a", "first"), said("b", "second")];
				let commit = (expectedRevision: number, sidecar: JsonValue, transcriptKept?: true) =>
					storage.collaboration.commit({
						channelId,
						lease,
						expectedRevision,
						operationId: id("operation"),
						epoch: "epoch-1",
						update: new Uint8Array([expectedRevision + 1]),
						sidecar,
						...(transcriptKept ? { transcriptKept } : {}),
						events: [],
						now: new Date("2026-01-04T03:04:05.000Z"),
					});
				await commit(0, { version: 1, revision: 1, transcript: held });
				// A document edit says its sidecar's Chat is the one stored: whatever it carries, the stored one stays.
				await commit(1, { version: 1, revision: 2, transcript: [said("x", "not saved")] }, true);
				let whole = (await storage.collaboration.load(channelId, new Date()))!;
				expect(whole.sidecar).toEqual({ version: 1, revision: 2, transcript: held });
				let lean = (await storage.collaboration.load(channelId, new Date(), true))!;
				expect(lean.transcriptRows).toBe(true);
				expect(lean.sidecar).toEqual({ version: 1, revision: 2 });
				expect(await storage.collaboration.transcript(channelId, 2)).toEqual(held);
				// Chat's own save still writes its Chat.
				await commit(2, { version: 1, revision: 3, transcript: [held[0]!] });
				expect((await storage.collaboration.load(channelId, new Date()))!.sidecar)
					.toEqual({ version: 1, revision: 3, transcript: [held[0]] });
			} finally {
				await storage.close();
			}
		});

		it("keeps the Chat of a document never saved since its checkpoint for a commit that says so", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let at = new Date("2026-01-04T03:04:05.000Z");
				let held = [{ id: "m1", author: { kind: "member", handle: "mona" }, text: "Hi", ts: 1 }];
				// Its Chat is only in the checkpoint's sidecar: no save has written its rows.
				await storage.collaboration.checkpoint({
					channelId,
					lease,
					expectedRevision: 0,
					generation: id("generation"),
					revision: 0,
					throughSequence: 0,
					epoch: "epoch-1",
					source: "# Plan\n",
					sourceHash: "hash-0",
					document: new Uint8Array([1]),
					sidecar: { version: 1, transcript: held },
					createdAt: at,
				});
				await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: id("operation"),
					epoch: "epoch-1",
					update: new Uint8Array([2]),
					sidecar: { version: 1, revision: 1, transcript: held },
					transcriptKept: true,
					events: [],
					now: at,
				});
				expect((await storage.collaboration.load(channelId, at))!.sidecar)
					.toEqual({ version: 1, revision: 1, transcript: held });
				expect(await storage.collaboration.transcript(channelId, 1)).toEqual(held);
			} finally {
				await storage.close();
			}
		});

		it("keeps every string a sidecar holds, NULs and lone surrogates too, in its rows and beside them", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let odd = "a\u0000b\uD800c\uDFFFd";
				let sidecar = {
					version: 1,
					revision: 1,
					plannerTitle: `Title ${odd}`,
					openQuestions: [{ id: "q", prompt: odd }],
					transcript: [
						{ id: "m1", author: { kind: "member", handle: "mona" }, text: odd, ts: 1 },
						{ id: "m2", author: { kind: "agent", handle: "planner" }, text: "plain", ts: 2 },
					],
				};
				let saved = (at: number, value: JsonValue) =>
					storage.collaboration.commit({
						channelId,
						lease,
						expectedRevision: at,
						operationId: id("operation"),
						epoch: "epoch-1",
						update: new Uint8Array([at + 1]),
						sidecar: value,
						events: [],
						now: new Date("2026-01-04T03:04:05.000Z"),
					});
				await saved(0, sidecar);
				let whole = (await storage.collaboration.load(channelId, new Date()))!;
				expect(whole.sidecar).toEqual(sidecar);
				let lean = (await storage.collaboration.load(channelId, new Date(), true))!;
				let { transcript, ...core } = sidecar;
				expect(lean.transcriptRows).toBe(true);
				expect(lean.sidecar).toEqual(core);
				expect(await storage.collaboration.transcript(channelId, 1)).toEqual(transcript);
				// And again over what is stored, as every later save is.
				let edited = { ...sidecar, plannerTitle: odd, transcript: transcript.toReversed() };
				await saved(1, edited);
				expect((await storage.collaboration.load(channelId, new Date()))!.sidecar).toEqual(edited);
			} finally {
				await storage.close();
			}
		});

		it("loads lean the title receipt a commit finalized, with the Chat its rows hold", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let transcript = [{
					id: "m1",
					author: { kind: "member", handle: "mona" },
					text: "Hi",
					ts: 1,
				}];
				let sidecar = {
					version: 1,
					mcpUpdates: [{ document: { title: "Draft", url: "https://chopin.test/d/draft" } }],
					transcript,
				};
				await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: id("operation"),
					epoch: "epoch-1",
					update: new Uint8Array([1]),
					sidecar,
					title: "Shipped plan",
					finalizeTitleReceipt: true,
					events: [],
					now: new Date("2026-01-04T03:04:05.000Z"),
				});
				let whole = (await storage.collaboration.load(channelId, new Date()))!;
				let lean = (await storage.collaboration.load(channelId, new Date(), true))!;
				let receipt = (whole.sidecar as typeof sidecar).mcpUpdates[0]!.document;
				expect(receipt.title).toBe("Shipped plan");
				let { transcript: _transcript, ...core } = whole.sidecar as typeof sidecar;
				expect(lean.sidecar).toEqual(core);
				expect(await storage.collaboration.transcript(channelId, 1)).toEqual(transcript);
			} finally {
				await storage.close();
			}
		});

		it("has no rows to read for a document never saved, or saved without a transcript", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				expect(await storage.collaboration.transcript(channelId, 0)).toBeUndefined();
				let sidecar = { version: 1, revision: 1 };
				await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: id("operation"),
					epoch: "epoch-1",
					update: new Uint8Array([1]),
					sidecar,
					events: [],
					now: new Date("2026-01-04T03:04:05.000Z"),
				});
				expect(await storage.collaboration.transcript(channelId, 1)).toBeUndefined();
				let lean = (await storage.collaboration.load(channelId, new Date(), true))!;
				expect(lean.transcriptRows).toBeUndefined();
				expect(lean.sidecar).toEqual(sidecar);
			} finally {
				await storage.close();
			}
		});

		it("replaces an epoch and its sidecar atomically", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let input = {
					channelId,
					lease,
					expectedRevision: 0,
					operationId: id("replacement"),
					generation: id("generation"),
					epoch: "epoch-2",
					source: "# Replacement\n",
					sourceHash: "sha256:replacement",
					document: new Uint8Array([7, 8, 9]),
					sidecar: { version: 1, revision: 4 },
					now: new Date("2026-01-05T03:04:05.000Z"),
				};
				expect(await storage.collaboration.replace(input)).toEqual({
					revision: 1,
					sequence: 1,
					repeated: false,
				});
				let stored = await storage.collaboration.load(channelId, input.now);
				expect(stored!.snapshot).toMatchObject({ epoch: "epoch-2", throughSequence: 1 });
				expect([...stored!.snapshot!.document]).toEqual([7, 8, 9]);
				expect(stored!.sidecar).toEqual(input.sidecar);
				expect(stored!.updates).toEqual([]);
				expect(await storage.collaboration.replace(input)).toMatchObject({ repeated: true });
			} finally {
				await storage.close();
			}
		});

		it("creates channel-scoped research drafts idempotently and lists recent updates", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, lease } = await userAndChannel(storage);
				let input = researchWorkspace(channelId, userId, lease, {
					idempotencyKey: id("stable-create"),
					fingerprint: "sha256:create-research",
					origin: "planner",
					originMessageId: id("origin-message"),
				});
				await expect(storage.research.create({
					...input,
					id: id("missing-parent-workspace"),
					channelId: id("missing-channel"),
					idempotencyKey: id("missing-parent-request"),
				})).rejects.toMatchObject({ failure: "missing" });

				let first = await storage.research.create(input);
				expect(first).toMatchObject({
					repeated: false,
					workspace: {
						id: input.id,
						channelId,
						confirmedQuery: undefined,
						revision: 0,
						origin: "planner",
					},
				});
				let repeated = await storage.research.create({
					...input,
					id: id("ignored-workspace-id"),
					title: "Ignored retry title",
				});
				expect(repeated).toEqual({ workspace: first.workspace, repeated: true });
				await expect(storage.research.create({
					...input,
					id: id("conflicting-workspace"),
					fingerprint: "sha256:changed",
				})).rejects.toMatchObject({ failure: "conflict" });

				let newer = await storage.research.create(researchWorkspace(channelId, userId, lease, {
					title: "Recent research",
					now: new Date(input.now.getTime() + 1_000),
				}));
				expect((await storage.research.list(channelId, 1)).map(value => value.id))
					.toEqual([newer.workspace.id]);
				expect(await storage.research.get(id("other-channel"), input.id)).toBeUndefined();
				first.workspace.createdAt.setUTCFullYear(1999);
				expect((await storage.research.get(channelId, input.id))!.workspace.createdAt)
					.toEqual(input.now);

				expect(await storage.leases.release(lease)).toBe(true);
				await expect(storage.research.create(researchWorkspace(channelId, userId, lease)))
					.rejects.toMatchObject({ failure: "conflict" });
			} finally {
				await storage.close();
			}
		});

		it("atomically starts one inline research request with its initial turn", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, lease } = await userAndChannel(storage);
				let input = {
					id: id("inline-workspace"),
					channelId,
					title: "API compatibility research",
					question: "Which API contracts changed?",
					origin: "inline" as const,
					createdBy: userId,
					createdByHandle: "octocat",
					turnId: id("inline-turn"),
					messageId: id("inline-message"),
					requestId: id("inline-request"),
					idempotencyKey: id("inline-start"),
					fingerprint: "sha256:inline-start",
					now: new Date("2026-01-07T03:04:05.000Z"),
					lease,
				};
				let started = await storage.research.start(input);
				expect(started).toMatchObject({
					repeated: false,
					workspace: {
						origin: "inline",
						proposedQuestion: input.question,
						confirmedQuery: input.question,
						createdBy: userId,
						confirmedBy: userId,
						revision: 0,
					},
					turn: {
						ordinal: 1,
						kind: "initial",
						requestId: input.requestId,
						question: input.question,
						requestedBy: userId,
					},
					message: {
						sequence: 1,
						authorKind: "member",
						text: input.question,
						userHandle: "octocat",
					},
				});
				let detail = await storage.research.get(channelId, input.id);
				expect(detail).toMatchObject({
					workspace: { confirmedQuery: input.question },
					turns: [{ id: input.turnId }],
					messages: [{ id: input.messageId }],
				});

				let repeated = await storage.research.start({
					...input,
					id: id("ignored-inline-workspace"),
					turnId: id("ignored-inline-turn"),
					messageId: id("ignored-inline-message"),
				});
				expect(repeated).toEqual({ ...started, repeated: true });
				await expect(storage.research.start({
					...input,
					question: "A different brief",
					fingerprint: "sha256:different-inline-start",
				})).rejects.toMatchObject({ failure: "conflict" });

				let plannerInput = {
					...input,
					id: id("planner-workspace"),
					title: "Planner research",
					question: "Research the requested release",
					origin: "planner" as const,
					originMessageId: id("planner-message-origin"),
					turnId: id("planner-turn"),
					messageId: id("planner-message"),
					requestId: id("planner-request"),
					idempotencyKey: id("planner-start"),
					fingerprint: "sha256:planner-start",
				};
				let planner = await storage.research.start(plannerInput);
				expect(planner).toMatchObject({
					repeated: false,
					workspace: {
						origin: "planner",
						originMessageId: plannerInput.originMessageId,
						confirmedQuery: plannerInput.question,
					},
					turn: { kind: "initial", question: plannerInput.question },
				});
				expect(
					await storage.research.start({
						...plannerInput,
						id: id("ignored-planner-workspace"),
						turnId: id("ignored-planner-turn"),
						messageId: id("ignored-planner-message"),
					}),
				).toEqual({ ...planner, repeated: true });
			} finally {
				await storage.close();
			}
		});

		it("lists repository research in channel order with grouped bounded workspaces", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, repositoryId, lease } = await userAndChannel(storage);
				let suffix = crypto.randomUUID();
				let channelA = `repository-channel-a-${suffix}`;
				let channelB = `repository-channel-b-${suffix}`;
				let emptyChannel = `repository-channel-0-empty-${suffix}`;
				let foreignChannel = `repository-channel-foreign-${suffix}`;
				let common = {
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					createdBy: userId,
				};
				await storage.channels.create({
					...common,
					id: emptyChannel,
					title: `Empty research parent ${suffix}`,
					now: new Date("2026-01-09T03:04:05.000Z"),
				});
				for (let [id, title] of [[channelB, "B"], [channelA, "A"]] as const) {
					await storage.channels.create({
						...common,
						id,
						title: `Research parent ${title} ${suffix}`,
						now: new Date("2026-01-08T03:04:05.000Z"),
					});
				}
				await storage.channels.create({
					...common,
					id: foreignChannel,
					repositoryId: `foreign-${repositoryId}`,
					repositoryName: "other",
					title: `Foreign research parent ${suffix}`,
					now: new Date("2026-01-10T03:04:05.000Z"),
				});

				let create = async (parentId: string, workspaceId: string, now: Date) =>
					storage.research.create(researchWorkspace(parentId, userId, lease, {
						id: workspaceId,
						title: workspaceId,
						idempotencyKey: `create-${workspaceId}`,
						fingerprint: `fingerprint-${workspaceId}`,
						now,
					}));
				let newest = `workspace-newest-${suffix}`;
				let tiedA = `workspace-tied-a-${suffix}`;
				let tiedB = `workspace-tied-b-${suffix}`;
				await create(channelA, tiedB, new Date("2026-01-11T03:04:05.000Z"));
				await create(channelA, tiedA, new Date("2026-01-11T03:04:05.000Z"));
				await create(channelA, newest, new Date("2026-01-12T03:04:05.000Z"));
				let channelBWorkspace = `workspace-channel-b-${suffix}`;
				let oldChannelWorkspace = `workspace-old-channel-${suffix}`;
				await create(channelB, channelBWorkspace, new Date("2026-01-13T03:04:05.000Z"));
				await create(channelId, oldChannelWorkspace, new Date("2026-01-14T03:04:05.000Z"));
				await create(
					foreignChannel,
					`workspace-foreign-${suffix}`,
					new Date("2026-01-15T03:04:05.000Z"),
				);

				let listed = await storage.research.listRepository(repositoryId, 10);
				expect(listed.truncated).toBe(false);
				expect(listed.channels.map(group => group.channel.id)).toEqual([
					channelA,
					channelB,
					channelId,
				]);
				expect(listed.channels[0]!.workspaces.map(value => value.id)).toEqual([
					newest,
					tiedA,
					tiedB,
				]);
				expect(listed.channels[1]!.workspaces.map(value => value.id))
					.toEqual([channelBWorkspace]);
				expect(listed.channels[2]!.workspaces.map(value => value.id))
					.toEqual([oldChannelWorkspace]);
				await storage.channels.archive({
					id: channelB,
					now: new Date("2026-01-16T03:04:05.000Z"),
					lease: await testLease(storage),
				});
				expect(
					(await storage.research.listRepository(repositoryId, 10)).channels
						.map(group => group.channel.id),
				).toEqual([channelA, channelId]);
				expect(
					(await storage.research.listRepository(repositoryId, 10, true)).channels
						.map(group => group.channel.id),
				).toEqual([channelA, channelB, channelId]);
				expect((await storage.research.list(channelB, 10)).map(value => value.id))
					.toEqual([channelBWorkspace]);
				expect(await storage.research.get(channelB, channelBWorkspace)).toBeDefined();
				await storage.channels.restore({
					id: channelB,
					now: new Date("2026-01-16T03:04:06.000Z"),
				});

				let bounded = await storage.research.listRepository(repositoryId, 2);
				expect(bounded.truncated).toBe(true);
				expect(bounded.channels.map(group => ({
					channelId: group.channel.id,
					workspaceIds: group.workspaces.map(value => value.id),
				}))).toEqual([{ channelId: channelA, workspaceIds: [newest, tiedA] }]);

				for (let index = 0; index < 98; index++) {
					let workspaceId = `workspace-bounded-${String(index).padStart(3, "0")}-${suffix}`;
					await create(
						channelA,
						workspaceId,
						new Date(`2026-01-10T03:${String(index % 60).padStart(2, "0")}:00.000Z`),
					);
				}
				let perChannelBounded = await storage.research.listRepository(repositoryId, 500);
				expect(perChannelBounded.truncated).toBe(true);
				expect(perChannelBounded.channels[0]).toMatchObject({
					channel: { id: channelA },
				});
				expect(perChannelBounded.channels[0]!.workspaces).toHaveLength(100);
			} finally {
				await storage.close();
			}
		});

		it("confirms research and appends ordered turn-message pairs exactly once", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, lease } = await userAndChannel(storage);
				let draft = await storage.research.create(researchWorkspace(channelId, userId, lease));
				let followUp = {
					channelId,
					workspaceId: draft.workspace.id,
					turnId: id("follow-up-turn"),
					messageId: id("follow-up-message"),
					kind: "follow-up" as const,
					requestId: id("follow-up-request"),
					fingerprint: "sha256:follow-up",
					question: "What changed for existing clients?",
					requestedBy: userId,
					requestedByHandle: "octocat",
					now: new Date("2026-01-07T03:06:05.000Z"),
					lease,
				};
				await expect(storage.research.appendTurn(followUp))
					.rejects.toMatchObject({ failure: "conflict" });

				let confirmation = {
					channelId,
					workspaceId: draft.workspace.id,
					turnId: id("initial-turn"),
					messageId: id("initial-message"),
					requestId: id("confirmation-request"),
					fingerprint: "sha256:confirmation",
					confirmedQuery: "Which API contracts changed in version 3?",
					confirmedBy: userId,
					confirmedByHandle: "octocat",
					now: new Date("2026-01-07T03:05:05.000Z"),
					lease,
				};
				let confirmed = await storage.research.confirm(confirmation);
				expect(confirmed).toMatchObject({
					repeated: false,
					workspace: { revision: 1, confirmedQuery: confirmation.confirmedQuery },
					turn: { ordinal: 1, kind: "initial", question: confirmation.confirmedQuery },
					message: { sequence: 1, authorKind: "member", text: confirmation.confirmedQuery },
				});
				let confirmationReplay = await storage.research.confirm({
					...confirmation,
					turnId: id("ignored-turn"),
					messageId: id("ignored-message"),
					now: new Date(confirmation.now.getTime() + 1),
				});
				expect(confirmationReplay).toEqual({ ...confirmed, repeated: true });
				await expect(storage.research.confirm({
					...confirmation,
					requestId: id("second-confirmation"),
					fingerprint: "sha256:second-confirmation",
				})).rejects.toMatchObject({ failure: "conflict" });

				let appended = await storage.research.appendTurn(followUp);
				expect(appended).toMatchObject({
					workspace: { revision: 2 },
					turn: { ordinal: 2, kind: "follow-up" },
					message: { sequence: 2, authorKind: "member" },
				});
				let appendReplay = await storage.research.appendTurn({
					...followUp,
					turnId: id("ignored-follow-up-turn"),
					messageId: id("ignored-follow-up-message"),
					now: new Date(followUp.now.getTime() + 1),
				});
				expect(appendReplay).toEqual({ ...appended, repeated: true });
				await expect(storage.research.appendTurn({
					...followUp,
					fingerprint: "sha256:changed-follow-up",
				})).rejects.toMatchObject({ failure: "conflict" });

				let searchMore = {
					...followUp,
					turnId: id("search-more-turn"),
					messageId: id("search-more-message"),
					kind: "search-more" as const,
					requestId: id("search-more-request"),
					fingerprint: "sha256:search-more",
					question: "Search for more migration reports.",
					now: new Date(followUp.now.getTime() + 1_000),
				};
				let parallelFollowUp = {
					...followUp,
					turnId: id("parallel-turn"),
					messageId: id("parallel-message"),
					requestId: id("parallel-request"),
					fingerprint: "sha256:parallel-follow-up",
					question: "Which clients were tested?",
					now: new Date(followUp.now.getTime() + 1_001),
				};
				let parallel = await Promise.all([
					storage.research.appendTurn(searchMore),
					storage.research.appendTurn(parallelFollowUp),
				]);
				expect(parallel.map(value => value.turn.ordinal).sort()).toEqual([3, 4]);
				expect(parallel.map(value => value.message.sequence).sort()).toEqual([3, 4]);
				let detail = await storage.research.get(channelId, draft.workspace.id);
				expect(detail!.turns.map(value => value.ordinal)).toEqual([1, 2, 3, 4]);
				expect(detail!.messages.map(value => value.sequence)).toEqual([1, 2, 3, 4]);
				detail!.turns[0]!.createdAt.setUTCFullYear(1999);
				expect((await storage.research.get(channelId, draft.workspace.id))!.turns[0]!.createdAt)
					.toEqual(confirmation.now);
			} finally {
				await storage.close();
			}
		});

		researchPublicationContract(factory);
		researchInlineContract(factory);

		it("rejects new archived research mutations but preserves exact replays", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, lease } = await userAndChannel(storage);
				let create = researchWorkspace(channelId, userId, lease, {
					id: id("archive-replay-workspace"),
					idempotencyKey: id("archive-replay-create"),
					fingerprint: "sha256:archive-replay-create",
				});
				let created = await storage.research.create(create);
				let unconfirmed = await storage.research.create(researchWorkspace(
					channelId,
					userId,
					lease,
					{
						id: id("archive-unconfirmed-workspace"),
						idempotencyKey: id("archive-unconfirmed-create"),
						fingerprint: "sha256:archive-unconfirmed-create",
					},
				));
				let confirmation = {
					channelId,
					workspaceId: created.workspace.id,
					turnId: id("archive-initial-turn"),
					messageId: id("archive-initial-message"),
					requestId: id("archive-confirmation"),
					fingerprint: "sha256:archive-confirmation",
					confirmedQuery: "Which archive fences are durable?",
					confirmedBy: userId,
					confirmedByHandle: "octocat",
					now: new Date("2026-01-07T03:05:05.000Z"),
					lease,
				};
				let confirmed = await storage.research.confirm(confirmation);
				let append = {
					channelId,
					workspaceId: created.workspace.id,
					turnId: id("archive-follow-up-turn"),
					messageId: id("archive-follow-up-message"),
					kind: "follow-up" as const,
					requestId: id("archive-follow-up"),
					fingerprint: "sha256:archive-follow-up",
					question: "Do exact retries remain available?",
					requestedBy: userId,
					requestedByHandle: "octocat",
					now: new Date("2026-01-07T03:06:05.000Z"),
					lease,
				};
				let appended = await storage.research.appendTurn(append);
				await storage.channels.archive({
					id: channelId,
					now: new Date("2026-01-08T03:04:05.000Z"),
					lease: await testLease(storage),
				});

				expect(await storage.research.create(create)).toMatchObject({
					repeated: true,
					workspace: { id: created.workspace.id },
				});
				expect(await storage.research.confirm(confirmation)).toMatchObject({
					repeated: true,
					turn: { id: confirmed.turn.id },
					message: { id: confirmed.message.id },
				});
				expect(await storage.research.appendTurn(append)).toMatchObject({
					repeated: true,
					turn: { id: appended.turn.id },
					message: { id: appended.message.id },
				});

				await expect(storage.research.create(researchWorkspace(
					channelId,
					userId,
					lease,
					{
						id: id("archived-new-workspace"),
						idempotencyKey: id("archived-new-create"),
						fingerprint: "sha256:archived-new-create",
					},
				))).rejects.toMatchObject({ failure: "conflict" });
				await expect(storage.research.confirm({
					...confirmation,
					workspaceId: unconfirmed.workspace.id,
					turnId: id("archived-new-initial-turn"),
					messageId: id("archived-new-initial-message"),
					requestId: id("archived-new-confirmation"),
					fingerprint: "sha256:archived-new-confirmation",
				})).rejects.toMatchObject({ failure: "conflict" });
				await expect(storage.research.appendTurn({
					...append,
					turnId: id("archived-new-follow-up-turn"),
					messageId: id("archived-new-follow-up-message"),
					requestId: id("archived-new-follow-up"),
					fingerprint: "sha256:archived-new-follow-up",
					question: "This new request must be fenced.",
				})).rejects.toMatchObject({ failure: "conflict" });

				expect((await storage.research.get(channelId, created.workspace.id))!.turns)
					.toHaveLength(2);
				expect(
					(await storage.research.get(channelId, unconfirmed.workspace.id))!.workspace
						.confirmedQuery,
				).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("links channel jobs once and appends answer messages idempotently", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, lease } = await userAndChannel(storage);
				let draft = await storage.research.create(researchWorkspace(channelId, userId, lease));
				let confirmed = await storage.research.confirm({
					channelId,
					workspaceId: draft.workspace.id,
					turnId: id("initial-turn"),
					messageId: id("initial-message"),
					requestId: id("confirmation-request"),
					fingerprint: "sha256:confirmation",
					confirmedQuery: "What changed?",
					confirmedBy: userId,
					now: new Date("2026-01-07T03:05:05.000Z"),
					lease,
				});
				let evidence = await storage.jobs.enqueue(backgroundJob(channelId, lease, {
					type: "research-evidence",
					targetKey:
						`research-evidence:workspace:${draft.workspace.id}:turn:${confirmed.turn.id}:evidence`,
				}));
				let answer = await storage.jobs.enqueue(backgroundJob(channelId, lease, {
					type: "research-answer",
					targetKey:
						`research-answer:workspace:${draft.workspace.id}:turn:${confirmed.turn.id}:answer`,
				}));
				let otherChannel = id("other-channel");
				await storage.channels.create({
					id: otherChannel,
					repositoryId: id("other-repository"),
					repositoryOwner: "octo-org",
					repositoryName: "other",
					title: "Other research parent",
					createdBy: userId,
					now: new Date("2026-01-07T03:05:05.000Z"),
				});
				let foreign = await storage.jobs.enqueue(backgroundJob(otherChannel, lease, {
					type: "research-answer",
					targetKey: id("foreign-target"),
				}));
				let linkBase = {
					channelId,
					workspaceId: draft.workspace.id,
					turnId: confirmed.turn.id,
					now: new Date("2026-01-07T03:06:05.000Z"),
					lease,
				};
				await expect(storage.research.linkJob({
					...linkBase,
					role: "answer",
					jobId: foreign.job.id,
				})).rejects.toMatchObject({ failure: "missing" });

				let evidenceLink = await storage.research.linkJob({
					...linkBase,
					role: "evidence",
					jobId: evidence.job.id,
				});
				expect(evidenceLink).toMatchObject({
					repeated: false,
					workspace: { revision: 2 },
					turn: { evidenceJobId: evidence.job.id },
				});
				expect(
					await storage.research.linkJob({
						...linkBase,
						role: "evidence",
						jobId: evidence.job.id,
					}),
				).toEqual({ ...evidenceLink, repeated: true });
				await expect(storage.research.linkJob({
					...linkBase,
					role: "evidence",
					jobId: answer.job.id,
				})).rejects.toMatchObject({ failure: "conflict" });
				let answerLink = await storage.research.linkJob({
					...linkBase,
					role: "answer",
					jobId: answer.job.id,
					now: new Date(linkBase.now.getTime() + 1),
				});
				expect(answerLink.workspace.revision).toBe(3);
				expect((await storage.research.findTurnByJob(channelId, evidence.job.id))?.id)
					.toBe(confirmed.turn.id);
				expect((await storage.research.findTurnByJob(channelId, answer.job.id))?.id)
					.toBe(confirmed.turn.id);
				expect(await storage.research.findTurnByJob(otherChannel, answer.job.id)).toBeUndefined();

				let agentMessage = {
					channelId,
					workspaceId: draft.workspace.id,
					id: id("agent-message"),
					turnId: confirmed.turn.id,
					userHandle: "chopin",
					text: "The API retained wire compatibility.",
					sourceJobId: answer.job.id,
					now: new Date("2026-01-07T03:07:05.000Z"),
					lease,
				};
				await expect(storage.research.appendAgentMessage({
					...agentMessage,
					id: id("wrong-source-message"),
					sourceJobId: evidence.job.id,
				})).rejects.toMatchObject({ failure: "conflict" });
				let appended = await storage.research.appendAgentMessage(agentMessage);
				expect(appended).toMatchObject({
					repeated: false,
					workspace: { revision: 4 },
					message: {
						sequence: 2,
						authorKind: "agent",
						sourceJobId: answer.job.id,
					},
				});
				expect(
					await storage.research.appendAgentMessage({
						...agentMessage,
						id: id("replayed-agent-message"),
						now: new Date(agentMessage.now.getTime() + 1),
					}),
				).toEqual({ ...appended, repeated: true });
				await expect(storage.research.appendAgentMessage({
					...agentMessage,
					text: "Changed retry payload",
				})).rejects.toMatchObject({ failure: "conflict" });
				expect((await storage.jobs.get(channelId, answer.job.id))!.job.state).toBe("pending");
				expect((await storage.research.get(channelId, draft.workspace.id))!.messages)
					.toHaveLength(2);
			} finally {
				await storage.close();
			}
		});

		it("clears only terminal initial research links with concurrency guards", async () => {
			let storage = await opened(factory);
			try {
				let { userId, channelId, lease } = await userAndChannel(storage);
				let started = await storage.research.start({
					id: id("retry-workspace"),
					channelId,
					title: "Retry research",
					question: "Which contract failed?",
					origin: "inline",
					createdBy: userId,
					turnId: id("retry-turn"),
					messageId: id("retry-message"),
					requestId: id("retry-request"),
					idempotencyKey: id("retry-start"),
					fingerprint: "sha256:retry-start",
					now: new Date("2026-01-07T03:04:05.000Z"),
					lease,
				});
				let targetKey =
					`research-evidence:workspace:${started.workspace.id}:turn:${started.turn.id}:evidence`;
				let evidence = await storage.jobs.enqueue(backgroundJob(channelId, lease, {
					id: id("retry-evidence"),
					idempotencyKey: id("retry-evidence-enqueue"),
					type: "research-evidence",
					targetKey,
					now: new Date("2026-01-07T03:04:06.000Z"),
				}));
				await storage.research.linkJob({
					channelId,
					workspaceId: started.workspace.id,
					turnId: started.turn.id,
					role: "evidence",
					jobId: evidence.job.id,
					now: new Date("2026-01-07T03:04:06.000Z"),
					lease,
				});
				await expect(storage.research.resetInitialAttempt({
					channelId,
					workspaceId: started.workspace.id,
					expectedEvidenceJobId: evidence.job.id,
					expectedAnswerJobId: undefined,
					now: new Date("2026-01-07T03:04:07.000Z"),
					lease,
				})).rejects.toMatchObject({ failure: "conflict" });

				let [claimed] = await storage.jobs.claim({
					channelId,
					claimOwner: "retry-worker",
					count: 1,
					ttlMs: 10_000,
					now: new Date("2026-01-07T03:04:08.000Z"),
					lease,
				});
				await storage.jobs.fail({
					channelId,
					jobId: claimed!.id,
					claimOwner: "retry-worker",
					claimGeneration: claimed!.claimGeneration,
					reason: "safe-retry",
					now: new Date("2026-01-07T03:04:09.000Z"),
					lease,
				});
				let answer = await storage.jobs.enqueue(backgroundJob(channelId, lease, {
					id: id("retry-answer"),
					idempotencyKey: id("retry-answer-enqueue"),
					type: "research-answer",
					targetKey:
						`research-answer:workspace:${started.workspace.id}:turn:${started.turn.id}:answer`,
					now: new Date("2026-01-07T03:04:09.000Z"),
				}));
				await storage.research.linkJob({
					channelId,
					workspaceId: started.workspace.id,
					turnId: started.turn.id,
					role: "answer",
					jobId: answer.job.id,
					now: new Date("2026-01-07T03:04:09.000Z"),
					lease,
				});
				await expect(storage.research.resetInitialAttempt({
					channelId,
					workspaceId: started.workspace.id,
					expectedEvidenceJobId: evidence.job.id,
					expectedAnswerJobId: answer.job.id,
					now: new Date("2026-01-07T03:04:09.000Z"),
					lease,
				})).rejects.toMatchObject({ failure: "conflict" });
				let [claimedAnswer] = await storage.jobs.claim({
					channelId,
					claimOwner: "retry-worker",
					count: 1,
					ttlMs: 10_000,
					now: new Date("2026-01-07T03:04:09.000Z"),
					lease,
				});
				await storage.jobs.fail({
					channelId,
					jobId: claimedAnswer!.id,
					claimOwner: "retry-worker",
					claimGeneration: claimedAnswer!.claimGeneration,
					reason: "safe-retry",
					now: new Date("2026-01-07T03:04:10.000Z"),
					lease,
				});
				let reset = await storage.research.resetInitialAttempt({
					channelId,
					workspaceId: started.workspace.id,
					expectedEvidenceJobId: evidence.job.id,
					expectedAnswerJobId: answer.job.id,
					now: new Date("2026-01-07T03:04:11.000Z"),
					lease,
				});

				expect(reset).toMatchObject({
					repeated: false,
					turn: {
						id: started.turn.id,
						question: "Which contract failed?",
						evidenceJobId: undefined,
						answerJobId: undefined,
					},
				});
				expect(await storage.research.findTurnByJob(channelId, evidence.job.id))
					.toBeUndefined();
				expect(await storage.research.findTurnByJob(channelId, answer.job.id))
					.toBeUndefined();
				let replay = await storage.research.resetInitialAttempt({
					channelId,
					workspaceId: started.workspace.id,
					expectedEvidenceJobId: undefined,
					expectedAnswerJobId: undefined,
					now: new Date("2026-01-07T03:04:12.000Z"),
					lease,
				});
				expect(replay).toMatchObject({ repeated: true, turn: { id: started.turn.id } });
				await expect(storage.research.resetInitialAttempt({
					channelId,
					workspaceId: started.workspace.id,
					expectedEvidenceJobId: evidence.job.id,
					expectedAnswerJobId: undefined,
					now: new Date("2026-01-07T03:04:13.000Z"),
					lease,
				})).rejects.toMatchObject({ failure: "conflict" });
			} finally {
				await storage.close();
			}
		});

		it("enqueues a job that follows a target's generation only while that generation is still the target's latest", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let start = Date.parse("2026-01-07T03:04:00.000Z");
				let at = (ms: number) => new Date(start + ms);
				// A target no job was enqueued for has none.
				expect(await storage.jobs.target(channelId, "document-summary")).toBeUndefined();
				// A first job that names generation 0 is enqueued only while none was, as here.
				let first = await storage.jobs.enqueue(backgroundJob(channelId, lease, {
					whileGeneration: 0,
					id: id("first-job"),
					idempotencyKey: id("first-key"),
					fingerprint: "sha256:first",
					now: at(0),
				}));
				let newer = await storage.jobs.enqueue(backgroundJob(channelId, lease, {
					id: id("newer-job"),
					idempotencyKey: id("newer-key"),
					fingerprint: "sha256:newer",
					now: at(1),
				}));
				expect(newer.job.targetGeneration).toBe(2);
				expect(await storage.jobs.target(channelId, "document-summary")).toEqual({
					channelId,
					targetKey: "document-summary",
					generation: 2,
				});
				// One that follows the first, which a newer job has since followed: nothing is written.
				let stale = backgroundJob(channelId, lease, {
					id: id("stale-job"),
					idempotencyKey: id("stale-key"),
					fingerprint: "sha256:stale",
					now: at(2),
					whileGeneration: first.job.targetGeneration,
				});
				await expect(storage.jobs.enqueue(stale)).rejects.toMatchObject({
					name: "TargetMovedOn",
					failure: "conflict",
				});
				expect((await storage.jobs.get(channelId, newer.job.id))!.job.state).toBe("pending");
				expect(await storage.jobs.get(channelId, id("stale-job"))).toBeUndefined();
				// One that follows the latest is enqueued, and supersedes it as any other does.
				let follows = await storage.jobs.enqueue({
					...stale,
					whileGeneration: newer.job.targetGeneration,
					now: at(3),
				});
				expect(follows.job).toMatchObject({ state: "pending", targetGeneration: 3 });
				expect((await storage.jobs.get(channelId, newer.job.id))!.job.state).toBe("superseded");
				// Its key again answers as ever, whatever generation it names.
				expect(await storage.jobs.enqueue({ ...stale, whileGeneration: 1, now: at(4) })).toEqual({
					job: follows.job,
					repeated: true,
				});
			} finally {
				await storage.close();
			}
		});

		it("enqueues background targets idempotently without collaboration side effects", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let beforeChannel = await storage.channels.get(channelId);
				let beforeCollaboration = await storage.collaboration.load(channelId, new Date());
				expect(await storage.jobs.list(channelId, 20)).toEqual({ revision: 0, jobs: [] });
				await expect(storage.jobs.enqueue(backgroundJob(channelId, lease, { id: "" })))
					.rejects.toMatchObject({ failure: "conflict" });
				expect((await storage.jobs.list(channelId, 20))!.revision).toBe(0);

				let input = backgroundJob(channelId, lease, {
					id: id("first-job"),
					idempotencyKey: id("first-enqueue"),
					fingerprint: "sha256:first",
					input: { revision: 1, nested: ["source"] },
				});
				let first = await storage.jobs.enqueue(input);
				expect(first.repeated).toBe(false);
				expect(first.job).toMatchObject({
					state: "pending",
					targetGeneration: 1,
					revision: 1,
				});
				let repeated = await storage.jobs.enqueue({ ...input, id: id("ignored-job") });
				expect(repeated).toEqual({ job: first.job, repeated: true });
				expect((await storage.jobs.list(channelId, 20))!.revision).toBe(1);
				await expect(storage.jobs.enqueue({
					...input,
					id: id("conflicting-job"),
					fingerprint: "sha256:changed",
				})).rejects.toMatchObject({ failure: "conflict" });

				let second = await storage.jobs.enqueue(backgroundJob(channelId, lease, {
					fingerprint: "sha256:second",
					type: "research-answer",
					input: { revision: 2, question: "Which clients were tested?" },
					now: new Date(input.now.getTime() + 1),
				}));
				expect(second.job).toMatchObject({ targetGeneration: 2, revision: 2 });
				expect((await storage.jobs.get(channelId, first.job.id))!.job.state).toBe("superseded");
				let independent = await storage.jobs.enqueue(backgroundJob(channelId, lease, {
					targetKey: "research:evidence-1",
					type: "research-evidence",
					origin: "user",
					input: { query: "What changed in the API?" },
					now: new Date(input.now.getTime() + 2),
				}));
				expect(independent.job).toMatchObject({ targetGeneration: 1, revision: 3 });
				let page = await storage.jobs.list(channelId, 2);
				expect(page!.jobs.map(job => job.id)).toEqual([independent.job.id, second.job.id]);
				expect(page!.jobs.map(job => job.subject)).toEqual([
					"What changed in the API?",
					"Which clients were tested?",
				]);
				expect(page!.next).toBeDefined();
				expect("input" in page!.jobs[0]!).toBe(false);
				let remainder = await storage.jobs.list(channelId, 2, page!.next);
				expect(remainder!.jobs.map(job => job.id)).toEqual([first.job.id]);

				let detail = await storage.jobs.get(channelId, second.job.id);
				(detail!.job.input as { revision: number }).revision = 99;
				expect((await storage.jobs.get(channelId, second.job.id))!.job.input)
					.toEqual({ question: "Which clients were tested?", revision: 2 });
				expect(await storage.channels.get(channelId)).toEqual(beforeChannel);
				expect(await storage.collaboration.load(channelId, new Date())).toEqual(
					beforeCollaboration,
				);
			} finally {
				await storage.close();
			}
		});

		it("requires an archive allowance to cancel background work", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let now = new Date("2026-01-07T03:04:05.000Z");
				let queued = await storage.jobs.enqueue(backgroundJob(channelId, lease, { now }));
				await storage.channels.archive({
					id: channelId,
					now: new Date(now.getTime() + 1),
					lease: await testLease(storage),
				});

				let cancellation = {
					channelId,
					jobId: queued.job.id,
					now: new Date(now.getTime() + 2),
					lease,
				};
				await expect(storage.jobs.cancel(cancellation))
					.rejects.toMatchObject({ failure: "conflict" });
				expect((await storage.jobs.get(channelId, queued.job.id))!.job.state).toBe("pending");

				let cancelled = await storage.jobs.cancel({ ...cancellation, allowArchived: true });
				expect(cancelled.state).toBe("cancelled");
			} finally {
				await storage.close();
			}
		});

		it("fences claims and publishes a background artifact atomically", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let now = new Date();
				let queued = (await storage.jobs.enqueue(backgroundJob(channelId, lease, { now }))).job;
				let [claimed] = await storage.jobs.claim({
					channelId,
					claimOwner: "worker-1",
					count: 1,
					ttlMs: 10_000,
					now: new Date(now.getTime() + 1),
					lease,
				});
				expect(claimed).toMatchObject({
					id: queued.id,
					state: "running",
					attempts: 1,
					claimGeneration: 1,
					revision: 2,
				});
				let renewed = await storage.jobs.renew({
					channelId,
					jobId: claimed!.id,
					claimOwner: "worker-1",
					claimGeneration: claimed!.claimGeneration,
					expectedRevision: claimed!.revision,
					claimBinding: { ownerSessionId: "session-1", ownerGeneration: 3 },
					ttlMs: 10_000,
					now: new Date(now.getTime() + 2),
					lease,
				});
				expect(renewed).toMatchObject({
					revision: 3,
					claimBinding: { ownerSessionId: "session-1" },
				});
				await expect(storage.jobs.renew({
					channelId,
					jobId: claimed!.id,
					claimOwner: "worker-1",
					claimGeneration: claimed!.claimGeneration,
					expectedRevision: claimed!.revision,
					claimBinding: { ownerSessionId: "stale-session" },
					ttlMs: 20_000,
					now: new Date(now.getTime() + 3),
					lease,
				})).rejects.toMatchObject({ failure: "conflict" });
				await expect(storage.jobs.settle({
					channelId,
					jobId: claimed!.id,
					claimOwner: "worker-1",
					claimGeneration: claimed!.claimGeneration + 1,
					artifact: { abstract: "wrong" },
					now: new Date(now.getTime() + 3),
					lease,
				})).rejects.toMatchObject({ failure: "conflict" });
				expect((await storage.jobs.get(channelId, claimed!.id))!.artifact).toBeUndefined();

				let requeued = await storage.jobs.requeue({
					channelId,
					jobId: claimed!.id,
					claimOwner: "worker-1",
					claimGeneration: claimed!.claimGeneration,
					availableAt: new Date(now.getTime() + 4),
					reason: "retry",
					countFailure: true,
					now: new Date(now.getTime() + 3),
					lease,
				});
				expect(requeued).toMatchObject({
					state: "pending",
					revision: 4,
					reason: "retry",
					failures: 1,
				});
				let [secondClaim] = await storage.jobs.claim({
					channelId,
					claimOwner: "worker-2",
					count: 1,
					ttlMs: 10_000,
					now: new Date(now.getTime() + 5),
					lease,
				});
				expect(secondClaim).toMatchObject({ attempts: 2, claimGeneration: 2, revision: 5 });
				let paused = await storage.jobs.pause({
					channelId,
					jobId: secondClaim!.id,
					expectedRevision: secondClaim!.revision,
					reason: "owner-unavailable",
					now: new Date(now.getTime() + 6),
					lease,
				});
				expect(paused).toMatchObject({ state: "paused", revision: 6 });
				await expect(storage.jobs.fail({
					channelId,
					jobId: secondClaim!.id,
					claimOwner: "worker-2",
					claimGeneration: secondClaim!.claimGeneration,
					reason: "late",
					now: new Date(now.getTime() + 7),
					lease,
				})).rejects.toMatchObject({ failure: "conflict" });
				let resumed = await storage.jobs.resume({
					channelId,
					jobId: paused.id,
					expectedRevision: paused.revision,
					availableAt: new Date(now.getTime() + 8),
					now: new Date(now.getTime() + 8),
					lease,
				});
				expect(resumed).toMatchObject({ state: "pending", revision: 7 });
				let [finalClaim] = await storage.jobs.claim({
					channelId,
					claimOwner: "worker-3",
					count: 1,
					ttlMs: 10_000,
					now: new Date(now.getTime() + 9),
					lease,
				});
				let completed = await storage.jobs.settle({
					channelId,
					jobId: finalClaim!.id,
					claimOwner: "worker-3",
					claimGeneration: finalClaim!.claimGeneration,
					artifact: { abstract: "Current summary", sources: [] },
					now: new Date(now.getTime() + 10),
					lease,
				});
				expect(completed.job).toMatchObject({ state: "completed", revision: 9 });
				expect(completed.artifact).toMatchObject({
					revision: 9,
					value: { abstract: "Current summary", sources: [] },
				});
				(completed.artifact!.value as { abstract: string }).abstract = "mutated";
				expect((await storage.jobs.get(channelId, completed.job.id))!.artifact!.value)
					.toMatchObject({ abstract: "Current summary" });
				await expect(storage.jobs.cancel({
					channelId,
					jobId: completed.job.id,
					now: new Date(now.getTime() + 11),
					lease,
				})).rejects.toMatchObject({ failure: "conflict" });
			} finally {
				await storage.close();
			}
		});

		it("reclaims expired background claims and rejects a fenced writer", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let now = new Date();
				let queued = (await storage.jobs.enqueue(backgroundJob(channelId, lease, { now }))).job;
				let [first] = await storage.jobs.claim({
					channelId,
					claimOwner: "old-worker",
					count: 1,
					ttlMs: 1,
					now,
					lease,
				});
				let [replacement] = await storage.jobs.claim({
					channelId,
					claimOwner: "new-worker",
					count: 1,
					ttlMs: 10_000,
					now: new Date(now.getTime() + 2),
					lease,
				});
				expect(replacement).toMatchObject({
					id: queued.id,
					attempts: 2,
					claimGeneration: 2,
				});
				await expect(storage.jobs.fail({
					channelId,
					jobId: queued.id,
					claimOwner: "old-worker",
					claimGeneration: first!.claimGeneration,
					reason: "stale",
					now: new Date(now.getTime() + 3),
					lease,
				})).rejects.toMatchObject({ failure: "conflict" });
				let failed = await storage.jobs.fail({
					channelId,
					jobId: queued.id,
					claimOwner: "new-worker",
					claimGeneration: replacement!.claimGeneration,
					reason: "attempts-exhausted",
					now: new Date(now.getTime() + 4),
					lease,
				});
				expect(failed.state).toBe("failed");

				expect(await storage.leases.release(lease)).toBe(true);
				let nextLease = await storage.leases.acquire(lease.name, "replacement", 60_000);
				expect(nextLease).toBeDefined();
				await expect(storage.jobs.enqueue(backgroundJob(channelId, lease)))
					.rejects.toMatchObject({ failure: "conflict" });
			} finally {
				await storage.close();
			}
		});

		it("persists bounded progress only for the active background claim", async () => {
			let storage = await opened(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let now = new Date("2026-01-06T03:04:05.000Z");
				let queued = (await storage.jobs.enqueue(backgroundJob(channelId, lease, { now }))).job;
				let [firstClaim] = await storage.jobs.claim({
					channelId,
					claimOwner: "progress-worker-1",
					count: 1,
					ttlMs: 60_000,
					now: new Date(now.getTime() + 1),
					lease,
				});
				expect(firstClaim!.progress).toEqual([]);
				let beforeInvalid = (await storage.jobs.list(channelId, 10))!.revision;
				await expect(storage.jobs.appendProgress({
					channelId,
					jobId: queued.id,
					claimOwner: "progress-worker-1",
					claimGeneration: firstClaim!.claimGeneration,
					stage: "invalid stage",
					label: "Invalid",
					state: "started",
					now: new Date(now.getTime() + 2),
					lease,
				})).rejects.toMatchObject({ failure: "conflict" });
				expect((await storage.jobs.list(channelId, 10))!.revision).toBe(beforeInvalid);
				await expect(storage.jobs.appendProgress({
					channelId,
					jobId: queued.id,
					claimOwner: "progress-worker-1",
					claimGeneration: firstClaim!.claimGeneration,
					stage: "public-web",
					label: "Public web research",
					state: "interrupted",
					now: new Date(now.getTime() + 2),
					lease,
				})).rejects.toMatchObject({ failure: "conflict" });
				expect((await storage.jobs.list(channelId, 10))!.revision).toBe(beforeInvalid);
				await expect(storage.jobs.appendProgress({
					channelId,
					jobId: queued.id,
					claimOwner: "progress-worker-1",
					claimGeneration: firstClaim!.claimGeneration + 1,
					stage: "public-web",
					label: "Public web research",
					state: "started",
					now: new Date(now.getTime() + 2),
					lease,
				})).rejects.toMatchObject({ failure: "conflict" });
				let firstProgress = await storage.jobs.appendProgress({
					channelId,
					jobId: queued.id,
					claimOwner: "progress-worker-1",
					claimGeneration: firstClaim!.claimGeneration,
					stage: "public-web",
					label: "Public web research",
					state: "started",
					now: new Date(now.getTime() + 2),
					lease,
				});
				expect(firstProgress.progress).toMatchObject([{
					attempt: 1,
					stage: "public-web",
					label: "Public web research",
					state: "started",
				}]);
				let interrupted = await storage.jobs.appendProgress({
					channelId,
					jobId: queued.id,
					claimOwner: "progress-worker-1",
					claimGeneration: firstClaim!.claimGeneration,
					stage: "public-web",
					label: "Public web research",
					state: "interrupted",
					reason: "attempt-error",
					now: new Date(now.getTime() + 3),
					lease,
				});
				expect(interrupted.progress.at(-1)).toMatchObject({
					state: "interrupted",
					reason: "attempt-error",
				});
				await storage.jobs.requeue({
					channelId,
					jobId: queued.id,
					claimOwner: "progress-worker-1",
					claimGeneration: firstClaim!.claimGeneration,
					availableAt: new Date(now.getTime() + 3),
					reason: "retry",
					countFailure: true,
					now: new Date(now.getTime() + 4),
					lease,
				});
				let [secondClaim] = await storage.jobs.claim({
					channelId,
					claimOwner: "progress-worker-2",
					count: 1,
					ttlMs: 60_000,
					now: new Date(now.getTime() + 5),
					lease,
				});
				let current = await storage.jobs.appendProgress({
					channelId,
					jobId: queued.id,
					claimOwner: "progress-worker-2",
					claimGeneration: secondClaim!.claimGeneration,
					stage: "public-web",
					label: "Public web research",
					state: "started",
					now: new Date(now.getTime() + 6),
					lease,
				});
				expect(current.progress.map(entry => entry.attempt)).toEqual([1, 1, 2]);
				for (let index = 0; index < BACKGROUND_JOB_PROGRESS_LIMIT; index++) {
					current = await storage.jobs.appendProgress({
						channelId,
						jobId: queued.id,
						claimOwner: "progress-worker-2",
						claimGeneration: secondClaim!.claimGeneration,
						stage: `step-${index}`,
						label: `Progress step ${index}`,
						state: index % 2 === 0 ? "started" : "completed",
						now: new Date(now.getTime() + 7 + index),
						lease,
					});
				}
				expect(current.progress).toHaveLength(BACKGROUND_JOB_PROGRESS_LIMIT);
				expect(current.progress.at(-1)?.stage).toBe(`step-${BACKGROUND_JOB_PROGRESS_LIMIT - 1}`);
				let page = await storage.jobs.list(channelId, 10);
				expect(page!.jobs[0]!.progress).toEqual(current.progress);
				page!.jobs[0]!.progress[0]!.label = "mutated";
				expect((await storage.jobs.get(channelId, queued.id))!.job.progress[0]!.label)
					.not.toBe("mutated");
			} finally {
				await storage.close();
			}
		});

		it("fences competing lease owners", async () => {
			let storage = await opened(factory);
			try {
				let name = id("writer");
				let first = await storage.leases.acquire(name, "one", 30_000);
				expect(first).toBeDefined();
				expect(await storage.leases.acquire(name, "two", 30_000)).toBeUndefined();
				let renewed = await storage.leases.renew(first!, 30_000);
				expect(renewed!.fencing).toBe(first!.fencing);
				expect(await storage.leases.release(renewed!)).toBe(true);
				let second = await storage.leases.acquire(name, "two", 30_000);
				expect(second!.fencing).toBeGreaterThan(first!.fencing);
			} finally {
				await storage.close();
			}
		});

		it("refuses a commit from an expired lease holder", async () => {
			let storage = await opened(factory);
			try {
				let { channelId } = await userAndChannel(storage);
				let name = id("short-writer");
				let first = await storage.leases.acquire(name, "one", 5);
				expect(first).toBeDefined();
				await Bun.sleep(20);
				let second = await storage.leases.acquire(name, "two", 30_000);
				expect(second).toBeDefined();

				try {
					await storage.collaboration.commit({
						channelId,
						lease: first!,
						expectedRevision: 0,
						operationId: id("stale-writer"),
						epoch: "epoch-1",
						update: new Uint8Array([1]),
						events: [],
						now: new Date(),
					});
					expect.unreachable();
				} catch (err) {
					expect(err).toBeInstanceOf(StorageError);
					expect((err as StorageError).failure).toBe("conflict");
				}
			} finally {
				await storage.close();
			}
		});

		it("lists recently active unarchived channels and catches up pre-read state by sequence and epoch", async () => {
			let storage = await opened(factory);
			try {
				let t0 = new Date("2026-06-01T10:00:00.000Z");
				let t1 = new Date("2026-06-01T10:05:00.000Z");
				let t2 = new Date("2026-06-01T10:10:00.000Z");
				let tBackward = new Date("2026-06-01T09:00:00.000Z");
				let { userId, channelId, lease } = await userAndChannel(storage);
				// Ensure channelId has a timestamp >= t1 via a touch commit or fresh channel.
				let activeChannelId = id("active-channel");
				await storage.channels.create({
					id: activeChannelId,
					repositoryId: "repo-1",
					repositoryOwner: "acme",
					repositoryName: "plans",
					title: "Active plan",
					createdBy: userId,
					now: t1,
				});
				channelId = activeChannelId;
				let oldChannelId = id("old-channel");
				await storage.channels.create({
					id: oldChannelId,
					repositoryId: "repo-1",
					repositoryOwner: "acme",
					repositoryName: "plans",
					title: "Old plan",
					createdBy: userId,
					now: t0,
				});
				let archivedChannelId = id("archived-channel");
				await storage.channels.create({
					id: archivedChannelId,
					repositoryId: "repo-1",
					repositoryOwner: "acme",
					repositoryName: "plans",
					title: "Archived plan",
					createdBy: userId,
					now: t2,
				});
				await storage.channels.archive({ id: archivedChannelId, now: t2, lease });

				let recent = await storage.channels.recentActive(
					10,
					new Date("2026-06-01T10:04:00.000Z"),
				);
				expect(recent).toContain(channelId);
				expect(recent).not.toContain(oldChannelId);
				expect(recent).not.toContain(archivedChannelId);

				let initialSidecar = {
					version: 1,
					revision: 1,
					documentSeq: 1,
					openQuestions: [],
					questions: [],
					threads: [],
					transcript: [
						{ id: "m1", author: { kind: "member", handle: "ana" }, text: "one", ts: 1, seq: 1 },
					],
				};
				await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: id("op-1"),
					epoch: "ep-1",
					update: new Uint8Array([10, 11]),
					sidecar: initialSidecar,
					events: [],
					now: t1,
				});
				await storage.collaboration.checkpoint({
					channelId,
					lease,
					expectedRevision: 1,
					generation: id("gen-1"),
					revision: 1,
					throughSequence: 1,
					epoch: "ep-1",
					source: "# Plan\n",
					sourceHash: "sha256:one",
					document: new Uint8Array([10, 11]),
					sidecar: initialSidecar,
					createdAt: t1,
				});

				let entries = await storage.collaboration.transcriptEntries(channelId, 1);
				expect(entries).toBeDefined();
				expect(entries!.map(row => row.id)).toEqual(["m1"]);
				expect(await storage.collaboration.transcriptEntries(channelId, 99)).toBeUndefined();

				let cursor = {
					revision: 1,
					sequence: 1,
					epoch: "ep-1",
					throughSequence: 1,
					transcriptDigests: new Map(
						entries!.map(row => [row.id, { ord: row.ord, digest: row.digest }]),
					),
				};

				// Unchanged without waiting Chat queue rows.
				let unchanged = await storage.collaboration.catchUp(channelId, cursor, t2);
				expect(unchanged.kind).toBe("unchanged");
				if (unchanged.kind === "unchanged") {
					expect(unchanged.hasChatQueue).toBe(false);
					expect(unchanged.latestSequence).toBe(1);
					expect(unchanged.throughSequence).toBe(1);
				}

				// Writing a Chat queue row does not change revision/sequence, yet catchUp reports hasChatQueue.
				await storage.chatQueue.put(lease, {
					channelId,
					thread: "",
					entryId: "m1",
					userId,
					handle: "ana",
					createdAt: t2,
				});
				let unchangedWithQueue = await storage.collaboration.catchUp(channelId, cursor, t2);
				expect(unchangedWithQueue.kind).toBe("unchanged");
				if (unchangedWithQueue.kind === "unchanged") {
					expect(unchangedWithQueue.hasChatQueue).toBe(true);
				}
				// Standby refresh passes includeChatQueue=false so it skips checking chat_queue.
				let skippedQueue = await storage.collaboration.catchUp(channelId, cursor, t2, false);
				expect(skippedQueue.kind).toBe("unchanged");
				if (skippedQueue.kind === "unchanged") {
					expect(skippedQueue.hasChatQueue).toBe(false);
				}
				await storage.chatQueue.delete(lease, channelId, "", "m1");

				// Journal delta (even with a backward timestamp!) returns only sequence > cursor.sequence
				// and only changed/added transcript rows.
				let sidecar2 = {
					...initialSidecar,
					revision: 2,
					documentSeq: 2,
					transcript: [
						...initialSidecar.transcript,
						{ id: "m2", author: { kind: "member", handle: "ana" }, text: "two", ts: 2, seq: 2 },
					],
				};
				await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 1,
					operationId: id("op-2"),
					epoch: "ep-1",
					update: new Uint8Array([20, 21]),
					sidecar: sidecar2,
					events: [],
					now: tBackward,
				});
				let delta = await storage.collaboration.catchUp(channelId, cursor, tBackward);
				expect(delta.kind).toBe("delta");
				if (delta.kind === "delta") {
					expect(delta.updates.map(item => item.sequence)).toEqual([2]);
					expect(delta.hasChatQueue).toBe(false);
					expect(delta.transcriptDelta?.orderedIds).toEqual(["m1", "m2"]);
					expect(delta.transcriptDelta?.changed.map(row => row.id)).toEqual(["m2"]);
				}

				// Checkpoint advancing throughSequence within CHECKPOINT_RETAIN_UPDATES still allows
				// "delta" catch-up because the retained prefix proves no update > cursor.sequence was pruned,
				// while cold load still replays ONLY updates > throughSequence.
				await storage.collaboration.checkpoint({
					channelId,
					lease,
					expectedRevision: 2,
					generation: id("gen-2"),
					revision: 2,
					throughSequence: 2,
					epoch: "ep-1",
					source: "# Plan\n\nTwo.\n",
					sourceHash: "sha256:two",
					document: new Uint8Array([10, 11, 20, 21]),
					sidecar: sidecar2,
					createdAt: t2,
				});
				await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 2,
					operationId: id("op-3"),
					epoch: "ep-1",
					update: new Uint8Array([30, 31]),
					sidecar: { ...sidecar2, revision: 3, documentSeq: 3 },
					events: [],
					now: t2,
				});
				let coldAfterRetain = (await storage.collaboration.load(channelId, t2))!;
				expect(coldAfterRetain.snapshot?.throughSequence).toBe(2);
				expect(coldAfterRetain.updates.map(item => item.sequence)).toEqual([3]);

				let retainedDelta = await storage.collaboration.catchUp(channelId, cursor, t2);
				expect(retainedDelta.kind).toBe("delta");
				if (retainedDelta.kind === "delta") {
					expect(retainedDelta.throughSequence).toBe(2);
					expect(retainedDelta.updates.map(item => item.sequence)).toEqual([2, 3]);
					expect(retainedDelta.transcriptDelta?.orderedIds).toEqual(["m1", "m2"]);
					expect(retainedDelta.transcriptDelta?.changed.map(row => row.id)).toEqual(["m2"]);
				}

				// Advancing a checkpoint past cursor.sequence + CHECKPOINT_RETAIN_UPDATES prunes the
				// retained prefix and forces catchUp to fall back cleanly to "checkpoint".
				let rev = 3;
				let seq = 3;
				for (let step = 0; step < CHECKPOINT_RETAIN_UPDATES; step++) {
					let committed = await storage.collaboration.commit({
						channelId,
						lease,
						expectedRevision: rev,
						operationId: id(`op-tail-${step}`),
						epoch: "ep-1",
						update: new Uint8Array([step & 0xff]),
						events: [],
						now: t2,
					});
					rev = committed.revision;
					seq = committed.sequence;
				}
				let checkpointThrough = seq;
				await storage.collaboration.checkpoint({
					channelId,
					lease,
					expectedRevision: rev,
					generation: id("gen-pruned"),
					revision: rev,
					throughSequence: checkpointThrough,
					epoch: "ep-1",
					source: "# Plan\n\nPruned.\n",
					sourceHash: "sha256:pruned",
					document: new Uint8Array([99]),
					sidecar: { ...sidecar2, revision: rev, documentSeq: seq },
					createdAt: t2,
				});
				let trailing = await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: rev,
					operationId: id("op-trailing"),
					epoch: "ep-1",
					update: new Uint8Array([77]),
					events: [],
					now: t2,
				});
				rev = trailing.revision;
				let checkpointed = await storage.collaboration.catchUp(channelId, cursor, t2);
				expect(checkpointed.kind).toBe("checkpoint");
				if (checkpointed.kind === "checkpoint") {
					expect(checkpointed.snapshot.throughSequence).toBe(checkpointThrough);
					expect(checkpointed.updates.map(item => item.sequence)).toEqual([trailing.sequence]);
				}

				// Epoch replacement forces "full".
				await storage.collaboration.replace({
					channelId,
					lease,
					expectedRevision: rev,
					operationId: id("op-replace"),
					generation: id("gen-3"),
					epoch: "ep-2",
					source: "# Replaced\n",
					sourceHash: "sha256:three",
					document: new Uint8Array([40]),
					sidecar: { ...sidecar2, revision: rev + 1, documentSeq: trailing.sequence + 1 },
					now: t2,
				});
				let full = await storage.collaboration.catchUp(channelId, cursor, t2);
				expect(full.kind).toBe("full");
				if (full.kind === "full") {
					expect(full.loaded.snapshot?.epoch).toBe("ep-2");
				}

				// Deleting the channel returns "missing".
				await storage.channels.delete({ id: channelId, lease });
				let missingResult = await storage.collaboration.catchUp(channelId, cursor, t2);
				expect(missingResult).toEqual({ kind: "missing" });
			} finally {
				await storage.close();
			}
		});
	});
}
