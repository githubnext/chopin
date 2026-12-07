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

test("installation tokens serve read and write, gating workflows on repository allow-list and renames", async () => {
	let { ask, minted } = routes({
		workflowEdits: repo => repo === "octo-org/score",
		installations: {
			async mint(request) {
				minted.push(request);
				return {
					token: "ghs_minted",
					expiresAt: 1_800_000_000_000,
					...(request.allowWorkflows ? { workflowEdits: true } : {}),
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
			repositoryFullName: "Octo-Org/Score",
		}),
	).toEqual({
		status: 200,
		body: { token: "ghs_minted", expiresAt: 1_800_000_000_000, workflowEdits: true },
	});
	// A listed repository that has been renamed on GitHub loses workflow edits.
	expect(
		await ask("/api/internal/git/installation-token", {
			token: "chopin_git_live",
			repositoryId: "R_kgDOscore",
			permissions: "write",
			repositoryFullName: "Octo-Org/Renamed",
		}),
	).toEqual({
		status: 200,
		body: { token: "ghs_minted", expiresAt: 1_800_000_000_000 },
	});
	expect(minted.map(request => [request.permissions, request.allowWorkflows ?? false])).toEqual([
		[{ contents: "read", metadata: "read" }, false],
		[{ contents: "write", metadata: "read" }, true],
		[{ contents: "write", metadata: "read" }, false],
	]);
});

test("internal ref and staging routes enforce the shared secret, validate shapes, and round-trip DocumentRefStore", async () => {
	let storage = new MemoryStorage();
	let { channelId, repositoryId, lease } = await userAndChannel(storage);
	let now = new Date();
	let deletedRemote: string[] = [];
	let { ask } = routes({
		refs: {
			store: storage.documentRefs,
			lease: () => lease,
			now: async () => now,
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
	expect((await ask("/api/internal/git/refs/owner", { repositoryId, ref }, "wrong")).status).toBe(
		403,
	);
	// Non-branch ref is refused with 400.
	expect((await ask("/api/internal/git/refs/owner", { repositoryId, ref: "refs/tags/v1" })).status)
		.toBe(400);
	expect(
		(await ask("/api/internal/git/staging/record", {
			repositoryId,
			owner: "octo-org",
			name: "score",
			ref: "refs/heads/main",
		})).status,
	).toBe(400);

	// Full create -> update -> delete lifecycle via internal routes.
	expect(await ask("/api/internal/git/refs/owner", { repositoryId, ref })).toEqual({
		status: 200,
		body: { owner: null },
	});
	expect(
		await ask("/api/internal/git/refs/take", {
			repositoryId,
			ref,
			holder: "h1",
			documentId: channelId,
			operation: "create",
			holdMs: 60_000,
		}),
	).toEqual({ status: 200, body: { taken: true } });
	let created = await ask("/api/internal/git/refs/created", {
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
			repositoryId,
			ref,
			documentId: channelId,
		}),
	).toEqual({ status: 200, body: { inPullRequestBranches: true } });

	expect(
		await ask("/api/internal/git/refs/take", {
			repositoryId,
			ref,
			holder: "h2",
			documentId: channelId,
			operation: "update",
			epoch,
			holdMs: 60_000,
		}),
	).toEqual({ status: 200, body: { taken: true } });
	expect(
		await ask("/api/internal/git/refs/renew", {
			repositoryId,
			ref,
			holder: "h2",
			documentId: channelId,
			operation: "update",
			epoch,
			holdMs: 60_000,
		}),
	).toEqual({ status: 200, body: { renewed: true } });
	expect(
		await ask("/api/internal/git/refs/updated", {
			repositoryId,
			ref,
			holder: "h2",
			old: sha1,
			sha: sha2,
		}),
	).toEqual({ status: 200, body: { updated: true } });

	// Staging record + sweep respects active hold, then deletes once released.
	expect(
		await ask("/api/internal/git/refs/take", {
			repositoryId,
			ref,
			holder: "push-live-1",
			documentId: channelId,
			operation: "delete",
			epoch,
			holdMs: 60_000,
		}),
	).toEqual({ status: 200, body: { taken: true } });
	expect(
		await ask("/api/internal/git/staging/record", {
			repositoryId,
			owner: "octo-org",
			name: "score",
			ref: "refs/chopin/staging/push-live-1/0",
		}),
	).toEqual({ status: 200, body: { ok: true } });
	expect(await ask("/api/internal/git/staging/sweep", { olderThanMs: 0 })).toEqual({
		status: 200,
		body: { swept: 0, skipped: 1, failed: 0 },
	});
	expect(
		await ask("/api/internal/git/refs/deleted", {
			repositoryId,
			ref,
			holder: "push-live-1",
			old: sha2,
		}),
	).toEqual({ status: 200, body: { ok: true } });
	expect(await ask("/api/internal/git/staging/sweep", { olderThanMs: 0 })).toEqual({
		status: 200,
		body: { swept: 1, skipped: 0, failed: 0 },
	});
	expect(deletedRemote).toEqual(["refs/chopin/staging/push-live-1/0"]);
	expect(await ask("/api/internal/git/refs/owner", { repositoryId, ref })).toEqual({
		status: 200,
		body: { owner: null },
	});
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
