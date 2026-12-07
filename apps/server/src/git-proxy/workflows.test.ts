import { describe, expect, it } from "bun:test";

import { BranchRulesUnavailableError, isBranchProtected, RestGitHubPushApi } from "./workflows";

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const ROOT_TREE = "3".repeat(40);
const GH_TREE = "4".repeat(40);
const WF_TREE = "5".repeat(40);

function apiWith(routes: Record<string, () => Response | Promise<Response>>) {
	let calls: Array<{ method: string; path: string; body?: unknown }> = [];
	let api = new RestGitHubPushApi({
		apiBase: "https://api.github.test",
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			let url = new URL(
				typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
			);
			let method = init?.method ?? "GET";
			let key = `${method} ${url.pathname}${url.search}`;
			let fallbackKey = `${method} ${url.pathname}`;
			calls.push({
				method,
				path: url.pathname + url.search,
				...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
			});
			let handler = routes[key] ?? routes[fallbackKey];
			return handler ? await handler() : new Response("not found", { status: 404 });
		}) as unknown as typeof fetch,
	});
	return { api, calls };
}

describe("branch protection and GitHub push API helpers", () => {
	it("treats default branch, classic branch protection, and review/check rulesets as protected while leaving update-only bypass rulesets alone", async () => {
		// Ruleset-only branch with `update` alone (Chopin App on bypass list): NOT protected by proxy.
		let { api: bypassOnly } = apiWith({
			"GET /repos/octo-org/score/branches/feat": () =>
				Response.json({
					protected: true,
					protection: { enabled: false },
					commit: { sha: SHA1 },
				}),
			"GET /repos/octo-org/score/rules/branches/feat": () =>
				Response.json([{ type: "update" }, { type: "deletion" }, { type: "non_fast_forward" }]),
		});
		expect(await isBranchProtected(bypassOnly, "octo-org/score", "feat", "main", "t")).toEqual({
			protected: false,
			branch: { exists: true, sha: SHA1, protected: true, classicProtection: false },
		});

		// Classic branch protection enabled -> protected even with empty rulesets.
		let { api: classic } = apiWith({
			"GET /repos/octo-org/score/branches/release": () =>
				Response.json({
					protected: true,
					protection: { enabled: true },
					commit: { sha: SHA1 },
				}),
			"GET /repos/octo-org/score/rules/branches/release": () => Response.json([]),
		});
		expect((await isBranchProtected(classic, "octo-org/score", "release", "main", "t")).protected)
			.toBe(true);

		// Edge case 1: new branch (branches/{b} -> 404) decides from rules/branches/{b} alone.
		let { api: newProtected } = apiWith({
			"GET /repos/octo-org/score/branches/release-2": () =>
				new Response("Not Found", { status: 404 }),
			"GET /repos/octo-org/score/rules/branches/release-2": () =>
				Response.json([{ type: "pull_request" }]),
		});
		expect(
			await isBranchProtected(newProtected, "octo-org/score", "release-2", "main", "t"),
		).toEqual({
			protected: true,
			branch: { exists: false, protected: false, classicProtection: false },
		});

		let { api: newUnprotected } = apiWith({
			"GET /repos/octo-org/score/branches/chopin-feat": () =>
				new Response("Not Found", { status: 404 }),
			"GET /repos/octo-org/score/rules/branches/chopin-feat": () =>
				Response.json([{ type: "update" }]),
		});
		expect(
			(await isBranchProtected(newUnprotected, "octo-org/score", "chopin-feat", "main", "t"))
				.protected,
		).toBe(false);
	});

	it("fails closed with BranchRulesUnavailableError when protection is missing/malformed or rules read fails", async () => {
		// Edge case 2: missing or non-boolean protection.enabled fails closed!
		for (
			let badBody of [
				{ protected: false, commit: { sha: SHA1 } },
				{ protected: false, protection: {}, commit: { sha: SHA1 } },
				{ protected: false, protection: { enabled: "false" }, commit: { sha: SHA1 } },
				{ protection: { enabled: false }, commit: { sha: SHA1 } },
			]
		) {
			let { api } = apiWith({
				"GET /repos/octo-org/score/branches/feat": () => Response.json(badBody),
				"GET /repos/octo-org/score/rules/branches/feat": () => Response.json([]),
			});
			await expect(
				isBranchProtected(api, "octo-org/score", "feat", "main", "t"),
			).rejects.toBeInstanceOf(BranchRulesUnavailableError);
		}

		// Edge case 3: rules read failing with 403 or 500 fails closed (never falls back to unprotected).
		for (let status of [403, 500, 503]) {
			let { api } = apiWith({
				"GET /repos/octo-org/score/branches/feat": () =>
					Response.json({
						protected: false,
						protection: { enabled: false },
						commit: { sha: SHA1 },
					}),
				"GET /repos/octo-org/score/rules/branches/feat": () => new Response("nope", { status }),
			});
			await expect(
				isBranchProtected(api, "octo-org/score", "feat", "main", "t"),
			).rejects.toBeInstanceOf(BranchRulesUnavailableError);
		}
		// Edge case 4: existing branch (200) missing or malformed commit.sha fails closed.
		for (
			let badShaBody of [
				{ protected: false, protection: { enabled: false } },
				{ protected: false, protection: { enabled: false }, commit: {} },
				{ protected: false, protection: { enabled: false }, commit: { sha: "not-a-sha" } },
			]
		) {
			let { api } = apiWith({
				"GET /repos/octo-org/score/branches/feat": () => Response.json(badShaBody),
				"GET /repos/octo-org/score/rules/branches/feat": () => Response.json([]),
			});
			await expect(
				isBranchProtected(api, "octo-org/score", "feat", "main", "t"),
			).rejects.toBeInstanceOf(BranchRulesUnavailableError);
		}

		// Edge case 5: malformed ruleset entries fail closed instead of being silently dropped.
		for (
			let badRules of [
				[null],
				[{}],
				[{ type: "" }],
				[{ type: 42 }],
				[{ type: "update" }, { broken: true }],
			]
		) {
			let { api } = apiWith({
				"GET /repos/octo-org/score/branches/feat": () =>
					Response.json({
						protected: false,
						protection: { enabled: false },
						commit: { sha: SHA1 },
					}),
				"GET /repos/octo-org/score/rules/branches/feat": () => Response.json(badRules),
			});
			await expect(
				isBranchProtected(api, "octo-org/score", "feat", "main", "t"),
			).rejects.toBeInstanceOf(BranchRulesUnavailableError);
		}

		// Edge case 6: truncated ruleset pagination (10 full pages or Link rel="next" past page cap)
		// fails closed instead of treating unseen pages as permissive.
		{
			let fullPage = Array.from({ length: 100 }, () => ({ type: "update" }));
			let { api } = apiWith({
				"GET /repos/octo-org/score/branches/feat": () =>
					Response.json({
						protected: false,
						protection: { enabled: false },
						commit: { sha: SHA1 },
					}),
				"GET /repos/octo-org/score/rules/branches/feat": () => Response.json(fullPage),
			});
			await expect(
				isBranchProtected(api, "octo-org/score", "feat", "main", "t"),
			).rejects.toBeInstanceOf(BranchRulesUnavailableError);
		}
		{
			let { api } = apiWith({
				"GET /repos/octo-org/score/branches/feat": () =>
					Response.json({
						protected: false,
						protection: { enabled: false },
						commit: { sha: SHA1 },
					}),
				"GET /repos/octo-org/score/rules/branches/feat?per_page=100&page=1": () =>
					new Response(JSON.stringify([{ type: "update" }]), {
						status: 200,
						headers: {
							"content-type": "application/json",
							link:
								'<https://api.github.test/repos/octo-org/score/rules/branches/feat?per_page=100&page=2>; rel="next"',
						},
					}),
				"GET /repos/octo-org/score/rules/branches/feat?per_page=100&page=2": () =>
					Response.json([{ type: "pull_request" }]),
			});
			expect((await isBranchProtected(api, "octo-org/score", "feat", "main", "t")).protected).toBe(
				true,
			);
		}
	});

	it("reads exact .github/workflows tree identity non-recursively and fails closed on truncated or malformed trees", async () => {
		let { api } = apiWith({
			[`GET /repos/octo-org/score/git/commits/${SHA1}`]: () =>
				Response.json({ tree: { sha: ROOT_TREE } }),
			[`GET /repos/octo-org/score/git/trees/${ROOT_TREE}`]: () =>
				Response.json({
					truncated: false,
					tree: [{ path: ".github", mode: "040000", type: "tree", sha: GH_TREE }],
				}),
			[`GET /repos/octo-org/score/git/trees/${GH_TREE}`]: () =>
				Response.json({
					truncated: false,
					tree: [{ path: "workflows", mode: "040000", type: "tree", sha: WF_TREE }],
				}),
		});
		expect(await api.workflowsTreeId("octo-org/score", SHA1, "t")).toBe(
			`040000:tree:${WF_TREE}`,
		);

		let { api: truncated } = apiWith({
			[`GET /repos/octo-org/score/git/commits/${SHA1}`]: () =>
				Response.json({ tree: { sha: ROOT_TREE } }),
			[`GET /repos/octo-org/score/git/trees/${ROOT_TREE}`]: () =>
				Response.json({ truncated: true, tree: [] }),
		});
		await expect(truncated.workflowsTreeId("octo-org/score", SHA1, "t")).rejects.toThrow(
			"truncated",
		);

		// Malformed tree entries fail closed instead of being silently skipped.
		for (
			let badTree of [
				{ truncated: "false", tree: [] },
				{ truncated: false, tree: [null] },
				{ truncated: false, tree: [{ path: ".github", mode: "040000", type: "tree", sha: "bad" }] },
				{ truncated: false, tree: [{ path: "", mode: "040000", type: "tree", sha: GH_TREE }] },
			]
		) {
			let { api: malformed } = apiWith({
				[`GET /repos/octo-org/score/git/commits/${SHA1}`]: () =>
					Response.json({ tree: { sha: ROOT_TREE } }),
				[`GET /repos/octo-org/score/git/trees/${ROOT_TREE}`]: () => Response.json(badTree),
			});
			await expect(malformed.workflowsTreeId("octo-org/score", SHA1, "t")).rejects.toThrow();
		}
	});

	it("sends PATCH with force:false and only resolves deleteStagingRef on confirmed 204 or 422 missing ref", async () => {
		let { api, calls } = apiWith({
			"PATCH /repos/octo-org/score/git/refs/heads/chopin/feat": () =>
				Response.json({ ref: "refs/heads/chopin/feat" }),
			"DELETE /repos/octo-org/score/git/refs/chopin/staging/h1/1-0": () =>
				new Response(null, { status: 204 }),
			"DELETE /repos/octo-org/score/git/refs/chopin/staging/h1/1-1": () =>
				Response.json({ message: "Reference does not exist" }, { status: 422 }),
			"DELETE /repos/octo-org/score/git/refs/chopin/staging/h1/1-2": () =>
				new Response("Not Found", { status: 404 }),
		});
		expect(await api.patchRefForceFalse("octo-org/score", "chopin/feat", SHA2, "t")).toEqual({
			ok: true,
		});
		expect(calls[0]!.body).toEqual({ sha: SHA2, force: false });
		await api.deleteStagingRef("octo-org/score", "refs/chopin/staging/h1/1-0", "t");
		await api.deleteStagingRef("octo-org/score", "refs/chopin/staging/h1/1-1", "t");
		await expect(
			api.deleteStagingRef("octo-org/score", "refs/chopin/staging/h1/1-2", "t"),
		).rejects.toThrow();
		await expect(
			api.deleteStagingRef("octo-org/score", "refs/heads/main", "t"),
		).rejects.toThrow("non-staging");
	});
});
