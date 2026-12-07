import { describe, expect, it } from "bun:test";

import { SignerRefusal } from "../github/app-signer";
import { userAndChannel } from "../storage/contract-support";
import { StorageError } from "../storage/errors";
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
		let genRef = stagingRefName("run-B1-0123456789abcdef", 0, 42);
		expect(genRef).toBe("refs/chopin/staging/run-B1-0123456789abcdef/42-0");
		expect(stagingHolderOf(genRef)).toBe("run-B1-0123456789abcdef");
		expect(stagingHolderOf("refs/heads/main")).toBeUndefined();
		expect(stagingHolderOf("refs/chopin/staging/../heads/main")).toBeUndefined();
		expect(stagingHolderOf("refs/chopin/staging/only-one")).toBeUndefined();
		expect(() => stagingRefName("..", 0)).toThrow();
		expect(() => stagingRefName("a..b", 0)).toThrow();
		expect(() => stagingRefName(".", 0)).toThrow();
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

	it("fences sweep ownership under the writer lease before lookup and rechecks the same claim right before DELETE", async () => {
		let storage = new MemoryStorage();
		try {
			let { repositoryId, lease: oldLease } = await userAndChannel(storage);
			let staleRef = stagingRefName("run-fenced-55555555", 0);
			await storage.documentRefs.staging(oldLease, {
				repositoryId,
				owner: "octo-org",
				name: "score",
				ref: staleRef,
				createdAt: new Date(NOW.getTime() - 20 * 60_000),
			});
			// Case 1: Old writer already lost its lease before sweep starts -> 0 remote calls.
			await storage.leases.release(oldLease);
			let replacement = (await storage.leases.acquire(oldLease.name, "new-writer", 60_000))!;
			expect(replacement).toBeDefined();

			let remoteCalls = 0;
			await expect(
				sweepStaleStagingRefs(
					{
						refs: storage.documentRefs,
						lease: () => oldLease,
						now: async () => NOW,
						deleteRemote: async () => {
							remoteCalls++;
							return "deleted";
						},
					},
					{ olderThanMs: 10 * 60_000, limit: 50 },
				),
			).rejects.toBeInstanceOf(StorageError);
			expect(remoteCalls).toBe(0);

			// Case 2: Replacement writer starts sweep, claims row, then loses its lease DURING the
			// GraphQL repository lookup -> must NOT send GitHub DELETE, must revoke its token, and
			// must leave the row intact.
			let deleteCalls = 0;
			let revoked: string[] = [];
			await expect(
				sweepStaleStagingRefs(
					{
						refs: storage.documentRefs,
						lease: () => replacement,
						now: async () => NOW,
						deleteRemote: (staged, claim) =>
							deleteGitHubStagingRef(
								{
									signer: {
										async mint() {
											return {
												token: "ghs_takeover",
												expiresAt: NOW.getTime() + 3_600_000,
												permissions: { contents: "write", metadata: "read" },
											};
										},
									},
									revoke: async token => {
										revoked.push(token);
									},
									fetch: (async (input: string | URL | Request, init?: RequestInit) => {
										let url = new URL(
											typeof input === "string"
												? input
												: input instanceof URL
												? input.href
												: input.url,
										);
										let method = init?.method ?? "GET";
										if (method === "POST" && url.pathname === "/graphql") {
											// Lease takeover happens right here during canonical lookup!
											await storage.leases.release(replacement);
											await storage.leases.acquire(replacement.name, "third-writer", 60_000);
											return Response.json({
												data: { node: { id: repositoryId, nameWithOwner: "octo-org/score" } },
											});
										}
										if (method === "DELETE") deleteCalls++;
										return new Response(null, { status: 204 });
									}) as unknown as typeof fetch,
									apiBase: "https://api.github.test",
								},
								staged,
								claim.confirmBeforeDelete,
							),
					},
					{ olderThanMs: 10 * 60_000, limit: 50 },
				),
			).rejects.toBeInstanceOf(StorageError);
			expect(deleteCalls).toBe(0);
			expect(revoked).toEqual(["ghs_takeover"]);

			let remaining = await storage.documentRefs.stagedBefore(new Date(NOW.getTime() + 1), 10);
			expect(remaining.map(r => r.ref)).toEqual([staleRef]);
		} finally {
			await storage.close();
		}
	});

	it("advances past unconfirmed oldest rows via retry backoff without dropping them", async () => {
		let storage = new MemoryStorage();
		try {
			let { repositoryId, lease } = await userAndChannel(storage);
			let fail0 = stagingRefName("run-unconfirmed-0", 0, 1);
			let fail1 = stagingRefName("run-unconfirmed-1", 0, 2);
			let ok0 = stagingRefName("run-healthy-0", 0, 3);
			let ok1 = stagingRefName("run-healthy-1", 0, 4);
			for (
				let [ref, minutesAgo] of [
					[fail0, 30],
					[fail1, 29],
					[ok0, 28],
					[ok1, 27],
				] as const
			) {
				await storage.documentRefs.staging(lease, {
					repositoryId,
					owner: "octo-org",
					name: "score",
					ref,
					createdAt: new Date(NOW.getTime() - minutesAgo * 60_000),
				});
			}

			let clock = NOW;
			let deleted: string[] = [];
			let sweep = (limit: number) =>
				sweepStaleStagingRefs(
					{
						refs: storage.documentRefs,
						lease: () => lease,
						now: async () => clock,
						deleteRemote: async staged => {
							if (staged.ref.includes("unconfirmed")) return "retry";
							deleted.push(staged.ref);
							return "deleted";
						},
					},
					{ olderThanMs: 10 * 60_000, limit },
				);

			// Sweep 1 (limit 2) hits the two oldest failing rows and backs them off without dropping them.
			expect(await sweep(2)).toEqual({ swept: 0, skipped: 0, failed: 2 });
			// Sweep 2 (limit 2) 5 seconds later advances past the backed-off rows and sweeps both healthy rows!
			clock = new Date(NOW.getTime() + 5_000);
			expect(await sweep(2)).toEqual({ swept: 2, skipped: 0, failed: 0 });
			expect(deleted).toEqual([ok0, ok1]);

			// Even after the retry window elapses, a newer unattempted stale row still runs ahead of backed-off rows.
			let ok2 = stagingRefName("run-healthy-2", 0, 5);
			await storage.documentRefs.staging(lease, {
				repositoryId,
				owner: "octo-org",
				name: "score",
				ref: ok2,
				createdAt: new Date(NOW.getTime() - 20 * 60_000),
			});
			clock = new Date(NOW.getTime() + 5 * 60_000);
			expect(await sweep(1)).toEqual({ swept: 1, skipped: 0, failed: 0 });
			expect(deleted).toEqual([ok0, ok1, ok2]);

			// Both failing rows remain preserved and are retried once due.
			expect(await sweep(2)).toEqual({ swept: 0, skipped: 0, failed: 2 });
			let remaining = await storage.documentRefs.stagedBefore(new Date(clock.getTime() + 1), 10);
			expect(remaining.map(r => r.ref).sort()).toEqual([fail0, fail1].sort());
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
		expect(bad).toBe("retry");
	});

	it("keeps staging rows on missing installation, GraphQL errors, null/mismatched nodes, and 404s, retiring only on confirmed 204 or 422 missing ref", async () => {
		let staged: GitStagingRef = {
			repositoryId: "R_1",
			owner: "octo-org",
			name: "score",
			ref: "refs/chopin/staging/h1/0",
			createdAt: NOW,
		};
		let validSigner = {
			async mint() {
				return {
					token: "ghs_sweep",
					expiresAt: NOW.getTime() + 3_600_000,
					permissions: { contents: "write", metadata: "read" },
				};
			},
		};

		// Missing installation or repository-not-found from signer must retry, not treat as absent.
		for (let reason of ["app-not-installed", "repository-not-found"] as const) {
			let res = await deleteGitHubStagingRef(
				{
					signer: {
						async mint() {
							throw new SignerRefusal(reason, "unavailable");
						},
					},
					revoke: async () => {},
					fetch: (async () => {
						throw new Error("should not fetch");
					}) as unknown as typeof fetch,
				},
				staged,
			);
			expect(res, reason).toBe("retry");
		}

		// GraphQL 200 with errors and node: null, node: null alone, wrong ID, 404 GraphQL, or 404 DELETE all retry.
		let ambiguousCases: Array<[string, (method: string, path: string) => Response]> = [
			[
				"GraphQL 200 error + node: null",
				() =>
					Response.json({
						data: { node: null },
						errors: [{ message: "Internal error", type: "INTERNAL" }],
					}),
			],
			[
				"GraphQL 200 node: null without errors",
				() => Response.json({ data: { node: null } }),
			],
			[
				"GraphQL 200 mismatched node id",
				() => Response.json({ data: { node: { id: "R_other", nameWithOwner: "octo-org/score" } } }),
			],
			[
				"GraphQL 200 invalid JSON",
				() => new Response("not-json", { status: 200 }),
			],
			[
				"GraphQL HTTP 404",
				() => new Response("not found", { status: 404 }),
			],
			[
				"DELETE HTTP 404",
				(method, path) =>
					method === "POST" && path === "/graphql"
						? Response.json({ data: { node: { id: "R_1", nameWithOwner: "octo-org/score" } } })
						: new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }),
			],
			[
				"DELETE HTTP 422 other error",
				(method, path) =>
					method === "POST" && path === "/graphql"
						? Response.json({ data: { node: { id: "R_1", nameWithOwner: "octo-org/score" } } })
						: Response.json({ message: "Validation Failed" }, { status: 422 }),
			],
		];
		for (let [label, responder] of ambiguousCases) {
			let deleteCalls = 0;
			let revoked = 0;
			let res = await deleteGitHubStagingRef(
				{
					signer: validSigner,
					revoke: async () => {
						revoked++;
					},
					fetch: (async (input: string | URL | Request, init?: RequestInit) => {
						let url = new URL(
							typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
						);
						let method = init?.method ?? "GET";
						if (method === "DELETE") deleteCalls++;
						return responder(method, url.pathname);
					}) as unknown as typeof fetch,
					apiBase: "https://api.github.test",
				},
				staged,
			);
			expect(res, label).toBe("retry");
			expect(revoked, label).toBe(1);
			if (!label.startsWith("DELETE")) expect(deleteCalls, label).toBe(0);
		}

		// Confirmed absence: DELETE 422 "Reference does not exist" -> missing (retires row).
		let confirmedMissing = await deleteGitHubStagingRef(
			{
				signer: validSigner,
				revoke: async () => {},
				fetch: (async (input: string | URL | Request, init?: RequestInit) => {
					let url = new URL(
						typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
					);
					if ((init?.method ?? "GET") === "POST" && url.pathname === "/graphql") {
						return Response.json({
							data: { node: { id: "R_1", nameWithOwner: "octo-org/score" } },
						});
					}
					return Response.json({ message: "Reference does not exist" }, { status: 422 });
				}) as unknown as typeof fetch,
				apiBase: "https://api.github.test",
			},
			staged,
		);
		expect(confirmedMissing).toBe("missing");
	});
});
