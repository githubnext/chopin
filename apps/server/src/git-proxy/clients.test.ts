import { afterEach, expect, test } from "bun:test";

import { RemoteGitAccess } from "./access";
import { ProxyInstallationTokens, RENEW_BEFORE_MS, SignerRefusal } from "./installation-tokens";
import { InternalClient } from "./internal";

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
