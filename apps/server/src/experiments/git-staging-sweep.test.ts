import { describe, expect, it } from "bun:test";

import { userAndChannel } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import {
	deleteGitHubStagingRef,
	stagingHolderOf,
	stagingRefName,
	sweepStaleStagingRefs,
} from "./git-staging-sweep";
import type { GitStagingRef } from "../storage/model";

const NOW = new Date("2026-12-07T12:00:00.000Z");

describe("staging ref naming and sweep", () => {
	it("round-trips holder from staging ref name and rejects non-staging refs", () => {
		let ref = stagingRefName("run-B1-0123456789abcdef", 0);
		expect(ref).toBe("refs/chopin/staging/run-B1-0123456789abcdef/0");
		expect(stagingHolderOf(ref)).toBe("run-B1-0123456789abcdef");
		expect(stagingHolderOf("refs/heads/main")).toBeUndefined();
		expect(stagingHolderOf("refs/chopin/staging/../heads/main")).toBeUndefined();
		expect(stagingHolderOf("refs/chopin/staging/only-one")).toBeUndefined();
	});

	it("skips staging refs whose holder has an active hold and deletes crashed/expired ones", async () => {
		let storage = new MemoryStorage();
		try {
			let { channelId, repositoryId, lease } = await userAndChannel(storage);
			let activeHolder = "run-live-11111111";
			let crashedHolder = "run-dead-22222222";
			let orphanHolder = "run-gone-33333333";
			let activeRef = stagingRefName(activeHolder, 0);
			let crashedRef = stagingRefName(crashedHolder, 0);
			let orphanRef = stagingRefName(orphanHolder, 0);

			// Live push holds refs/heads/a with unexpired until.
			await storage.documentRefs.take(lease, {
				repositoryId,
				ref: "refs/heads/a",
				holder: activeHolder,
				documentId: channelId,
				operation: "create",
				now: NOW,
				until: new Date(NOW.getTime() + 60_000),
			});
			// Crashed push's hold has already expired before NOW.
			await storage.documentRefs.take(lease, {
				repositoryId,
				ref: "refs/heads/b",
				holder: crashedHolder,
				documentId: channelId,
				operation: "create",
				now: new Date(NOW.getTime() - 120_000),
				until: new Date(NOW.getTime() - 60_000),
			});
			for (
				let [ref, ageMs] of [
					[activeRef, 15 * 60_000],
					[crashedRef, 15 * 60_000],
					[orphanRef, 5_000],
				] as const
			) {
				await storage.documentRefs.staging(lease, {
					repositoryId,
					owner: "octo-org",
					name: "score",
					ref,
					createdAt: new Date(NOW.getTime() - ageMs),
				});
			}

			let deleted: string[] = [];
			// Periodic 10-minute sweep: skips activeRef (live hold), deletes crashedRef, ignores fresh orphanRef.
			let periodic = await sweepStaleStagingRefs(
				{
					refs: storage.documentRefs,
					lease: () => lease,
					now: async () => NOW,
					deleteRemote: async (staged: GitStagingRef) => {
						deleted.push(staged.ref);
						return "deleted";
					},
				},
				{ olderThanMs: 10 * 60_000, limit: 50 },
			);
			expect(periodic).toEqual({ swept: 1, skipped: 1, failed: 0 });
			expect(deleted).toEqual([crashedRef]);

			// Startup sweep (olderThanMs = 0): STILL skips activeRef (draining proxy!), deletes orphanRef.
			deleted = [];
			let startup = await sweepStaleStagingRefs(
				{
					refs: storage.documentRefs,
					lease: () => lease,
					now: async () => NOW,
					deleteRemote: async (staged: GitStagingRef) => {
						deleted.push(staged.ref);
						return "missing";
					},
				},
				{ olderThanMs: 0, limit: 50 },
			);
			expect(startup).toEqual({ swept: 1, skipped: 1, failed: 0 });
			expect(deleted).toEqual([orphanRef]);

			// Transient GitHub error keeps the staging ref for the next sweep.
			let retryRef = stagingRefName("run-retry-44444444", 0);
			await storage.documentRefs.staging(lease, {
				repositoryId,
				owner: "octo-org",
				name: "score",
				ref: retryRef,
				createdAt: new Date(NOW.getTime() - 20 * 60_000),
			});
			let transient = await sweepStaleStagingRefs(
				{
					refs: storage.documentRefs,
					lease: () => lease,
					now: async () => NOW,
					deleteRemote: async () => "retry",
				},
				{ olderThanMs: 10 * 60_000, limit: 50 },
			);
			expect(transient).toEqual({ swept: 0, skipped: 1, failed: 1 });
			let remaining = await storage.documentRefs.stagedBefore(new Date(NOW.getTime() + 1), 10);
			expect(remaining.map(r => r.ref).sort()).toEqual([activeRef, retryRef].sort());
		} finally {
			await storage.close();
		}
	});

	it("deletes only refs/chopin/staging/* on GitHub by node-ID-resolved name and revokes the token", async () => {
		let seen: { method: string; path: string }[] = [];
		let revoked: string[] = [];
		let fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			let url = new URL(
				typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
			);
			let method = init?.method ?? "GET";
			seen.push({ method, path: url.pathname });
			if (method === "POST" && url.pathname === "/graphql") {
				return Response.json({
					data: { node: { id: "R_1", nameWithOwner: "octo-org/renamed" } },
				});
			}
			if (
				method === "DELETE"
				&& url.pathname === "/repos/octo-org/renamed/git/refs/chopin/staging/h1/0"
			) {
				return new Response(null, { status: 204 });
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		let result = await deleteGitHubStagingRef(
			{
				signer: {
					async mint() {
						return {
							token: "ghs_sweep",
							expiresAt: NOW.getTime() + 3_600_000,
							permissions: { contents: "write", metadata: "read" },
						};
					},
				},
				revoke: async token => {
					revoked.push(token);
				},
				fetch: fakeFetch,
				apiBase: "https://api.github.test",
			},
			{
				repositoryId: "R_1",
				owner: "octo-org",
				name: "score",
				ref: "refs/chopin/staging/h1/0",
				createdAt: NOW,
			},
		);
		expect(result).toBe("deleted");
		expect(seen).toEqual([
			{ method: "POST", path: "/graphql" },
			{ method: "DELETE", path: "/repos/octo-org/renamed/git/refs/chopin/staging/h1/0" },
		]);
		expect(revoked).toEqual(["ghs_sweep"]);

		// Refusing anything outside refs/chopin/staging/* before minting anything.
		let bad = await deleteGitHubStagingRef(
			{
				signer: {
					async mint() {
						throw new Error("should not mint");
					},
				},
				revoke: async () => {},
				fetch: fakeFetch,
				apiBase: "https://api.github.test",
			},
			{
				repositoryId: "R_1",
				owner: "octo-org",
				name: "score",
				ref: "refs/heads/main",
				createdAt: NOW,
			},
		);
		expect(bad).toBe("missing");
	});
});
