import { expect, test } from "bun:test";

import { Router } from "../http/router";
import { type GitProxyRoutes, registerGitProxyRoutes } from "./git-routes";
import { MintRefusal } from "./git-access";
import { sweepStaleStagingRefs } from "./git-staging-sweep";
import type { AccessContext } from "../git-proxy/access";
import type { InstallationTokenRequest } from "../github/installation-tokens";
import { userAndChannel } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";

const SECRET = "s".repeat(48);
const OP_KEY = new Uint8Array(32).fill(9);
const CONTEXT: AccessContext = {
	launch: { kind: "run", runId: "B_1" },
	machineId: "M_1",
	userId: "U_alice",
	documentId: "D_1",
	repository: { id: "R_kgDOscore", owner: "Octo-Org", name: "Score" },
};

function routes(overrides: Partial<GitProxyRoutes> = {}) {
	let minted: InstallationTokenRequest[] = [];
	let router = new Router();
	registerGitProxyRoutes(router, {
		secret: SECRET,
		keys: () => [{ id: "0123456789abcdef", x: "x".repeat(43) }],
		access: async token =>
			token === "chopin_git_live"
				? { ok: true, context: CONTEXT }
				: token === "chopin_git_spike"
				? { ok: true, context: { ...CONTEXT, readOnly: true } }
				: {
					ok: false,
					refusal: { status: 401, error: "launch-ended", message: "That launch ended." },
				},
		installations: {
			async mint(request) {
				minted.push(request);
				if (request.repositoryId !== CONTEXT.repository.id) {
					throw new MintRefusal(403, "repository-forbidden", "Another repository.");
				}
				return { token: "ghs_minted", expiresAt: 1_800_000_000_000 };
			},
		},
		...overrides,
	});
	async function ask(path: string, body?: unknown, secret = SECRET) {
		let response = await router.handle(
			new Request(`http://chopin.internal${path}`, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					...(secret === "" ? {} : { authorization: `Bearer ${secret}` }),
					"content-type": "application/json",
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
		);
		return { status: response!.status, body: await response!.json() as unknown };
	}
	return { ask, minted };
}

test("every internal route is refused without the shared secret, compared exactly", async () => {
	let { ask, minted } = routes();
	for (let secret of ["", "wrong", `${SECRET}x`, SECRET.slice(1)]) {
		expect(await ask("/api/internal/git/keys", undefined, secret)).toEqual({
			status: 403,
			body: { error: "internal-forbidden" },
		});
		expect((await ask("/api/internal/git/access", { token: "chopin_git_live" }, secret)).status)
			.toBe(403);
		expect(
			(await ask(
				"/api/internal/git/installation-token",
				{ token: "chopin_git_live", repositoryId: "R_kgDOscore", permissions: "read" },
				secret,
			)).status,
		).toBe(403);
	}
	expect(minted).toEqual([]);
});

test("the keys route lists the git audience's public keys", async () => {
	expect(await routes().ask("/api/internal/git/keys")).toEqual({
		status: 200,
		body: { keys: [{ id: "0123456789abcdef", x: "x".repeat(43) }] },
	});
});

test("the access route answers the context, or the refusal with its own status", async () => {
	let { ask } = routes();
	expect(await ask("/api/internal/git/access", { token: "chopin_git_live" })).toEqual({
		status: 200,
		body: CONTEXT,
	});
	expect(await ask("/api/internal/git/access", { token: "chopin_git_dead" })).toEqual({
		status: 401,
		body: { error: "launch-ended", message: "That launch ended." },
	});
	expect((await ask("/api/internal/git/access", { token: "" })).status).toBe(400);
	expect((await ask("/api/internal/git/access", { token: "t", extra: 1 })).status).toBe(400);
});

test("installation tokens serve read and write without trusting a proxy-supplied repository name", async () => {
	let { ask, minted } = routes({
		installations: {
			async mint(request) {
				minted.push(request);
				let wantsWrite = request.permissions.contents === "write";
				return {
					token: "ghs_minted",
					expiresAt: 1_800_000_000_000,
					...(wantsWrite ? { workflowEdits: true } : {}),
				};
			},
		},
	});
	expect(
		await ask("/api/internal/git/installation-token", {
			token: "chopin_git_live",
			repositoryId: "R_kgDOscore",
			permissions: "read",
		}),
	).toEqual({ status: 200, body: { token: "ghs_minted", expiresAt: 1_800_000_000_000 } });
	expect(
		await ask("/api/internal/git/installation-token", {
			token: "chopin_git_live",
			repositoryId: "R_kgDOscore",
			permissions: "write",
		}),
	).toEqual({
		status: 200,
		body: { token: "ghs_minted", expiresAt: 1_800_000_000_000, workflowEdits: true },
	});
	// A proxy-supplied repositoryFullName is rejected rather than trusted.
	expect(
		(await ask("/api/internal/git/installation-token", {
			token: "chopin_git_live",
			repositoryId: "R_kgDOscore",
			permissions: "write",
			repositoryFullName: "Octo-Org/Score",
		})).status,
	).toBe(400);
	expect(minted.map(request => request.permissions)).toEqual([
		{ contents: "read", metadata: "read" },
		{ contents: "write", metadata: "read" },
	]);
});

test("internal ref and staging routes bind reads, holds, mutations, and staging to authorized launches and server-signed operations", async () => {
	let storage = new MemoryStorage();
	let { channelId, repositoryId, lease } = await userAndChannel(storage);
	let now = new Date();
	let deletedRemote: string[] = [];
	let liveContext: AccessContext = {
		launch: { kind: "run", runId: "B_1" },
		machineId: "M_1",
		userId: "U_alice",
		documentId: channelId,
		repository: { id: repositoryId, owner: "octo-org", name: "score" },
	};
	let launchLive = true;
	let { ask } = routes({
		access: async token => {
			if (token === "chopin_git_live" && launchLive) return { ok: true, context: liveContext };
			if (token === "chopin_git_spike") {
				return { ok: true, context: { ...liveContext, readOnly: true } };
			}
			return {
				ok: false,
				refusal: { status: 403, error: "launch-ended", message: "That launch ended." },
			};
		},
		refs: {
			store: storage.documentRefs,
			lease: () => lease,
			now: async () => now,
			operationKey: OP_KEY,
			sweep: options =>
				sweepStaleStagingRefs(
					{
						refs: storage.documentRefs,
						lease: () => lease,
						now: async () => now,
						deleteRemote: async staged => {
							deletedRemote.push(staged.ref);
							return "deleted";
						},
					},
					options,
				),
		},
	});
	let ref = "refs/heads/chopin/feat";
	let sha1 = "a".repeat(40);
	let sha2 = "b".repeat(40);

	// Missing secret is refused.
	expect(
		(await ask("/api/internal/git/refs/owner", {
			token: "chopin_git_live",
			repositoryId,
			ref,
		}, "wrong")).status,
	).toBe(403);
	// Missing token or mismatched repositoryId/documentId are refused on reads and takes.
	expect((await ask("/api/internal/git/refs/owner", { repositoryId, ref })).status).toBe(400);
	expect(
		(await ask("/api/internal/git/refs/owner", {
			token: "chopin_git_live",
			repositoryId: "R_other",
			ref,
		})).status,
	).toBe(403);
	expect(
		(await ask("/api/internal/git/refs/in-pr-branches", {
			token: "chopin_git_live",
			repositoryId,
			ref,
			documentId: "D_other",
		})).status,
	).toBe(403);
	expect(
		(await ask("/api/internal/git/refs/take", {
			repositoryId,
			ref,
			holder: "h1",
			documentId: channelId,
			operation: "create",
			holdMs: 60_000,
		})).status,
	).toBe(400);
	expect(
		(await ask("/api/internal/git/refs/take", {
			token: "chopin_git_live",
			repositoryId: "R_other",
			ref,
			holder: "h1",
			documentId: channelId,
			operation: "create",
			holdMs: 60_000,
		})).status,
	).toBe(403);
	expect(
		(await ask("/api/internal/git/refs/take", {
			token: "chopin_git_live",
			repositoryId,
			ref,
			holder: "h1",
			documentId: "D_other",
			operation: "create",
			holdMs: 60_000,
		})).status,
	).toBe(403);
	// Prototype (read-only) runs cannot take holds.
	expect(
		(await ask("/api/internal/git/refs/take", {
			token: "chopin_git_spike",
			repositoryId,
			ref,
			holder: "h1",
			documentId: channelId,
			operation: "create",
			holdMs: 60_000,
		})).status,
	).toBe(403);
	// Non-branch ref, invalid holder (`..`), or invalid staging index is refused with 400.
	expect(
		(await ask("/api/internal/git/refs/take", {
			token: "chopin_git_live",
			repositoryId,
			ref,
			holder: "a..b",
			documentId: channelId,
			operation: "create",
			holdMs: 60_000,
		})).status,
	).toBe(400);
	expect(
		(await ask("/api/internal/git/refs/owner", {
			token: "chopin_git_live",
			repositoryId,
			ref: "refs/tags/v1",
		})).status,
	).toBe(400);
	expect(
		(await ask("/api/internal/git/staging/record", {
			token: "chopin_git_live",
			operationToken: "forged",
			repositoryId,
			index: -1,
		})).status,
	).toBe(400);

	// Full create -> update -> delete lifecycle with server-issued operationToken.
	expect(
		await ask("/api/internal/git/refs/owner", {
			token: "chopin_git_live",
			repositoryId,
			ref,
		}),
	).toEqual({ status: 200, body: { owner: null } });

	let takeCreate = await ask("/api/internal/git/refs/take", {
		token: "chopin_git_live",
		repositoryId,
		ref,
		holder: "h1",
		documentId: channelId,
		operation: "create",
		holdMs: 60_000,
	});
	expect(takeCreate.status).toBe(200);
	let createOp = (takeCreate.body as { taken: boolean; operationToken: string }).operationToken;
	expect(typeof createOp).toBe("string");
	expect(createOp.length).toBeGreaterThan(20);

	// Forged operationToken, wrong operation, or wrong ref are refused.
	expect(
		(await ask("/api/internal/git/refs/created", {
			operationToken: "forged.token",
			repositoryId,
			ref,
			holder: "h1",
			sha: sha1,
		})).status,
	).toBe(403);
	expect(
		(await ask("/api/internal/git/refs/updated", {
			operationToken: createOp,
			repositoryId,
			ref,
			holder: "h1",
			old: sha1,
			sha: sha2,
		})).status,
	).toBe(403);
	expect(
		(await ask("/api/internal/git/refs/created", {
			operationToken: createOp,
			repositoryId,
			ref: "refs/heads/other",
			holder: "h1",
			sha: sha1,
		})).status,
	).toBe(403);

	let created = await ask("/api/internal/git/refs/created", {
		operationToken: createOp,
		repositoryId,
		ref,
		holder: "h1",
		sha: sha1,
	});
	expect(created.status).toBe(200);
	let epoch = (created.body as { owner: { epoch: number } }).owner.epoch;
	expect(epoch).toBeGreaterThanOrEqual(1);
	expect(
		await ask("/api/internal/git/refs/in-pr-branches", {
			token: "chopin_git_live",
			repositoryId,
			ref,
			documentId: channelId,
		}),
	).toEqual({ status: 200, body: { inPullRequestBranches: true } });

	let takeUpdate = await ask("/api/internal/git/refs/take", {
		token: "chopin_git_live",
		repositoryId,
		ref,
		holder: "h2",
		documentId: channelId,
		operation: "update",
		epoch,
		holdMs: 60_000,
	});
	let updateOp = (takeUpdate.body as { taken: boolean; operationToken: string }).operationToken;
	let renewed = await ask("/api/internal/git/refs/renew", {
		token: "chopin_git_live",
		operationToken: updateOp,
		repositoryId,
		ref,
		holder: "h2",
		documentId: channelId,
		operation: "update",
		epoch,
		holdMs: 60_000,
	});
	expect(renewed.status).toBe(200);
	let renewedOp = (renewed.body as { renewed: boolean; operationToken: string }).operationToken;
	expect(
		await ask("/api/internal/git/refs/updated", {
			operationToken: renewedOp,
			repositoryId,
			ref,
			holder: "h2",
			old: sha1,
			sha: sha2,
		}),
	).toEqual({ status: 200, body: { updated: true } });

	// Staging record requires live writable launch + matching active hold operationToken; server
	// assigns a distinct non-reusable remote staging ref name bound to the hold's generation.
	let takeDelete = await ask("/api/internal/git/refs/take", {
		token: "chopin_git_live",
		repositoryId,
		ref,
		holder: "push-live-1",
		documentId: channelId,
		operation: "delete",
		epoch,
		holdMs: 60_000,
	});
	let deleteOp = (takeDelete.body as { taken: boolean; operationToken: string }).operationToken;
	expect(
		(await ask("/api/internal/git/staging/record", {
			token: "chopin_git_live",
			operationToken: "forged.token",
			repositoryId,
			index: 0,
		})).status,
	).toBe(403);
	let recordedStage = await ask("/api/internal/git/staging/record", {
		token: "chopin_git_live",
		operationToken: deleteOp,
		repositoryId,
		index: 0,
	});
	expect(recordedStage.status).toBe(200);
	let { ref: stagedRef, stagingToken: stageToken } = recordedStage.body as {
		ok: boolean;
		ref: string;
		stagingToken: string;
	};
	expect(stagedRef).toMatch(/^refs\/chopin\/staging\/push-live-1\/[1-9][0-9]*-0$/);
	expect(typeof stageToken).toBe("string");
	// Sweep skips active hold.
	expect(await ask("/api/internal/git/staging/sweep", { olderThanMs: 0 })).toEqual({
		status: 200,
		body: { swept: 0, skipped: 1, failed: 0 },
	});
	// Even after the launch ends, the authorized operationToken can settle the in-flight delete,
	// and crash sweep can still clean up the server-established staging record.
	launchLive = false;
	expect(
		await ask("/api/internal/git/refs/deleted", {
			operationToken: deleteOp,
			repositoryId,
			ref,
			holder: "push-live-1",
			old: sha2,
		}),
	).toEqual({ status: 200, body: { ok: true } });
	// Staging delete refuses forged/mismatched stagingToken.
	expect(
		(await ask("/api/internal/git/staging/delete", {
			stagingToken: createOp,
			repositoryId,
			ref: stagedRef,
		})).status,
	).toBe(403);
	expect(await ask("/api/internal/git/staging/sweep", { olderThanMs: 0 })).toEqual({
		status: 200,
		body: { swept: 1, skipped: 0, failed: 0 },
	});
	expect(deletedRemote).toEqual([stagedRef]);
	launchLive = true;
	expect(
		await ask("/api/internal/git/refs/owner", {
			token: "chopin_git_live",
			repositoryId,
			ref,
		}),
	).toEqual({ status: 200, body: { owner: null } });
	// Once the hold is gone, staging/record with an old operationToken is refused.
	expect(
		(await ask("/api/internal/git/staging/record", {
			token: "chopin_git_live",
			operationToken: deleteOp,
			repositoryId,
			index: 1,
		})).status,
	).toBe(403);

	// Replaying an earlier operationToken cannot settle a replacement hold even when the caller
	// reuses the exact same holder string on a second document; each hold generation receives a
	// distinct remote staging ref name so a delayed remote DELETE for hold 1 can never erase hold 2's
	// remote ref, and ordinary staging/delete cannot remove a row while a sweep owns it.
	let secondDoc = "doc-second";
	await storage.channels.create({
		id: secondDoc,
		repositoryId,
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: "Second doc",
		createdBy: (await storage.channels.get(channelId))!.createdBy,
		now,
	});
	let doc2Context: AccessContext = { ...liveContext, documentId: secondDoc };
	let remoteRefs = new Set<string>();
	let releaseDelayedDelete!: () => void;
	let delayedDeleteStarted!: () => void;
	let deleteStarted = new Promise<void>(resolve => {
		delayedDeleteStarted = resolve;
	});
	let deleteProceed = new Promise<void>(resolve => {
		releaseDelayedDelete = resolve;
	});
	let { ask: askTwo } = routes({
		access: async tok =>
			tok === "tok_doc1"
				? { ok: true, context: liveContext }
				: tok === "tok_doc2"
				? { ok: true, context: doc2Context }
				: { ok: false, refusal: { status: 403, error: "launch-ended", message: "ended" } },
		refs: {
			store: storage.documentRefs,
			lease: () => lease,
			now: async () => now,
			operationKey: OP_KEY,
			sweep: options =>
				sweepStaleStagingRefs(
					{
						refs: storage.documentRefs,
						lease: () => lease,
						now: async () => now,
						deleteRemote: async (staged, claim) => {
							expect(await claim.confirmBeforeDelete()).toBe(true);
							delayedDeleteStarted();
							await deleteProceed;
							remoteRefs.delete(staged.ref);
							return "deleted";
						},
					},
					options,
				),
		},
	});
	let firstHold = await askTwo("/api/internal/git/refs/take", {
		token: "tok_doc1",
		repositoryId,
		ref,
		holder: "reused-holder",
		documentId: channelId,
		operation: "create",
		holdMs: 60_000,
	});
	let firstOp = (firstHold.body as { operationToken: string }).operationToken;
	let firstStage = await askTwo("/api/internal/git/staging/record", {
		token: "tok_doc1",
		operationToken: firstOp,
		repositoryId,
		index: 0,
	});
	let { ref: firstStageRef, stagingToken: firstStageToken } = firstStage.body as {
		ref: string;
		stagingToken: string;
	};
	remoteRefs.add(firstStageRef);
	await askTwo("/api/internal/git/refs/release", {
		operationToken: firstOp,
		repositoryId,
		ref,
		holder: "reused-holder",
	});
	// Start sweeping firstStageRef and pause while its remote DELETE is in flight!
	let sweepInFlight = askTwo("/api/internal/git/staging/sweep", { olderThanMs: 0 });
	await deleteStarted;
	// While sweep owns firstStageRef, ordinary staging/delete does NOT remove the claimed row.
	await askTwo("/api/internal/git/staging/delete", {
		stagingToken: firstStageToken,
		repositoryId,
		ref: firstStageRef,
	});
	expect(
		(await storage.documentRefs.stagedBefore(new Date(now.getTime() + 1), 10)).map(r => r.ref),
	).toContain(firstStageRef);
	// Doc 2 takes a replacement hold with the EXACT same holder string and records index 0 ->
	// gets a DISTINCT non-reusable remote staging ref name!
	let secondHold = await askTwo("/api/internal/git/refs/take", {
		token: "tok_doc2",
		repositoryId,
		ref,
		holder: "reused-holder",
		documentId: secondDoc,
		operation: "create",
		holdMs: 60_000,
	});
	let secondOp = (secondHold.body as { operationToken: string }).operationToken;
	let secondStage = await askTwo("/api/internal/git/staging/record", {
		token: "tok_doc2",
		operationToken: secondOp,
		repositoryId,
		index: 0,
	});
	let { ref: secondStageRef } = secondStage.body as { ref: string; stagingToken: string };
	expect(secondStageRef).not.toBe(firstStageRef);
	remoteRefs.add(secondStageRef);
	// Let the delayed DELETE for hold 1 complete -> erases ONLY firstStageRef; secondStageRef survives
	// both remotely on GitHub and durably in storage!
	releaseDelayedDelete();
	expect(await sweepInFlight).toEqual({
		status: 200,
		body: { swept: 1, skipped: 0, failed: 0 },
	});
	expect(remoteRefs.has(firstStageRef)).toBe(false);
	expect(remoteRefs.has(secondStageRef)).toBe(true);
	expect(
		(await storage.documentRefs.stagedBefore(new Date(now.getTime() + 1), 10)).map(r => r.ref),
	).toEqual([secondStageRef]);

	// Replaying Doc 1's still-unexpired operationToken CANNOT settle Doc 2's replacement hold!
	expect(
		await askTwo("/api/internal/git/refs/created", {
			operationToken: firstOp,
			repositoryId,
			ref,
			holder: "reused-holder",
			sha: sha1,
		}),
	).toEqual({ status: 200, body: { owner: null } });
	expect(await storage.documentRefs.owner({ repositoryId, ref })).toBeUndefined();
	// Doc 2's own operationToken still settles cleanly because Doc 1's replay left it untouched.
	let doc2Created = await askTwo("/api/internal/git/refs/created", {
		operationToken: secondOp,
		repositoryId,
		ref,
		holder: "reused-holder",
		sha: sha2,
	});
	expect(doc2Created.status).toBe(200);
	expect((doc2Created.body as { owner: { documentId: string; sha: string } }).owner).toMatchObject({
		documentId: secondDoc,
		sha: sha2,
	});

	// An expired operationToken is refused on settle and staging cleanup routes.
	let expiringTake = await ask("/api/internal/git/refs/take", {
		token: "chopin_git_live",
		repositoryId,
		ref,
		holder: "push-exp-1",
		documentId: channelId,
		operation: "create",
		holdMs: 1_000,
	});
	let expiringOp = (expiringTake.body as { operationToken: string }).operationToken;
	let expiringStage = await ask("/api/internal/git/staging/record", {
		token: "chopin_git_live",
		operationToken: expiringOp,
		repositoryId,
		index: 0,
	});
	let { ref: expiringStageRef, stagingToken: expiringStageToken } = expiringStage.body as {
		ref: string;
		stagingToken: string;
	};
	now = new Date(now.getTime() + 120_000);
	expect(
		(await ask("/api/internal/git/refs/created", {
			operationToken: expiringOp,
			repositoryId,
			ref,
			holder: "push-exp-1",
			sha: sha1,
		})).status,
	).toBe(403);
	expect(
		(await ask("/api/internal/git/staging/delete", {
			stagingToken: expiringStageToken,
			repositoryId,
			ref: expiringStageRef,
		})).status,
	).toBe(403);
});

test("a refusal to mint, or a malformed ask, answers in words with its status", async () => {
	let { ask } = routes();
	expect(
		await ask("/api/internal/git/installation-token", {
			token: "chopin_git_live",
			repositoryId: "R_kgDOother",
			permissions: "read",
		}),
	).toEqual({
		status: 403,
		body: { error: "repository-forbidden", message: "Another repository." },
	});
	expect(
		(await ask("/api/internal/git/installation-token", {
			token: "chopin_git_live",
			repositoryId: "R_kgDOscore",
			permissions: "admin",
		})).status,
	).toBe(400);
	expect(
		(await ask("/api/internal/git/installation-token", {
			token: "chopin_git_live",
			repositoryId: "../../x",
			permissions: "read",
		})).status,
	).toBe(400);
});
