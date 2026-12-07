import { afterEach, expect, test } from "bun:test";

import { RemoteGitAccess } from "./access";
import { ProxyInstallationTokens, RENEW_BEFORE_MS, SignerRefusal } from "./installation-tokens";
import { InternalClient } from "./internal";
import { RemoteDocumentRefs } from "./refs-client";

const SECRET = "x".repeat(32);
let servers: ReturnType<typeof Bun.serve>[] = [];

afterEach(() => {
	for (let server of servers.splice(0)) void server.stop(true);
});

/** A stand-in for Chopin's server's internal routes, answering what `answer` says. */
function main(
	answer: (path: string, body: unknown, request: Request) => Response | Promise<Response>,
) {
	let seen: { path: string; body: unknown; authorization: string | null }[] = [];
	let server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			let path = new URL(request.url).pathname;
			let body = request.method === "POST" ? await request.json() : undefined;
			seen.push({ path, body, authorization: request.headers.get("authorization") });
			return answer(path, body, request);
		},
	});
	servers.push(server);
	return {
		client: new InternalClient({ base: `http://127.0.0.1:${server.port}`, secret: SECRET }),
		seen,
	};
}

const CONTEXT = {
	launch: { kind: "planner", credential: "digest" },
	machineId: "M_1",
	userId: "U_1",
	documentId: "D_1",
	repository: { id: "R_kgDOscore", owner: "octo-org", name: "score" },
};

test("the access check asks with the shared secret and reads the context or the refusal", async () => {
	let { client, seen } = main((_path, body) =>
		(body as { token: string }).token === "live"
			? Response.json(CONTEXT)
			: Response.json({ error: "launch-ended", message: "It ended." }, { status: 403 })
	);
	let access = new RemoteGitAccess(client);
	expect(await access.check("live")).toEqual({ ok: true, context: CONTEXT as never });
	expect(await access.check("dead")).toEqual({
		ok: false,
		refusal: { status: 403, error: "launch-ended", message: "It ended." },
	});
	expect(seen.map(asked => [asked.path, asked.authorization])).toEqual([
		["/api/internal/git/access", `Bearer ${SECRET}`],
		["/api/internal/git/access", `Bearer ${SECRET}`],
	]);
});

test("an access answer that isn't a context or a known refusal is an error, never an admission", async () => {
	for (
		let [status, body] of [
			[200, { ...CONTEXT, repository: { id: "", owner: "o", name: "n" } }],
			[200, { ...CONTEXT, launch: { kind: "admin" } }],
			[200, {}],
			[401, { error: "something-else" }],
			[302, {}],
			[500, {}],
		] as const
	) {
		let { client } = main(() => Response.json(body, { status }));
		await expect(new RemoteGitAccess(client).check("t")).rejects.toThrow();
	}
});

test("an internal answer larger than it may be is refused, and no redirect is followed", async () => {
	let { client } = main(() => new Response("x".repeat(70 * 1024)));
	await expect(client.get("/api/internal/git/keys")).rejects.toThrow("longer than");
	let redirected = main(() =>
		new Response(null, { status: 307, headers: { location: "http://attacker.example/" } })
	);
	expect((await redirected.client.get("/api/internal/git/keys")).status).toBe(307);
});

test("an installation token is kept per person, repository and set, until 5 minutes before it expires", async () => {
	let now = 1_000_000;
	let minted = 0;
	let { client, seen } = main(() => {
		minted++;
		return Response.json({ token: `ghs_${minted}`, expiresAt: now + 60 * 60_000 });
	});
	let tokens = new ProxyInstallationTokens(client, () => now);
	let ask = (userId: string, permissions: "read" | "write" = "read", repositoryId = "R_1") =>
		tokens.get({ gitToken: "g", repositoryId, userId, permissions });
	let [a, b] = await Promise.all([ask("U_1"), ask("U_1")]);
	expect(a.token).toBe("ghs_1");
	expect(b.token).toBe("ghs_1");
	expect((await ask("U_2")).token).toBe("ghs_2");
	expect((await ask("U_1", "write")).token).toBe("ghs_3");
	expect((await ask("U_1", "read", "R_2")).token).toBe("ghs_4");
	now += 60 * 60_000 - RENEW_BEFORE_MS - 1;
	expect((await ask("U_1")).token).toBe("ghs_1");
	now += 2;
	expect((await ask("U_1")).token).toBe("ghs_5");
	tokens.forget("R_1");
	expect((await ask("U_1")).token).toBe("ghs_6");
	expect(seen[0]!.body).toEqual({ token: "g", repositoryId: "R_1", permissions: "read" });
});

test("a signer's refusal reaches the client in its words, and isn't kept", async () => {
	let refuse = true;
	let { client } = main(() =>
		refuse
			? Response.json({ error: "starter-cannot-push", message: "mona can't push." }, {
				status: 403,
			})
			: Response.json({ token: "ghs_ok", expiresAt: Date.now() + 3_600_000 })
	);
	let tokens = new ProxyInstallationTokens(client);
	let ask = () =>
		tokens.get({ gitToken: "g", repositoryId: "R_1", userId: "U_1", permissions: "read" });
	let error = await ask().catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(SignerRefusal);
	expect((error as SignerRefusal).message).toBe("mona can't push.");
	refuse = false;
	expect((await ask()).token).toBe("ghs_ok");
});

test("access parses readOnly, baseBranch and workflowEdits and rejects malformed branch names", async () => {
	let { client } = main((_path, body) => {
		let tok = (body as { token: string }).token;
		if (tok === "good") {
			return Response.json({
				...CONTEXT,
				readOnly: true,
				baseBranch: "release/1.2",
				workflowEdits: true,
			});
		}
		return Response.json({ ...CONTEXT, baseBranch: "refs/heads/main" });
	});
	let access = new RemoteGitAccess(client);
	expect(await access.check("good")).toEqual({
		ok: true,
		context: {
			...CONTEXT,
			readOnly: true,
			baseBranch: "release/1.2",
			workflowEdits: true,
		} as never,
	});
	await expect(access.check("bad")).rejects.toThrow();
});

