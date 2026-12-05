import { expect, test } from "bun:test";

import { Router } from "../http/router";
import { type GitProxyRoutes, registerGitProxyRoutes } from "./git-routes";
import { MintRefusal } from "./git-access";
import type { AccessContext } from "../git-proxy/access";
import type { InstallationTokenRequest } from "../github/installation-tokens";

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
		workflowEdits: repository => repository === "octo-org/score",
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

test("an installation token is read-only or the push set, with workflows only where allowed", async () => {
	let { ask, minted } = routes();
	expect(
		await ask("/api/internal/git/installation-token", {
			token: "chopin_git_live",
			repositoryId: "R_kgDOscore",
			permissions: "read",
		}),
	).toEqual({ status: 200, body: { token: "ghs_minted", expiresAt: 1_800_000_000_000 } });
	await ask("/api/internal/git/installation-token", {
		token: "chopin_git_live",
		repositoryId: "R_kgDOscore",
		permissions: "write",
	});
	let notAllowed = routes({ workflowEdits: () => false });
	await notAllowed.ask("/api/internal/git/installation-token", {
		token: "chopin_git_live",
		repositoryId: "R_kgDOscore",
		permissions: "write",
	});
	expect(minted.map(request => request.permissions)).toEqual([
		{ contents: "read", metadata: "read" },
		{ contents: "write", metadata: "read", workflows: "write" },
	]);
	expect(notAllowed.minted.map(request => request.permissions)).toEqual([
		{ contents: "write", metadata: "read" },
	]);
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
