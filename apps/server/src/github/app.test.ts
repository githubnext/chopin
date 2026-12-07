import { describe, expect, it, spyOn } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";

import { GitHubAppClient } from "./app";
import { fileAppKey } from "./app-key";
import { GitHubError } from "./client";

const NOW = Date.parse("2026-11-12T12:00:00Z");
let { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

type Call = { method: string; path: string; bearer: string; body?: unknown };

/** A GitHub API that answers each `METHOD /path` from `answers`, and 404 otherwise. */
function github(
	answers: Record<string, [number, unknown?]>,
	clocks: { clock: () => number; monotonic?: () => number } = { clock: () => NOW },
) {
	let calls: Call[] = [];
	let fetch = async (input: string | URL | Request, init?: RequestInit) => {
		let url = new URL(String(input));
		let method = init?.method ?? "GET";
		let headers = new Headers(init?.headers);
		calls.push({
			method,
			path: url.pathname,
			bearer: headers.get("authorization")!.replace("Bearer ", ""),
			...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
		});
		let [status, body] = answers[`${method} ${url.pathname}`] ?? [404];
		return new Response(body === undefined ? null : JSON.stringify(body), { status });
	};
	let client = new GitHubAppClient(
		{ id: "4242", key: fileAppKey(privateKey) },
		{ fetch, api: "https://api.github.test", ...clocks },
	);
	return { client, calls };
}

/** GitHub's answer minting a token that reads octo-org/score's contents. */
const READ_ANSWER = {
	token: "ghs_reads",
	expires_at: "2026-11-12T13:00:00Z",
	permissions: { contents: "read", metadata: "read" },
	repositories: [{ id: 4321, name: "score" }],
};

/** GitHub's answer minting a token that writes, naming `repositories` and granting `permissions`. */
function writeAnswer(repositories: unknown, permissions: unknown) {
	return {
		token: "ghs_write",
		expires_at: "2026-11-12T13:00:00Z",
		...(repositories === undefined ? {} : { repositories }),
		...(permissions === undefined ? {} : { permissions }),
	};
}

function claims(jwt: string) {
	let [header, payload, signature] = jwt.split(".");
	expect(
		verify(
			"RSA-SHA256",
			Buffer.from(`${header}.${payload}`),
			publicKey,
			Buffer.from(signature!, "base64url"),
		),
	).toBe(true);
	return {
		header: JSON.parse(Buffer.from(header!, "base64url").toString()),
		payload: JSON.parse(Buffer.from(payload!, "base64url").toString()),
	};
}

describe("the GitHub App acting as itself", () => {
	it("signs a JWT GitHub accepts for under ten minutes, a minute early for clock drift", async () => {
		let { client } = github({});
		let { header, payload } = claims(await client.jwt());
		expect(header).toEqual({ alg: "RS256", typ: "JWT" });
		expect(payload).toEqual({ iss: "4242", iat: NOW / 1000 - 60, exp: NOW / 1000 + 540 });
	});

	it("finds its installation on a repository with its JWT, and none where it isn't", async () => {
		let { client, calls } = github({
			"GET /repos/octo-org/score/installation": [200, {
				id: 77,
				suspended_at: null,
				permissions: { contents: "write", pull_requests: "write", metadata: "read" },
			}],
		});
		expect(await client.installation("octo-org", "score")).toEqual({
			id: "77",
			suspended: false,
			permissions: { contents: "write", pull_requests: "write", metadata: "read" },
		});
		expect(await client.installation("octo-org", "other")).toBeUndefined();
		claims(calls[0]!.bearer);
	});

	it("remembers an installation found for minutes, never a missing or suspended one, and forgets one GitHub no longer takes", async () => {
		let answers: Record<string, [number, unknown?]> = {
			"GET /repos/octo-org/score/installation": [200, {
				id: 77,
				suspended_at: null,
				permissions: {},
			}],
			"GET /repos/octo-org/paused/installation": [200, {
				id: 78,
				suspended_at: "2026-11-01T00:00:00Z",
				permissions: {},
			}],
			"POST /app/installations/77/access_tokens": [404],
		};
		let { client, calls } = github(answers);
		let asked = (path: string) => calls.filter(call => call.path === path).length;
		let score = "/repos/octo-org/score/installation";
		// Asked once, however many launches ask at once and for a while after.
		await Promise.all([
			client.installation("octo-org", "score"),
			client.installation("Octo-Org", "Score"),
		]);
		expect(await client.installation("octo-org", "score")).toMatchObject({ id: "77" });
		expect(asked(score)).toBe(1);
		// A repository without one, or a suspended one, is asked each time.
		await client.installation("octo-org", "other");
		await client.installation("octo-org", "other");
		expect(asked("/repos/octo-org/other/installation")).toBe(2);
		await client.installation("octo-org", "paused");
		await client.installation("octo-org", "paused");
		expect(asked("/repos/octo-org/paused/installation")).toBe(2);
		// GitHub no longer takes it: the next launch asks again.
		await expect(client.token("77", "score", { contents: "read" })).rejects.toMatchObject({
			status: 404,
		});
		await client.installation("octo-org", "score");
		expect(asked(score)).toBe(2);
	});

	/**
	 * Time passing as the App client's clocks see it: `ms` on both after the wall clock was set back
	 * an hour, or `ms` of a suspend, which the monotonic clock doesn't count and the wall clock does.
	 */
	const PASSES = [
		[
			"when the wall clock is set back an hour",
			(clocks: { wall: number; steady: number }, ms: number) => {
				if (clocks.wall >= NOW) clocks.wall -= 60 * 60_000;
				clocks.wall += ms;
				clocks.steady += ms;
			},
		],
		[
			"across a suspend, which only the wall clock counts",
			(clocks: { wall: number; steady: number }, ms: number) => {
				clocks.wall += ms;
			},
		],
	] as const;

	for (let [how, pass] of PASSES) {
		it(`remembers an installation for no more than 5 minutes ${how}`, async () => {
			let clocks = { wall: NOW, steady: 0 };
			let { client, calls } = github({
				"GET /repos/octo-org/score/installation": [200, {
					id: 77,
					suspended_at: null,
					permissions: {},
				}],
			}, { clock: () => clocks.wall, monotonic: () => clocks.steady });
			let asked = () =>
				calls.filter(call => call.path === "/repos/octo-org/score/installation").length;
			await client.installation("octo-org", "score");
			pass(clocks, 5 * 60_000 - 1);
			await client.installation("octo-org", "score");
			expect(asked()).toBe(1);
			pass(clocks, 1);
			await client.installation("octo-org", "score");
			expect(asked()).toBe(2);
		});

		it(`signs a new JWT once one has been used for 8 minutes ${how}, so GitHub isn't sent one it no longer takes`, async () => {
			let clocks = { wall: NOW, steady: 0 };
			let { client } = github({}, { clock: () => clocks.wall, monotonic: () => clocks.steady });
			let first = await client.jwt();
			pass(clocks, 8 * 60_000 - 1);
			expect(await client.jwt()).toBe(first);
			pass(clocks, 1);
			let next = await client.jwt();
			expect(next).not.toBe(first);
			// Its claims are the wall clock's, as GitHub reads them.
			expect(claims(next).payload.iat).toBe(Math.floor(clocks.wall / 1000) - 60);
		});
	}

	it("mints a token that only reads for one repository by name, and none that writes", async () => {
		let { client, calls } = github({
			"POST /app/installations/77/access_tokens": [201, {
				token: "ghs_minted",
				expires_at: "2026-11-12T13:00:00Z",
				permissions: { contents: "read", metadata: "read" },
				repositories: [{ id: 4321, name: "score" }],
			}],
		});
		expect(await client.token("77", "score", { contents: "read", metadata: "read" })).toEqual({
			token: "ghs_minted",
			expiresAt: Date.parse("2026-11-12T13:00:00Z"),
			permissions: { contents: "read", metadata: "read" },
		});
		expect(calls[0]).toMatchObject({
			method: "POST",
			body: { repositories: ["score"], permissions: { contents: "read", metadata: "read" } },
		});
		claims(calls[0]!.bearer);
		let writes = { contents: "write" } as unknown as Record<string, "read">;
		await expect(client.token("77", "score", writes)).rejects.toThrow(
			"A token that can write is minted by the signer alone",
		);
		// Asked for nothing, GitHub would give every permission the installation has.
		await expect(client.token("77", "score", {})).rejects.toThrow(
			"A token that only reads asks for what it reads",
		);
		expect(calls).toHaveLength(1);
	});

	it("gives back a token that only reads whose answer grants more, names another repository, or has no expiry", async () => {
		for (
			let [change, refusal] of [
				[{ permissions: { contents: "write", metadata: "read" } }, "other permissions than asked"],
				[
					{ permissions: { contents: "read", metadata: "read", administration: "write" } },
					"other permissions than asked",
				],
				[{ permissions: undefined }, "other permissions than asked"],
				[{ repositories: [{ id: 999, name: "other" }] }, "for another repository"],
				[{ repositories: undefined }, "for another repository"],
				[{ expires_at: undefined }, "invalid installation token"],
				[{ expires_at: "soon" }, "invalid installation token"],
			] as const
		) {
			let given = github({
				"POST /app/installations/77/access_tokens": [201, { ...READ_ANSWER, ...change }],
				"DELETE /installation/token": [204],
			});
			await expect(given.client.token("77", "Score", { contents: "read" })).rejects.toThrow(
				refusal,
			);
			expect(given.calls.at(-1)).toMatchObject({ method: "DELETE", bearer: "ghs_reads" });
		}
	});

	it("mints a token that writes for one repository by GitHub's number, and gives back one for any other", async () => {
		let minted = (repositories: unknown) =>
			writeAnswer(repositories, { contents: "write", metadata: "read" });
		let { client, calls } = github({
			"POST /app/installations/77/access_tokens": [201, minted([{ id: 4321, node_id: "R_score" }])],
		});
		expect(await client.writeToken("77", 4321, { contents: "write", metadata: "read" })).toEqual({
			token: "ghs_write",
			expiresAt: Date.parse("2026-11-12T13:00:00Z"),
			permissions: { contents: "write", metadata: "read" },
		});
		expect(calls[0]).toMatchObject({
			method: "POST",
			body: { repository_ids: [4321], permissions: { contents: "write", metadata: "read" } },
		});
		for (
			let answer of [
				[{ id: 999 }],
				[{ id: 4321 }, { id: 999 }],
				[],
				undefined,
				[4321],
				[{ id: "4321" }],
				[{ id: 4321 }, "junk"],
				{ id: 4321 },
			] as unknown[]
		) {
			let other = github({
				"POST /app/installations/77/access_tokens": [201, minted(answer)],
				"DELETE /installation/token": [204],
			});
			await expect(other.client.writeToken("77", 4321, { contents: "write" })).rejects.toThrow(
				"GitHub returned a token for another repository",
			);
			expect(other.calls.map(call => `${call.method} ${call.path} ${call.bearer}`).at(-1)).toBe(
				"DELETE /installation/token ghs_write",
			);
		}
	});

	it("gives back a token that writes whose permissions aren't exactly those asked, beyond GitHub's own metadata read", async () => {
		let answer = (permissions: unknown) => writeAnswer([{ id: 4321 }], permissions);
		for (
			let granted of [
				{ contents: "write", metadata: "read", administration: "write" },
				{ contents: "read", metadata: "read" },
				{ metadata: "read" },
				"contents",
				undefined,
			] as unknown[]
		) {
			let given = github({
				"POST /app/installations/77/access_tokens": [201, answer(granted)],
				"DELETE /installation/token": [204],
			});
			await expect(given.client.writeToken("77", 4321, { contents: "write" })).rejects.toThrow(
				"GitHub returned a token with other permissions than asked",
			);
			expect(given.calls.at(-1)).toMatchObject({ method: "DELETE", bearer: "ghs_write" });
		}
		let implicit = github({
			"POST /app/installations/77/access_tokens": [
				201,
				answer({ contents: "write", metadata: "read" }),
			],
		});
		expect((await implicit.client.writeToken("77", 4321, { contents: "write" })).token).toBe(
			"ghs_write",
		);
	});

	it("gives back a token that writes whose answer says no usable expiry, and returns none whose answer has no token", async () => {
		for (let expiry of [undefined, "", "soon", 1_700_000_000]) {
			let given = github({
				"POST /app/installations/77/access_tokens": [201, {
					...writeAnswer([{ id: 4321 }], { contents: "write", metadata: "read" }),
					expires_at: expiry,
				}],
				"DELETE /installation/token": [204],
			});
			await expect(given.client.writeToken("77", 4321, { contents: "write" })).rejects.toThrow(
				"GitHub returned an invalid installation token",
			);
			expect(given.calls.at(-1)).toMatchObject({ method: "DELETE", bearer: "ghs_write" });
		}
		for (let token of [undefined, "", 42]) {
			let given = github({
				"POST /app/installations/77/access_tokens": [201, {
					...writeAnswer([{ id: 4321 }], { contents: "write", metadata: "read" }),
					token,
				}],
			});
			await expect(given.client.writeToken("77", 4321, { contents: "write" })).rejects.toThrow(
				"GitHub returned an invalid installation token",
			);
			expect(given.calls.map(call => call.method)).toEqual(["POST"]);
		}
	});

	it("finds GitHub's number for a repository only while its node ID is the one recorded, giving its reader back", async () => {
		let answers: Record<string, [number, unknown?]> = {
			"POST /app/installations/77/access_tokens": [201, {
				token: "ghs_reader",
				expires_at: "2026-11-12T13:00:00Z",
				permissions: { metadata: "read" },
				repositories: [{ id: 4321, name: "score" }],
			}],
			"GET /repos/octo-org/score": [200, { id: 4321, node_id: "R_score" }],
			"DELETE /installation/token": [204],
		};
		let { client, calls } = github(answers);
		expect(await client.repositoryNumber("77", "octo-org", "score", "R_score")).toBe(4321);
		expect(calls[0]).toMatchObject({
			body: { repositories: ["score"], permissions: { metadata: "read" } },
		});
		expect(calls.at(-1)).toMatchObject({ method: "DELETE", bearer: "ghs_reader" });
		expect(await client.repositoryNumber("77", "octo-org", "score", "R_renamed_away"))
			.toBeUndefined();
		delete answers["GET /repos/octo-org/score"];
		expect(await client.repositoryNumber("77", "octo-org", "score", "R_score")).toBeUndefined();
	});

	it("reads an account and whether it can push, with the installation token", async () => {
		let { client, calls } = github({
			"GET /users/chopin-test%5Bbot%5D": [200, {
				login: "chopin-test[bot]",
				id: 900,
				node_id: "BOT",
			}],
			"GET /users/alice": [200, { login: "alice", id: 11, node_id: "U_a", name: "Alice" }],
			"GET /repos/octo-org/score/collaborators/alice/permission": [200, {
				permission: "write",
				user: { permissions: { push: true, admin: false } },
			}],
			"GET /repos/octo-org/score/collaborators/bob/permission": [200, {
				permission: "read",
				user: { permissions: { push: false, admin: false } },
			}],
		});
		expect(await client.account("ghs_x", "chopin-test[bot]")).toEqual({
			login: "chopin-test[bot]",
			id: 900,
			nodeId: "BOT",
		});
		expect(await client.account("ghs_x", "alice")).toMatchObject({ name: "Alice" });
		expect(await client.account("ghs_x", "nobody")).toBeUndefined();
		expect(await client.canPush("ghs_x", "octo-org", "score", "alice")).toBe(true);
		expect(await client.canPush("ghs_x", "octo-org", "score", "bob")).toBe(false);
		expect(await client.canPush("ghs_x", "octo-org", "score", "stranger")).toBe(false);
		expect(calls.every(call => call.bearer === "ghs_x")).toBe(true);
	});

	it("reads a repository as one person may use it, with their own role, and nobody's whose login moved on", async () => {
		let score = {
			node_id: "R_score",
			owner: { login: "octo-org", avatar_url: "https://avatars.test/octo-org" },
			name: "score",
			full_name: "octo-org/score",
			private: true,
			html_url: "https://github.test/octo-org/score",
			default_branch: "main",
		};
		let { client, calls } = github({
			"GET /repos/octo-org/score": [200, score],
			"GET /repos/octo-org/score/collaborators/alice/permission": [200, {
				permission: "write",
				user: {
					login: "alice",
					node_id: "U_a",
					permissions: { pull: true, push: true, admin: false },
				},
			}],
			"GET /repos/octo-org/score/collaborators/bob/permission": [200, {
				permission: "read",
				user: { login: "bob", node_id: "U_b" },
			}],
		});
		let alice = { login: "alice", nodeId: "U_a" };
		expect(await client.repositoryFor("ghs_r", "octo-org", "score", alice)).toEqual({
			id: "R_score",
			owner: "octo-org",
			ownerAvatarUrl: "https://avatars.test/octo-org",
			name: "score",
			fullName: "octo-org/score",
			private: true,
			url: "https://github.test/octo-org/score",
			defaultBranch: "main",
			permissions: { pull: true, push: true, admin: false },
		});
		expect(
			(await client.repositoryFor("ghs_r", "octo-org", "score", { login: "bob", nodeId: "U_b" }))
				?.permissions,
		).toEqual({ pull: true, push: false, admin: false });
		// Someone who isn't a collaborator has no role; a login that now names another account, none.
		expect(
			(await client.repositoryFor("ghs_r", "octo-org", "score", { login: "eve", nodeId: "U_e" }))
				?.permissions,
		).toEqual({ pull: false, push: false, admin: false });
		expect(
			await client.repositoryFor("ghs_r", "octo-org", "score", { login: "bob", nodeId: "U_old" }),
		).toMatchObject({ permissions: { pull: false, push: false, admin: false } });
		expect(await client.repositoryFor("ghs_r", "octo-org", "hidden", alice)).toBeUndefined();
		expect(calls.every(call => call.bearer === "ghs_r")).toBe(true);
	});

	it("asks whether someone is an active member of an organization, or of a team in it, whose members it may read, and gives its token back", async () => {
		let { client, calls } = github({
			"GET /orgs/octo-org/installation": [200, {
				id: 88,
				suspended_at: null,
				permissions: { members: "read", metadata: "read" },
			}],
			"POST /app/installations/88/access_tokens": [201, {
				token: "ghs_members",
				expires_at: "2026-11-12T13:00:00Z",
				permissions: { members: "read" },
			}],
			"GET /orgs/octo-org/memberships/alice": [200, { state: "active", role: "member" }],
			"GET /orgs/octo-org/memberships/bob": [200, { state: "pending", role: "member" }],
			"GET /orgs/octo-org/memberships/carol": [200, { state: "active", role: "billing_manager" }],
			"GET /organizations/1001/team/2001/memberships/alice": [200, {
				state: "active",
				role: "maintainer",
			}],
			"GET /organizations/1001/team/2001/memberships/bob": [200, {
				state: "pending",
				role: "member",
			}],
			"DELETE /installation/token": [204],
			"GET /orgs/no-members/installation": [200, {
				id: 89,
				suspended_at: null,
				permissions: { contents: "read" },
			}],
		});
		let core = { organizationId: 1001, teamId: 2001 };
		expect(await client.memberOf("octo-org", "alice")).toBe(true);
		expect(await client.memberOf("octo-org", "bob")).toBe(false);
		expect(await client.memberOf("octo-org", "carol")).toBe(false);
		expect(await client.memberOf("octo-org", "eve")).toBe(false);
		expect(await client.memberOf("octo-org", "alice", core)).toBe(true);
		expect(await client.memberOf("octo-org", "bob", core)).toBe(false);
		expect(await client.memberOf("octo-org", "eve", core)).toBe(false);
		// Not installed there, or not let read its members: it can't say.
		expect(await client.memberOf("elsewhere", "alice")).toBeUndefined();
		expect(await client.memberOf("no-members", "alice")).toBeUndefined();
		expect(await client.memberOf("no-members", "alice", core)).toBeUndefined();
		let mint = calls.find(call => call.path === "/app/installations/88/access_tokens");
		expect(mint?.body).toEqual({ permissions: { members: "read" } });
		expect(calls.filter(call => call.method === "DELETE").map(call => call.bearer)).toEqual(
			Array(7).fill("ghs_members"),
		);
	});

	it("gives back a token that reads members whose answer grants anything more, and asks nothing with it", async () => {
		for (
			let granted of [
				{ members: "write" },
				{ members: "read", contents: "read" },
				{ metadata: "read" },
				undefined,
			]
		) {
			let { client, calls } = github({
				"GET /orgs/octo-org/installation": [200, {
					id: 88,
					suspended_at: null,
					permissions: { members: "read" },
				}],
				"POST /app/installations/88/access_tokens": [201, {
					token: "ghs_members",
					expires_at: "2026-11-12T13:00:00Z",
					permissions: granted,
				}],
				"DELETE /installation/token": [204],
			});
			await expect(client.memberOf("octo-org", "alice")).rejects.toThrow(
				"GitHub returned a token with other permissions than asked",
			);
			expect(calls.map(call => `${call.method} ${call.path}`).slice(1)).toEqual([
				"POST /app/installations/88/access_tokens",
				"DELETE /installation/token",
			]);
		}
	});

	it("can't say whether someone is a member where GitHub's answer isn't a membership", async () => {
		let { client } = github({
			"GET /orgs/octo-org/installation": [200, {
				id: 88,
				suspended_at: null,
				permissions: { members: "read" },
			}],
			"POST /app/installations/88/access_tokens": [201, {
				token: "ghs_members",
				expires_at: "2026-11-12T13:00:00Z",
				permissions: { members: "read", metadata: "read" },
			}],
			"DELETE /installation/token": [204],
			"GET /orgs/octo-org/memberships/alice": [200, "<html>active</html>"],
			"GET /orgs/octo-org/memberships/bob": [200, { state: "active", role: "owner" }],
			"GET /organizations/1001/team/2001/memberships/alice": [200, {
				state: "weird",
				role: "member",
			}],
			"GET /organizations/1001/team/2001/memberships/bob": [200, {
				state: "active",
				role: "admin",
			}],
		});
		let core = { organizationId: 1001, teamId: 2001 };
		expect(await client.memberOf("octo-org", "alice")).toBeUndefined();
		expect(await client.memberOf("octo-org", "bob")).toBeUndefined();
		expect(await client.memberOf("octo-org", "alice", core)).toBeUndefined();
		expect(await client.memberOf("octo-org", "bob", core)).toBeUndefined();
	});

	it("reads GitHub's ids for a team its slug names, with a token that only reads members", async () => {
		let { client, calls } = github({
			"GET /orgs/octo-org/installation": [200, {
				id: 88,
				suspended_at: null,
				permissions: { members: "read" },
			}],
			"POST /app/installations/88/access_tokens": [201, {
				token: "ghs_members",
				expires_at: "2026-11-12T13:00:00Z",
				permissions: { members: "read", metadata: "read" },
			}],
			"DELETE /installation/token": [204],
			"GET /orgs/octo-org/teams/core": [200, {
				id: 2001,
				slug: "core",
				organization: { id: 1001, login: "octo-org" },
			}],
			"GET /orgs/octo-org/teams/odd": [200, { id: "2001", organization: { id: 1001 } }],
		});
		expect(await client.team("octo-org", "core")).toEqual({ organizationId: 1001, teamId: 2001 });
		expect(await client.team("octo-org", "gone")).toBeNull();
		await expect(client.team("octo-org", "odd")).rejects.toThrow("invalid team");
		expect(await client.team("elsewhere", "core")).toBeUndefined();
		expect(calls.find(call => call.path === "/orgs/octo-org/teams/core")?.bearer).toBe(
			"ghs_members",
		);
		expect(calls.filter(call => call.method === "DELETE")).toHaveLength(3);
	});

	it("gives a token back, and throws what GitHub won't answer", async () => {
		let { client, calls } = github({
			"DELETE /installation/token": [204],
			"POST /app/installations/77/access_tokens": [500],
		});
		await client.revoke("ghs_old");
		expect(calls[0]).toMatchObject({ method: "DELETE", bearer: "ghs_old" });
		let error = await client.token("77", "score", { contents: "read" }).catch(caught => caught);
		expect(error).toBeInstanceOf(GitHubError);
	});

	it("counts a token GitHub no longer knows or accepts as given back, and throws only what may pass", async () => {
		// Revoked already, as by the machine that held it, or expired: GitHub refuses it.
		for (let status of [401, 404]) {
			let { client } = github({ "DELETE /installation/token": [status] });
			expect(await client.revoke("ghs_gone")).toBeUndefined();
		}
		for (let status of [500, 503]) {
			let { client } = github({ "DELETE /installation/token": [status] });
			expect(await client.revoke("ghs_held").catch(caught => caught)).toBeInstanceOf(GitHubError);
		}
	});
});

describe("the GitHub App minting by repository ID", () => {
	it("verifies a repository's current canonical name for its node ID and revokes its metadata reader token", async () => {
		let readerToken = {
			token: "ghs_meta",
			expires_at: "2026-11-12T13:00:00Z",
			permissions: { metadata: "read" },
			repositories: [{ id: 4321, name: "score" }],
		};
		let { client, calls } = github({
			"POST /app/installations/77/access_tokens": [201, readerToken],
			"GET /repos/octo-org/score": [200, {
				id: 4321,
				node_id: "R_score",
				full_name: "Octo-Org/Score",
			}],
			"DELETE /installation/token": [204],
		});
		expect(await client.repositoryCanonicalName("77", "octo-org", "score", "R_score")).toBe(
			"Octo-Org/Score",
		);
		expect(calls.filter(c => c.method === "DELETE" && c.path === "/installation/token"))
			.toHaveLength(
				1,
			);

		// Mismatched node ID, missing full_name, or missing repository return undefined.
		let mismatched = github({
			"POST /app/installations/77/access_tokens": [201, readerToken],
			"GET /repos/octo-org/score": [200, {
				id: 4321,
				node_id: "R_other",
				full_name: "octo-org/score",
			}],
			"DELETE /installation/token": [204],
		});
		expect(
			await mismatched.client.repositoryCanonicalName("77", "octo-org", "score", "R_score"),
		).toBeUndefined();

		let missingName = github({
			"POST /app/installations/77/access_tokens": [201, readerToken],
			"GET /repos/octo-org/score": [200, { id: 4321, node_id: "R_score" }],
			"DELETE /installation/token": [204],
		});
		expect(
			await missingName.client.repositoryCanonicalName("77", "octo-org", "score", "R_score"),
		).toBeUndefined();

		let notFound = github({
			"POST /app/installations/77/access_tokens": [201, readerToken],
			"GET /repos/octo-org/score": [404],
			"DELETE /installation/token": [204],
		});
		expect(
			await notFound.client.repositoryCanonicalName("77", "octo-org", "score", "R_score"),
		).toBeUndefined();
	});
});

describe("the GitHub App asking which App it is", () => {
	/** A client whose `GET /app` GitHub answers with `response`. */
	let asking = (response: () => Response) =>
		new GitHubAppClient(
			{ id: "4242", key: fileAppKey(privateKey) },
			{ fetch: async () => response(), api: "https://api.github.test", clock: () => NOW },
		);

	it("refuses an answer that names no App by a numeric ID", async () => {
		for (
			let answer of [
				() => Response.json({ slug: "chopin" }),
				() => Response.json({ id: "chopin" }),
				() => Response.json(null),
				() => new Response("not json"),
			]
		) {
			let error = await asking(answer).app().then(() => undefined, (caught: unknown) => caught);
			expect(error).toBeInstanceOf(GitHubError);
			expect((error as GitHubError).message).toBe("GitHub returned an invalid App");
		}
		expect(await asking(() => Response.json({ id: 4242 })).app()).toEqual({ id: "4242" });
	});

	it("takes a 403 or a 429 that says to wait for GitHub's rate limit, and no other status", async () => {
		let rateLimited = async (status: number, headers: Record<string, string>) => {
			let error = await asking(() => new Response(null, { status, headers })).app().then(
				() => undefined,
				(caught: unknown) => caught as GitHubError,
			);
			return error?.rateLimited;
		};
		expect(await rateLimited(429, { "retry-after": "30" })).toBe(true);
		expect(await rateLimited(403, { "x-ratelimit-remaining": "0" })).toBe(true);
		expect(await rateLimited(500, { "retry-after": "30" })).toBe(false);
		expect(await rateLimited(403, {})).toBe(false);
	});
});

describe("the GitHub App whose key can't sign", () => {
	it("says why in the server's log, where it is given no log of its own", async () => {
		let logged = spyOn(console, "error").mockImplementation(() => {});
		try {
			let client = new GitHubAppClient({
				id: "4242",
				key: {
					where: "key-vault",
					signRs256: async () => {
						throw new Error("Key Vault went away");
					},
				},
			}, { clock: () => NOW });
			await client.jwt().catch(() => {});
			expect(logged.mock.calls).toEqual([
				["chopin: could not sign the GitHub App's token - Key Vault went away"],
			]);
		} finally {
			logged.mockRestore();
		}
	});
});

describe("a GitHub API error", () => {
	it("is no rate limit, and has no cause, unless it is told so", () => {
		let plain = new GitHubError("GitHub API rejected the request");
		expect([plain.status, plain.rateLimited, "cause" in plain]).toEqual([502, false, false]);
		let caused = new GitHubError("x", 403, { rateLimited: true, cause: "why" });
		expect([caused.status, caused.rateLimited, caused.cause]).toEqual([403, true, "why"]);
	});
});