test("write installation tokens separate cache entries by workflowEdits and repositoryFullName without sending repositoryFullName on the wire", async () => {
	let now = 1_000_000;
	let count = 0;
	let { client, seen } = main((_path, body) => {
		count++;
		let wire = body as { permissions: string };
		return Response.json({
			token: `ghs_${count}`,
			expiresAt: now + 60 * 60_000,
			...(wire.permissions === "write" && count === 2 ? { workflowEdits: true } : {}),
		});
	});
	let tokens = new ProxyInstallationTokens(client, () => now);
	let a = await tokens.get({
		gitToken: "g",
		repositoryId: "R_1",
		userId: "U_1",
		permissions: "write",
		workflowEdits: false,
		repositoryFullName: "octo-org/score",
	});
	let b = await tokens.get({
		gitToken: "g",
		repositoryId: "R_1",
		userId: "U_1",
		permissions: "write",
		workflowEdits: true,
		repositoryFullName: "octo-org/listed",
	});
	expect(a).toEqual({ token: "ghs_1", expiresAt: now + 60 * 60_000 });
	expect(b).toEqual({ token: "ghs_2", expiresAt: now + 60 * 60_000, workflowEdits: true });
	expect(seen[1]!.body).toEqual({
		token: "g",
		repositoryId: "R_1",
		permissions: "write",
	});
});

test("RemoteDocumentRefs talks to Chopin's internal refs and staging endpoints with launch and operation tokens", async () => {
	let sha1 = "a".repeat(40);
	let { client, seen } = main(path => {
		if (path === "/api/internal/git/refs/owner") {
			return Response.json({ owner: { documentId: "D_1", sha: sha1, epoch: 2 } });
		}
		if (path === "/api/internal/git/refs/in-pr-branches") {
			return Response.json({ inPullRequestBranches: true });
		}
		if (path === "/api/internal/git/refs/take") {
			return Response.json({ taken: true, operationToken: "op_1" });
		}
		if (path === "/api/internal/git/refs/renew") {
			return Response.json({ renewed: true, operationToken: "op_2" });
		}
		if (path === "/api/internal/git/refs/created") {
			return Response.json({ owner: { documentId: "D_1", sha: sha1, epoch: 3 } });
		}
		if (path === "/api/internal/git/refs/updated") return Response.json({ updated: true });
		if (path === "/api/internal/git/staging/record") {
			return Response.json({ ok: true, ref: "refs/chopin/staging/h1/1-0", stagingToken: "st_1" });
		}
		if (path === "/api/internal/git/staging/sweep") {
			return Response.json({ swept: 2, skipped: 1, failed: 0 });
		}
		return Response.json({ ok: true });
	});
	let refs = new RemoteDocumentRefs(client);
	expect(await refs.owner({ token: "git_tok", repositoryId: "R_1", ref: "refs/heads/a" })).toEqual({
		documentId: "D_1",
		sha: sha1,
		epoch: 2,
	});
	expect(
		await refs.inPullRequestBranches({
			token: "git_tok",
			repositoryId: "R_1",
			ref: "refs/heads/a",
			documentId: "D_1",
		}),
	).toBe(true);
	expect(
		await refs.take({
			token: "git_tok",
			repositoryId: "R_1",
			ref: "refs/heads/a",
			holder: "h1",
			documentId: "D_1",
			operation: "create",
			holdMs: 60_000,
		}),
	).toEqual({ taken: true, operationToken: "op_1" });
	expect(
		await refs.renew({
			token: "git_tok",
			operationToken: "op_1",
			repositoryId: "R_1",
			ref: "refs/heads/a",
			holder: "h1",
			documentId: "D_1",
			operation: "create",
			holdMs: 60_000,
		}),
	).toEqual({ renewed: true, operationToken: "op_2" });
	expect(
		await refs.created({
			operationToken: "op_2",
			repositoryId: "R_1",
			ref: "refs/heads/a",
			holder: "h1",
			sha: sha1,
		}),
	).toEqual({ documentId: "D_1", sha: sha1, epoch: 3 });
	expect(
		await refs.updated({
			operationToken: "op_2",
			repositoryId: "R_1",
			ref: "refs/heads/a",
			holder: "h1",
			old: sha1,
			sha: sha1,
		}),
	).toBe(true);
	await refs.deleted({
		operationToken: "op_2",
		repositoryId: "R_1",
		ref: "refs/heads/a",
		holder: "h1",
		old: sha1,
	});
	await refs.unknown({
		operationToken: "op_2",
		repositoryId: "R_1",
		ref: "refs/heads/a",
		holder: "h1",
	});
	await refs.release({
		operationToken: "op_2",
		repositoryId: "R_1",
		ref: "refs/heads/a",
		holder: "h1",
	});
	expect(
		await refs.recordStaging({
			token: "git_tok",
			operationToken: "op_2",
			repositoryId: "R_1",
			index: 0,
		}),
	).toEqual({ ref: "refs/chopin/staging/h1/1-0", stagingToken: "st_1" });
	await refs.deleteStaging({
		stagingToken: "st_1",
		repositoryId: "R_1",
		ref: "refs/chopin/staging/h1/1-0",
	});
	expect(await refs.sweepStaging({ olderThanMs: 600_000 })).toEqual({
		swept: 2,
		skipped: 1,
		failed: 0,
	});
	expect(seen.every(req => req.authorization === `Bearer ${SECRET}`)).toBe(true);
});
