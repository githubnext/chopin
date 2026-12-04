import { describe, expect, it } from "bun:test";

import { CONNECTOR_PROTOCOL_HEADER } from "@chopin/protocol/connector";
import { Router } from "../http/router";
import { GitHubError } from "../github/client";
import { MemoryStorage } from "../storage/memory/adapter";
import { registerExperimentRoutes } from "../experiments/routes";
import { registerAuthRoutes } from "./routes";

import type { AuthConfig } from "./config";
import type { GitHubApp } from "../github/app";
import type {
	GitHub,
	GitHubCondition,
	GitHubConditional,
	GitHubOrganizationMembership,
	GitHubTeamIds,
	GitHubTeamMembership,
	GitHubTokenGrant,
	GitHubUser,
	InstallationPage,
	Repository,
	RepositoryPage,
} from "../github/client";

function pair(cookie: string): string {
	return cookie.split(";", 1)[0]!;
}

function cookies(response: Response): string[] {
	return (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie();
}

/** An App that says `octo-org/core` is team 2001 of organization 1001, and the lease to bind it. */
async function teamReader(storage: MemoryStorage) {
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	return {
		app: {
			team: async () => ({ organizationId: 1001, teamId: 2001 }),
		} as Partial<GitHubApp> as GitHubApp,
		lease: () => lease,
	};
}

class FakeGitHub implements GitHub {
	authorized: Parameters<GitHub["authorize"]>[0] | undefined;
	exchanged: Parameters<GitHub["exchange"]>[0] | undefined;
	denyRepositories = false;
	invalidated: string[] = [];
	membership: GitHubOrganizationMembership | undefined;
	membershipFailure: GitHubError | undefined;
	membershipCalls: string[] = [];
	team: GitHubTeamMembership | undefined;
	teamFailure: GitHubError | undefined;
	teamCalls: string[] = [];

	authorize(input: Parameters<GitHub["authorize"]>[0]): string {
		this.authorized = input;
		let url = new URL("https://github.test/authorize");
		url.searchParams.set("state", input.state);
		url.searchParams.set("challenge", input.challenge);
		return url.href;
	}

	async exchange(input: Parameters<GitHub["exchange"]>[0]): Promise<GitHubTokenGrant> {
		this.exchanged = input;
		return this.grant("ghu_route_secret", "ghr_route_secret");
	}

	async refresh(_input: Parameters<GitHub["refresh"]>[0]): Promise<GitHubTokenGrant> {
		return this.grant("ghu_route_refreshed", "ghr_route_refreshed");
	}

	async user(_token: string): Promise<GitHubUser> {
		return { id: "U_octocat", login: "octocat", avatarUrl: "https://avatars.test/octocat" };
	}

	async organizationMembership(_token: string, organization: string) {
		this.membershipCalls.push(organization);
		if (this.membershipFailure) throw this.membershipFailure;
		return this.membership;
	}

	async teamMembership(_token: string, team: GitHubTeamIds, login: string) {
		this.teamCalls.push(`${team.organizationId}/${team.teamId}/${login}`);
		if (this.teamFailure) throw this.teamFailure;
		return this.team;
	}

	installations(_token: string, page: number): Promise<InstallationPage>;
	installations(
		_token: string,
		page: number,
		condition: GitHubCondition,
	): Promise<GitHubConditional<InstallationPage>>;
	async installations(
		_token: string,
		page: number,
		condition?: GitHubCondition,
	): Promise<GitHubConditional<InstallationPage>> {
		if (this.denyRepositories) throw new GitHubError("GitHub API rejected the request", 401);
		let etag = 'W/"installations"';
		if (condition?.ifNoneMatch === etag) return { notModified: true, etag };
		let result: InstallationPage = {
			installations: [{
				id: "123",
				account: {
					login: "octo-org",
					avatarUrl: "https://avatars.test/octo-org",
					type: "organization",
				},
				repositorySelection: "selected",
				configureUrl: "https://github.test/settings/installations/123",
				suspended: false,
				permissions: {
					contents: true,
					pullRequests: true,
					checks: true,
					statuses: true,
					issues: true,
				},
			}],
			nextPage: page + 1,
		};
		return condition ? { ...result, etag } : result;
	}

	installationRepositories(
		_token: string,
		_installationId: string,
		page: number,
	): Promise<RepositoryPage>;
	installationRepositories(
		_token: string,
		_installationId: string,
		page: number,
		condition: GitHubCondition,
	): Promise<GitHubConditional<RepositoryPage>>;
	async installationRepositories(
		_token: string,
		_installationId: string,
		page: number,
		condition?: GitHubCondition,
	): Promise<GitHubConditional<RepositoryPage>> {
		if (this.denyRepositories) throw new GitHubError("GitHub API rejected the request", 401);
		let etag = '"repositories"';
		if (condition?.ifNoneMatch === etag) return { notModified: true, etag };
		let result: RepositoryPage = {
			repositories: [{
				id: "R_score",
				owner: "octo-org",
				name: "score",
				fullName: "octo-org/score",
				private: true,
				url: "https://github.test/octo-org/score",
				defaultBranch: "main",
				permissions: { pull: true, push: true, admin: false },
			}],
			nextPage: page + 1,
		};
		return condition ? { ...result, etag } : result;
	}

	async repository(): Promise<Repository> {
		throw new Error("not used by auth route tests");
	}

	async repositoryAccess(token: string, owner: string, name: string) {
		return (await this.installationRepositories(token, "123", 1)).repositories[0] && {
			...(await this.installationRepositories(token, "123", 1)).repositories[0]!,
			owner,
			name,
			fullName: `${owner}/${name}`,
		};
	}

	invalidate(token: string): void {
		this.invalidated.push(token);
	}

	private grant(accessToken: string, refreshToken: string): GitHubTokenGrant {
		return {
			accessToken,
			accessExpiresIn: 28_800,
			refreshToken,
			refreshExpiresIn: 15_897_600,
		};
	}
}

const CONFIG: AuthConfig = {
	origin: "https://chopin.test",
	appSlug: "chopin-test",
	clientId: "client-id",
	clientSecret: "client-secret",
	encryptionKey: new Uint8Array(32).fill(6),
};

async function callback(router: Router): Promise<Response> {
	let start = await router.handle(new Request("https://chopin.test/auth/github"));
	return complete(router, start!);
}

async function complete(
	router: Router,
	start: Response,
	callbackReturnTo?: string,
): Promise<Response> {
	let state = new URL(start!.headers.get("location")!).searchParams.get("state");
	let stateCookie = pair(cookies(start!)[0]!);
	let callback = new URL("https://chopin.test/auth/github/callback");
	callback.searchParams.set("code", "code");
	callback.searchParams.set("state", state!);
	if (callbackReturnTo !== undefined) callback.searchParams.set("return_to", callbackReturnTo);
	return (await router.handle(
		new Request(callback, { headers: { cookie: stateCookie } }),
	))!;
}

describe("hosted authentication routes", () => {
	it("says who signed in once their sign-in is issued, so work that waited for it can go on", async () => {
		let signedIn: string[] = [];
		let router = new Router();
		registerAuthRoutes(router, {
			config: CONFIG,
			storage: new MemoryStorage(),
			github: new FakeGitHub(),
			onSignedIn: userId => signedIn.push(userId),
		});
		expect(signedIn).toEqual([]);
		let response = await callback(router);
		expect(response.status).toBe(303);
		expect(signedIn).toEqual([(await new FakeGitHub().user("token")).id]);
	});

	it("rechecks identity and current admission when restoring a persisted login", async () => {
		for (let reason of ["identity", "policy", "unavailable"]) {
			let storage = new MemoryStorage();
			let github = new FakeGitHub();
			let router = new Router();
			registerAuthRoutes(router, { config: CONFIG, storage, github });
			let signedIn = await callback(router);
			let cookie = pair(
				cookies(signedIn).find(value => value.startsWith("__Host-chopin_session="))!,
			);
			let sessionId = cookie.split("=", 2)[1]!.split(".")[0]!;
			if (reason === "identity") {
				github.user = async () => ({ id: "U_somebody_else", login: "other", avatarUrl: "" });
			}
			if (reason === "unavailable") {
				github.user = async () => {
					throw new GitHubError("unavailable", 503);
				};
			}
			let restarted = new Router();
			registerAuthRoutes(restarted, {
				config: reason === "policy" ? { ...CONFIG, allowedUsers: new Set(["other"]) } : CONFIG,
				storage,
				github,
			});
			let response = (await restarted.handle(
				new Request(`${CONFIG.origin}/api/session`, {
					headers: { cookie },
				}),
			))!;
			if (reason === "unavailable") {
				expect(response.status).toBe(503);
				expect(await storage.sessions.get(sessionId, new Date())).toBeDefined();
			} else {
				expect(await response.json()).toMatchObject({ user: null });
				expect(await storage.sessions.get(sessionId, new Date())).toBeUndefined();
			}
		}
	});

	it("keeps logins and machines from before APP_ORIGIN moved when the old origin is listed", async () => {
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		let router = new Router();
		let auth = registerAuthRoutes(router, { config: CONFIG, storage, github });
		let cookie = pair(
			cookies(await callback(router)).find(value => value.startsWith("__Host-chopin_session="))!,
		);
		let paired = await auth.machines.pair({
			userId: "U_octocat",
			label: "laptop",
			repositories: [],
			autoRun: false,
			grant: {
				accessToken: "ghu_machine",
				accessExpiresIn: 28_800,
				refreshToken: "ghr_machine",
				refreshExpiresIn: 15_897_600,
			},
		});
		let restart = async (config: AuthConfig) => {
			let restarted = new Router();
			let { machines } = registerAuthRoutes(restarted, { config, storage, github });
			let response = (await restarted.handle(
				new Request(`${config.origin}/api/session`, { headers: { cookie } }),
			))!;
			let machine = await machines.authenticate(paired.token);
			return {
				login: ((await response.json()) as { user: { login: string } | null }).user?.login,
				token: await machines.use(machine, async token => token).catch(() => undefined),
			};
		};
		let moved = { ...CONFIG, origin: "https://chopin.example.com" };
		expect(await restart({ ...moved, previousOrigins: ["https://old.example.com"] }))
			.toEqual({ login: undefined, token: undefined });
		expect(await restart({ ...moved, previousOrigins: [CONFIG.origin] }))
			.toEqual({ login: "octocat", token: "ghu_machine" });
		expect(await restart(moved)).toEqual({ login: "octocat", token: "ghu_machine" });
	});

	it("signs in, reports the session, lists repositories and logs out", async () => {
		let now = new Date("2026-08-13T12:00:00.000Z");
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		let router = new Router();
		let revoked: string[] = [];
		registerAuthRoutes(router, {
			config: CONFIG,
			storage,
			github,
			clock: () => now,
			onSessionRevoked: async id => {
				revoked.push(id);
			},
		});

		let start = await router.handle(new Request("https://chopin.test/auth/github"));
		expect(start!.status).toBe(302);
		let authorization = new URL(start!.headers.get("location")!);
		let state = authorization.searchParams.get("state")!;
		expect(state).toHaveLength(43);
		expect(authorization.searchParams.get("challenge")).toHaveLength(43);
		let stateCookie = pair(cookies(start!)[0]!);

		let callback = await router.handle(
			new Request(
				`https://chopin.test/auth/github/callback?code=oauth-code&state=${state}`,
				{ headers: { cookie: stateCookie } },
			),
		);
		expect(callback!.status).toBe(303);
		expect(callback!.headers.get("location")).toBe("/");
		expect(github.exchanged?.code).toBe("oauth-code");
		expect(github.exchanged?.verifier).toHaveLength(43);
		let callbackCookies = cookies(callback!);
		expect(callbackCookies.some(value => value.startsWith("__Host-chopin_oauth_state="))).toBe(
			true,
		);
		let sessionSetCookie = callbackCookies.find(value =>
			value.startsWith("__Host-chopin_session=")
		)!;
		let sessionCookie = pair(sessionSetCookie);

		let session = await router.handle(
			new Request("https://chopin.test/api/session", {
				headers: { cookie: sessionCookie },
			}),
		);
		expect(await session!.json()).toEqual({
			agent: true,
			installUrl: "/auth/github/install",
			user: { id: "U_octocat", login: "octocat", avatarUrl: "https://avatars.test/octocat" },
			expiresAt: "2026-09-12T12:00:00.000Z",
		});

		let installations = await router.handle(
			new Request("https://chopin.test/api/github/installations?page=3", {
				headers: { cookie: sessionCookie },
			}),
		);
		expect(installations!.status).toBe(200);
		expect(installations!.headers.get("etag")).toBe('W/"installations"');
		expect(installations!.headers.get("cache-control")).toBe("no-store");
		expect((await installations!.json()).nextPage).toBe(4);
		let unchangedInstallations = await router.handle(
			new Request("https://chopin.test/api/github/installations?page=3", {
				headers: { cookie: sessionCookie, "if-none-match": 'W/"installations"' },
			}),
		);
		expect(unchangedInstallations!.status).toBe(304);
		expect(unchangedInstallations!.headers.get("etag")).toBe('W/"installations"');
		expect(unchangedInstallations!.headers.get("cache-control")).toBe("no-store");
		expect(await unchangedInstallations!.text()).toBe("");
		let repositories = await router.handle(
			new Request("https://chopin.test/api/github/installations/123/repositories?page=3", {
				headers: { cookie: sessionCookie },
			}),
		);
		expect(repositories!.headers.get("etag")).toBe('"repositories"');
		expect((await repositories!.json()).nextPage).toBe(4);
		let unchangedRepositories = await router.handle(
			new Request("https://chopin.test/api/github/installations/123/repositories?page=3", {
				headers: { cookie: sessionCookie, "if-none-match": '"repositories"' },
			}),
		);
		expect(unchangedRepositories!.status).toBe(304);
		expect(unchangedRepositories!.headers.get("etag")).toBe('"repositories"');

		let sessionId = sessionCookie.slice(sessionCookie.indexOf("=") + 1).split(".")[0]!;
		let stored = await storage.sessions.get(sessionId, now);
		expect(stored).toMatchObject({
			id: sessionId,
			userId: "U_octocat",
			expiresAt: new Date("2026-09-12T12:00:00.000Z"),
			createdAt: now,
		});
		expect(stored!.credentials?.secretHash).toHaveLength(32);
		expect(stored!.credentials?.revision).toBe(1);
		expect(Buffer.from(stored!.credentials!.ciphertext).toString()).not.toContain(
			"ghu_route_secret",
		);
		let setup = await router.handle(
			new Request(
				"https://chopin.test/auth/github/setup?installation_id=spoofed&return_to=%2Fignored",
				{
					headers: { cookie: sessionCookie },
				},
			),
		);
		expect(setup!.status).toBe(303);
		expect(setup!.headers.get("location")).toBe("/?repository_access=changed");
		expect(github.invalidated).toEqual(["ghu_route_secret"]);

		let refused = await router.handle(
			new Request("https://chopin.test/auth/logout", {
				method: "POST",
				headers: { cookie: sessionCookie, origin: "https://evil.test" },
			}),
		);
		expect(refused!.status).toBe(403);
		let logout = await router.handle(
			new Request("https://chopin.test/auth/logout", {
				method: "POST",
				headers: { cookie: sessionCookie, origin: "https://chopin.test" },
			}),
		);
		expect(logout!.status).toBe(204);
		expect(revoked).toEqual([sessionId]);
		expect(cookies(logout!)[0]).toContain("Max-Age=0");
		let gone = await router.handle(
			new Request("https://chopin.test/api/session", {
				headers: { cookie: sessionCookie },
			}),
		);
		expect(await gone!.json()).toEqual({ user: null, agent: true });
	});

	it("tells only a signed-in person the deployment's setup agents", async () => {
		let acme = {
			id: "acme-planner",
			name: "Acme Planner",
			install: ["acme install"],
			command: "acme connect {origin} {key}",
			default: true,
		};
		let router = new Router();
		registerAuthRoutes(router, {
			config: CONFIG,
			storage: new MemoryStorage(),
			github: new FakeGitHub(),
			setupAgents: [acme],
		});
		let signedIn = await callback(router);
		let cookie = pair(cookies(signedIn).find(value => value.startsWith("__Host-chopin_session="))!);
		let session = await router.handle(
			new Request("https://chopin.test/api/session", { headers: { cookie } }),
		);
		expect(await session!.json()).toMatchObject({ setupAgents: [acme] });
		let stranger = await router.handle(new Request("https://chopin.test/api/session"));
		expect(await stranger!.json()).toEqual({ user: null, agent: true });
	});

	it("redirects to the configured App installation page", async () => {
		let router = new Router();
		registerAuthRoutes(router, {
			config: CONFIG,
			storage: new MemoryStorage(),
			github: new FakeGitHub(),
		});
		let response = await router.handle(new Request("https://chopin.test/auth/github/install"));
		expect(response!.status).toBe(302);
		expect(response!.headers.get("location"))
			.toBe("https://github.com/apps/chopin-test/installations/new");
	});

	it("returns to the canonical product location stored with the OAuth attempt", async () => {
		let github = new FakeGitHub();
		let router = new Router();
		registerAuthRoutes(router, {
			config: CONFIG,
			storage: new MemoryStorage(),
			github,
		});
		let login = new URL("https://request-host.test/auth/github");
		login.searchParams.set(
			"return_to",
			"/documents/octocat/temporary/../score?view=plan#decision-1",
		);

		let start = await router.handle(new Request(login));
		let authorization = new URL(start!.headers.get("location")!);
		expect(authorization.searchParams.has("return_to")).toBe(false);
		expect(github.authorized?.redirectUri).toBe("https://chopin.test/auth/github/callback");
		let response = await complete(router, start!, "/documents/callback-override");

		expect(response.status).toBe(303);
		expect(response.headers.get("location"))
			.toBe("/documents/octocat/score?view=plan#decision-1");
	});

	it("authorizes a pairing machine with its own token pair, without a new browser session", async () => {
		let github = new FakeGitHub();
		let router = new Router();
		let auth = registerAuthRoutes(router, { config: CONFIG, storage: new MemoryStorage(), github });
		let completed: Array<{ pairing: string; userId: string; accessToken: string }> = [];
		auth.pairings.complete = async (pairing, userId, grant) => {
			completed.push({ pairing, userId, accessToken: grant.accessToken });
			return `/machines?pairing=${pairing}`;
		};
		let pairing = crypto.randomUUID();
		let start = await router.handle(
			new Request(`https://chopin.test/auth/github/connector?pairing=${pairing}`),
		);
		expect(start!.status).toBe(302);
		expect(github.authorized?.redirectUri).toBe("https://chopin.test/auth/github/callback");
		let response = await complete(router, start!);
		expect(response.status).toBe(303);
		expect(response.headers.get("location")).toBe(`/machines?pairing=${pairing}`);
		expect(completed).toEqual([{ pairing, userId: "U_octocat", accessToken: "ghu_route_secret" }]);
		expect(cookies(response).some(value => value.includes("chopin_session="))).toBe(false);

		let malformed = await router.handle(
			new Request("https://chopin.test/auth/github/connector?pairing=nope"),
		);
		expect(malformed!.status).toBe(400);
	});

	it("holds GitHub's authorization of pairing keys only for the account signed in here", async () => {
		let github = new FakeGitHub();
		let router = new Router();
		let auth = registerAuthRoutes(router, { config: CONFIG, storage: new MemoryStorage(), github });
		let held: Array<{ userId: string; accessToken: string }> = [];
		auth.pairings.authorized = (userId, _sessionId, grant) => {
			held.push({ userId, accessToken: grant.accessToken });
		};
		let session = pair(
			cookies(await callback(router)).find(value => value.startsWith("__Host-chopin_session="))!,
		);
		let authorize = async (cookie?: string) => {
			let start = (await router.handle(
				new Request("https://chopin.test/auth/github/connector?key"),
			))!;
			expect(start.status).toBe(302);
			let state = new URL(start.headers.get("location")!).searchParams.get("state")!;
			let back = new URL("https://chopin.test/auth/github/callback");
			back.searchParams.set("code", "code");
			back.searchParams.set("state", state);
			return (await router.handle(
				new Request(back, {
					headers: { cookie: [pair(cookies(start)[0]!), cookie].filter(Boolean).join("; ") },
				}),
			))!;
		};
		// Signed out, there is no account here to hold it for.
		expect((await authorize()).status).toBe(403);
		expect(held).toEqual([]);

		let response = await authorize(session);
		expect(response.status).toBe(303);
		expect(response.headers.get("location")).toBe("/machines?server");
		expect(held).toEqual([{ userId: "U_octocat", accessToken: "ghu_route_secret" }]);
		expect(cookies(response).some(value => value.includes("chopin_session="))).toBe(false);

		// GitHub signed in as someone else: refused, so no key carries another account's grant.
		github.exchange = async () => ({
			accessToken: "ghu_route_other",
			accessExpiresIn: 28_800,
			refreshToken: "ghr_route_other",
			refreshExpiresIn: 15_897_600,
		});
		github.user = async () => ({ id: "U_other", login: "other", avatarUrl: "" });
		let other = await authorize(session);
		expect(other.status).toBe(403);
		expect(await other.json()).toEqual({
			error: "GitHub authorized @other, but you are signed in to Chopin as @octocat.",
		});
		expect(held).toHaveLength(1);
	});

	it("ends GitHub's authorization of pairing keys with the sign-in that gave it", async () => {
		let now = Date.parse("2026-08-13T12:00:00.000Z");
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		let router = new Router();
		let auth = registerAuthRoutes(router, {
			config: { ...CONFIG, allowedOrganizations: new Set(["githubnext"]) },
			storage,
			github,
			clock: () => new Date(now),
		});
		github.membership = { state: "active", role: "member" };
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		registerExperimentRoutes(router, auth, {
			lease: () => lease,
			changed: () => {},
			context: async () => undefined,
		});
		let signIn = async () =>
			pair(
				cookies(await callback(router)).find(value => value.startsWith("__Host-chopin_session="))!,
			);
		let authorize = async (cookie: string) => {
			let start = (await router.handle(
				new Request("https://chopin.test/auth/github/connector?key"),
			))!;
			let state = new URL(start.headers.get("location")!).searchParams.get("state")!;
			let back = new URL("https://chopin.test/auth/github/callback");
			back.searchParams.set("code", "code");
			back.searchParams.set("state", state);
			let response = (await router.handle(
				new Request(back, { headers: { cookie: `${pair(cookies(start)[0]!)}; ${cookie}` } }),
			))!;
			expect(response.headers.get("location")).toBe("/machines?server");
		};
		let mint = async (cookie: string) =>
			(await router.handle(
				new Request("https://chopin.test/api/connector/pairing-keys", {
					method: "POST",
					headers: { origin: CONFIG.origin, cookie, "content-type": "application/json" },
					body: "{}",
				}),
			))!.json();
		let redeem = async (key: string) =>
			(await router.handle(
				new Request("https://chopin.test/api/connector/pairings", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						[CONNECTOR_PROTOCOL_HEADER]: "3",
					},
					body: JSON.stringify({ label: "Laptop", key }),
				}),
			))!.json();
		let signOut = (cookie: string) =>
			router.handle(
				new Request("https://chopin.test/auth/logout", {
					method: "POST",
					headers: { origin: CONFIG.origin, cookie },
				}),
			);
		let again = { authorize: "/auth/github/connector?key" };

		// Signing out ends the authorization and the key it made: the next sign-in authorizes anew.
		let first = await signIn();
		await authorize(first);
		let { key } = await mint(first);
		expect(key).toMatch(/^chopin_k_/);
		await signOut(first);
		let second = await signIn();
		expect(await mint(second)).toEqual(again);
		expect(await redeem(key)).toEqual({ error: "pairing-key-invalid" });

		// Another sign-in of the same account can't use it either.
		await authorize(second);
		let third = await signIn();
		expect(await mint(third)).toEqual(again);

		// Held no longer than a key minted near its end needs: fifteen minutes to mint, then gone.
		expect((await mint(second)).key).toMatch(/^chopin_k_/);
		now += 15 * 60_000 + 1;
		expect(await mint(second)).toEqual(again);

		// An account that leaves the allowed organizations can't spend a key it minted before.
		await authorize(second);
		let minted = await mint(second);
		github.membership = undefined;
		now += 31_000;
		expect(await redeem(minted.key)).toEqual({ error: "pairing-account-forbidden" });
		expect(await redeem(minted.key)).toEqual({ error: "pairing-key-invalid" });
	});

	it("falls back to the product root for unsafe, empty, or duplicate return paths", async () => {
		let router = new Router();
		registerAuthRoutes(router, {
			config: CONFIG,
			storage: new MemoryStorage(),
			github: new FakeGitHub(),
		});
		let invalid = [
			"",
			"documents/octocat/score",
			"//evil.test/documents/octocat/score",
			"/%2e//evil.test/documents/octocat/score",
			"/\\evil.test/documents/octocat/score",
			"/documents/octocat/\u0000score",
			"https://chopin.test/documents/octocat/score",
			"https://evil.test/documents/octocat/score",
			"/api",
			"/api/session",
			"/auth",
			"/auth/github",
			"/ws",
			"/ws/connect",
			"/mcp",
			"/mcp/tools",
			`/${"a".repeat(2_048)}`,
		];

		for (let value of invalid) {
			let login = new URL("https://chopin.test/auth/github");
			login.searchParams.set("return_to", value);
			let start = await router.handle(new Request(login));
			let response = await complete(router, start!);
			expect(response.headers.get("location")).toBe("/");
		}

		let duplicate = new URL("https://chopin.test/auth/github");
		duplicate.searchParams.append("return_to", "/documents/first");
		duplicate.searchParams.append("return_to", "/documents/second");
		let start = await router.handle(new Request(duplicate));
		let response = await complete(router, start!);
		expect(response.headers.get("location")).toBe("/");
	});

	it("accepts a return path at the 2048 character limit", async () => {
		let router = new Router();
		registerAuthRoutes(router, {
			config: CONFIG,
			storage: new MemoryStorage(),
			github: new FakeGitHub(),
		});
		let returnPath = `/${"a".repeat(2_047)}`;
		let login = new URL("https://chopin.test/auth/github");
		login.searchParams.set("return_to", returnPath);

		let start = await router.handle(new Request(login));
		let response = await complete(router, start!);
		expect(response.headers.get("location")).toBe(returnPath);
	});

	it("rejects missing or mismatched OAuth state", async () => {
		let router = new Router();
		registerAuthRoutes(router, {
			config: CONFIG,
			storage: new MemoryStorage(),
			github: new FakeGitHub(),
		});

		let missing = await router.handle(
			new Request(
				"https://chopin.test/auth/github/callback?code=code&state=wrong",
			),
		);
		expect(missing!.status).toBe(400);
		expect(await missing!.json()).toEqual({ error: "OAuth state is missing or invalid" });
		expect(cookies(missing!)[0]).toContain("Max-Age=0");
	});

	it("admits the union of explicit users and active organization members", async () => {
		let explicitGitHub = new FakeGitHub();
		explicitGitHub.membershipFailure = new GitHubError("must not be queried", 500);
		let explicitRouter = new Router();
		registerAuthRoutes(explicitRouter, {
			config: {
				...CONFIG,
				allowedUsers: new Set(["octocat"]),
				allowedOrganizations: new Set(["githubnext"]),
			},
			storage: new MemoryStorage(),
			github: explicitGitHub,
		});
		expect((await callback(explicitRouter)).status).toBe(303);
		expect(explicitGitHub.membershipCalls).toEqual([]);

		let memberGitHub = new FakeGitHub();
		memberGitHub.membership = { state: "active", role: "member" };
		let memberRouter = new Router();
		registerAuthRoutes(memberRouter, {
			config: { ...CONFIG, allowedOrganizations: new Set(["githubnext"]) },
			storage: new MemoryStorage(),
			github: memberGitHub,
		});
		expect((await callback(memberRouter)).status).toBe(303);
		expect(memberGitHub.membershipCalls).toEqual(["githubnext"]);
	});

	it("refuses unlisted OAuth identities before persisting a user or session", async () => {
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		let router = new Router();
		registerAuthRoutes(router, {
			config: { ...CONFIG, allowedOrganizations: new Set(["githubnext"]) },
			storage,
			github,
		});

		let denied = await callback(router);
		expect(denied.status).toBe(403);
		expect(await denied.json()).toEqual({
			error: "GitHub account is not allowed to use this Chopin instance",
		});
		expect(await storage.users.get("U_octocat")).toBeUndefined();
		expect(cookies(denied)).toHaveLength(1);
		expect(cookies(denied)[0]).toContain("Max-Age=0");
	});

	it("fails closed without persisting identity when organization verification is unavailable", async () => {
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		github.membershipFailure = new GitHubError("App permission is missing", 403);
		let router = new Router();
		registerAuthRoutes(router, {
			config: { ...CONFIG, allowedOrganizations: new Set(["githubnext"]) },
			storage,
			github,
		});

		let unavailable = await callback(router);
		expect(unavailable.status).toBe(503);
		expect(await storage.users.get("U_octocat")).toBeUndefined();
	});

	it("revokes an active browser session after organization membership is removed", async () => {
		let now = new Date("2026-08-13T12:00:00.000Z");
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		github.membership = { state: "active", role: "member" };
		let revoked: string[] = [];
		let router = new Router();
		registerAuthRoutes(router, {
			config: { ...CONFIG, allowedOrganizations: new Set(["githubnext"]) },
			storage,
			github,
			clock: () => now,
			onSessionRevoked: async id => {
				revoked.push(id);
			},
		});

		let signedIn = await callback(router);
		let sessionCookie = pair(
			cookies(signedIn).find(value => value.startsWith("__Host-chopin_session="))!,
		);
		let sessionId = sessionCookie.slice(sessionCookie.indexOf("=") + 1).split(".")[0]!;
		github.membership = undefined;
		now = new Date(now.getTime() + 30_000);
		let session = await router.handle(
			new Request("https://chopin.test/api/session", {
				headers: { cookie: sessionCookie },
			}),
		);

		expect(await session!.json()).toEqual({ user: null, agent: true });
		expect(await storage.sessions.get(sessionId, now)).toBeUndefined();
		expect(revoked).toEqual([sessionId]);
	});

	it("signs in an allowed team's member, and signs them out within 30 seconds of leaving it", async () => {
		let now = new Date("2026-08-13T12:00:00.000Z");
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		github.membershipFailure = new GitHubError("must not be queried", 500);
		github.team = { state: "active", role: "member" };
		let revoked: string[] = [];
		let router = new Router();
		registerAuthRoutes(router, {
			config: { ...CONFIG, allowedTeams: [{ organization: "octo-org", slug: "core" }] },
			storage,
			github,
			...await teamReader(storage),
			clock: () => now,
			onSessionRevoked: async id => {
				revoked.push(id);
			},
		});

		let signedIn = await callback(router);
		expect(signedIn.status).toBe(303);
		expect(github.teamCalls).toEqual(["1001/2001/octocat"]);
		expect(github.membershipCalls).toEqual([]);
		let sessionCookie = pair(
			cookies(signedIn).find(value => value.startsWith("__Host-chopin_session="))!,
		);
		let sessionId = sessionCookie.slice(sessionCookie.indexOf("=") + 1).split(".")[0]!;
		let session = () =>
			router.handle(
				new Request("https://chopin.test/api/session", { headers: { cookie: sessionCookie } }),
			);

		let left = now.getTime();
		github.team = undefined;
		now = new Date(left + 29_999);
		expect((await (await session())!.json()).user).toMatchObject({ login: "octocat" });
		now = new Date(left + 30_000);
		expect(await (await session())!.json()).toEqual({ user: null, agent: true });
		expect(await storage.sessions.get(sessionId, now)).toBeUndefined();
		expect(revoked).toEqual([sessionId]);
	});

	it("refuses a pending team member, and answers 503 when only a failed team lookup could admit", async () => {
		let github = new FakeGitHub();
		github.team = { state: "pending", role: "member" };
		let storage = new MemoryStorage();
		let router = new Router();
		let config = { ...CONFIG, allowedTeams: [{ organization: "octo-org", slug: "core" }] };
		let reader = await teamReader(storage);
		registerAuthRoutes(router, { config, storage, github, ...reader });
		expect((await callback(router)).status).toBe(403);

		let failing = new FakeGitHub();
		failing.teamFailure = new GitHubError("GitHub API rejected the request", 403);
		let unavailableRouter = new Router();
		registerAuthRoutes(unavailableRouter, { config, storage, github: failing, ...reader });
		expect((await callback(unavailableRouter)).status).toBe(503);
		expect(await storage.users.get("U_octocat")).toBeUndefined();
	});

	it("uses the configured public origin behind a reverse proxy", async () => {
		let config = { ...CONFIG, origin: "https://sample-vm.exe.xyz" };
		let github = new FakeGitHub();
		let router = new Router();
		registerAuthRoutes(router, { config, storage: new MemoryStorage(), github });
		let forwarded = {
			"x-forwarded-host": "evil.test",
			"x-forwarded-proto": "http",
		};

		let start = await router.handle(
			new Request("http://127.0.0.1:8787/auth/github", { headers: forwarded }),
		);
		expect(github.authorized).toMatchObject({
			clientId: "client-id",
			redirectUri: "https://sample-vm.exe.xyz/auth/github/callback",
		});
		let stateCookie = cookies(start!)[0]!;
		expect(stateCookie).toStartWith("__Host-chopin_oauth_state=");
		expect(stateCookie).toContain("; Secure");
		let state = new URL(start!.headers.get("location")!).searchParams.get("state");

		let callback = await router.handle(
			new Request(
				`http://127.0.0.1:8787/auth/github/callback?code=oauth-code&state=${state}`,
				{ headers: { ...forwarded, cookie: pair(stateCookie) } },
			),
		);
		expect(callback!.status).toBe(303);
		expect(github.exchanged).toMatchObject({
			clientId: "client-id",
			clientSecret: "client-secret",
			redirectUri: "https://sample-vm.exe.xyz/auth/github/callback",
			code: "oauth-code",
		});
	});

	it("revokes the local session when GitHub rejects its token", async () => {
		let now = new Date("2026-08-13T12:00:00.000Z");
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		let router = new Router();
		registerAuthRoutes(router, { config: CONFIG, storage, github, clock: () => now });
		let start = await router.handle(new Request("https://chopin.test/auth/github"));
		let authorization = new URL(start!.headers.get("location")!);
		let stateCookie = pair(cookies(start!)[0]!);
		let callback = await router.handle(
			new Request(
				`https://chopin.test/auth/github/callback?code=code&state=${
					authorization.searchParams.get("state")
				}`,
				{ headers: { cookie: stateCookie } },
			),
		);
		let sessionCookie = pair(
			cookies(callback!).find(value => value.startsWith("__Host-chopin_session="))!,
		);
		let sessionId = sessionCookie.slice(sessionCookie.indexOf("=") + 1).split(".")[0]!;

		github.denyRepositories = true;
		let denied = await router.handle(
			new Request("https://chopin.test/api/github/installations", {
				headers: { cookie: sessionCookie },
			}),
		);
		expect(denied!.status).toBe(401);
		expect(cookies(denied!)[0]).toContain("Max-Age=0");
		expect(await storage.sessions.get(sessionId, now)).toBeUndefined();
	});
});
