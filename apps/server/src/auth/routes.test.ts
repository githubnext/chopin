import { describe, expect, it, spyOn } from "bun:test";

import { CredentialSealer } from "./sealing";
import type { CredentialVault } from "./sealing";
import { keyVaultKeyId } from "../azure/key-vault";
import { Router } from "../http/router";
import { GitHubError, GitHubTokenError } from "../github/client";
import type { StorageAdapter } from "../storage/port";
import { MemoryStorage } from "../storage/memory/adapter";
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

	refuseRefresh = false;

	async refresh(_input: Parameters<GitHub["refresh"]>[0]): Promise<GitHubTokenGrant> {
		if (this.refuseRefresh) {
			throw new GitHubTokenError("GitHub rejected the token refresh", 401, true);
		}
		return this.grant("ghu_route_refreshed", "ghr_route_refreshed");
	}

	revokedTokens: Array<Parameters<NonNullable<GitHub["revokeToken"]>>[0]> = [];

	async revokeToken(input: Parameters<NonNullable<GitHub["revokeToken"]>>[0]): Promise<void> {
		this.revokedTokens.push(input);
	}

	checkedTokens: Array<Parameters<NonNullable<GitHub["checkToken"]>>[0]> = [];

	async checkToken(input: Parameters<NonNullable<GitHub["checkToken"]>>[0]): Promise<boolean> {
		this.checkedTokens.push(input);
		return true;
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

/** A GitHub user token pair named for the browser it was given to. */
function tokens(name: string): GitHubTokenGrant {
	return {
		accessToken: `ghu_${name}`,
		accessExpiresIn: 28_800,
		refreshToken: `ghr_${name}`,
		refreshExpiresIn: 15_897_600,
	};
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
	it("answers a browser whose sign-in Key Vault can't open now with 503, and the same sign-in works again once it can", async () => {
		let storage = new MemoryStorage();
		let up = { now: true };
		let kept = new Map<string, Uint8Array>();
		let key: CredentialVault["key"] = {
			id: keyVaultKeyId(
				"https://chopin.vault.azure.net/keys/credentials",
				"CREDENTIAL_KEY_VAULT_KEY",
			),
			wrap: async (_algorithm, dataKey) => {
				let handle = crypto.getRandomValues(new Uint8Array(256));
				kept.set(Buffer.from(handle).toString("hex"), dataKey.slice());
				return {
					keyId: "https://chopin.vault.azure.net/keys/credentials/0123456789abcdef0123456789abcdef",
					value: handle,
				};
			},
			unwrap: async (_algorithm, wrapped, keyId) => {
				if (!up.now) throw new Error("Key Vault refused");
				return { keyId, value: kept.get(Buffer.from(wrapped).toString("hex"))!.slice() };
			},
		};
		let config = { ...CONFIG, credentialVault: { key, seal: "key-vault" as const } };
		/** A server process on the same database. */
		let process = () => {
			let router = new Router();
			registerAuthRoutes(router, { config, storage, github: new FakeGitHub() });
			return router;
		};
		let signedIn = await callback(process());
		let cookie = pair(cookies(signedIn).find(value => value.includes("chopin_session"))!);
		let session = (router: Router) =>
			router.handle(new Request("https://chopin.test/api/session", { headers: { cookie } }));
		up.now = false;
		let down = (await session(process()))!;
		expect(down.status).toBe(503);
		expect(down.headers.get("retry-after")).toBe("5");
		expect(await down.json()).toEqual({
			error: "Chopin can't open stored sign-ins now. Try again in a moment.",
		});
		up.now = true;
		let back = (await session(process()))!;
		expect(((await back.json()) as { user: { id: string } | null }).user?.id).toBeDefined();
	});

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

	it("refuses a sign-in whose authorization GitHub ended while it was exchanged, and the next one ends the refusal", async () => {
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		let now = new Date("2026-09-01T09:00:00.000Z");
		let signedIn: string[] = [];
		let router = new Router();
		registerAuthRoutes(router, {
			config: CONFIG,
			storage,
			github,
			clock: () => now,
			onSignedIn: userId => signedIn.push(userId),
		});
		expect((await callback(router)).status).toBe(303);
		let exchange = github.exchange.bind(github);
		github.exchange = async input => {
			now = new Date("2026-09-01T09:00:01.000Z");
			// GitHub's word that they revoked the App reaches Chopin meanwhile.
			await storage.githubRefusals.refuse("U_octocat", now, now);
			now = new Date("2026-09-01T09:00:02.000Z");
			return exchange(input);
		};
		let refused = await callback(router);
		expect(refused.status).toBe(409);
		expect(await refused.text()).toContain("Sign in again");
		expect(cookies(refused).some(cookie => cookie.startsWith("__Host-chopin_session="))).toBe(
			false,
		);
		expect(signedIn).toHaveLength(1);
		expect(await storage.githubRefusals.refusedAt("U_octocat")).toEqual(
			new Date("2026-09-01T09:00:01.000Z"),
		);
		github.exchange = exchange;
		now = new Date("2026-09-01T09:00:03.000Z");
		expect((await callback(router)).status).toBe(303);
		expect(await storage.githubRefusals.refusedAt("U_octocat")).toBeUndefined();
		expect(signedIn).toHaveLength(2);
	});

	it("refuses an older sign-in GitHub's refusal caught mid-exchange even after a newer one lifted the refusal", async () => {
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		let now = new Date("2026-09-01T09:00:00.000Z");
		let signedIn: string[] = [];
		let router = new Router();
		registerAuthRoutes(router, {
			config: CONFIG,
			storage,
			github,
			clock: () => now,
			onSignedIn: userId => signedIn.push(userId),
		});
		expect((await callback(router)).status).toBe(303);
		let exchange = github.exchange.bind(github);
		let newer: Response | undefined;
		github.exchange = async input => {
			// GitHub's word that they revoked the App reaches Chopin while this code is exchanged...
			now = new Date("2026-09-01T09:00:01.000Z");
			await storage.githubRefusals.refuse("U_octocat", now, now);
			// ...and they authorize it again and finish a newer sign-in first, lifting the refusal.
			github.exchange = exchange;
			now = new Date("2026-09-01T09:00:02.000Z");
			newer = await callback(router);
			return exchange(input);
		};
		let older = await callback(router);
		expect(newer?.status).toBe(303);
		expect(await storage.githubRefusals.refusedAt("U_octocat")).toBeUndefined();
		expect(older.status).toBe(409);
		expect(cookies(older).some(cookie => cookie.startsWith("__Host-chopin_session="))).toBe(false);
		expect(signedIn).toHaveLength(2);
	});

	it("refuses a sign-in whose code began to be exchanged in the same millisecond GitHub's refusal was recorded", async () => {
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		let now = new Date("2026-09-01T09:00:00.000Z");
		let router = new Router();
		registerAuthRoutes(router, { config: CONFIG, storage, github, clock: () => now });
		expect((await callback(router)).status).toBe(303);
		now = new Date("2026-09-01T09:00:01.000Z");
		await storage.githubRefusals.refuse("U_octocat", now, now);
		// The exchange begins at the refusal's very time: which came first can't be told.
		expect((await callback(router)).status).toBe(409);
		now = new Date("2026-09-01T09:00:01.001Z");
		expect((await callback(router)).status).toBe(303);
	});

	it("refuses a sign-in whose authorization GitHub ended while it was exchanged, though this process's clock stepped back a minute meanwhile", async () => {
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		let now = new Date("2026-09-01T09:00:00.000Z");
		// The database's clock, which every process reads alike, keeps time as this one's steps back.
		let db = new Date("2026-09-01T09:00:00.000Z");
		let adapter: StorageAdapter = storage;
		adapter.now = async () => db;
		let router = new Router();
		let auth = registerAuthRoutes(router, { config: CONFIG, storage, github, clock: () => now });
		expect((await callback(router)).status).toBe(303);
		let first = (await auth.sessions.forUser("U_octocat"))!;
		let exchange = github.exchange.bind(github);
		github.exchange = async input => {
			// As the code is exchanged, this process's clock steps back a minute while 20 seconds pass,
			// and GitHub refuses the first sign-in's refresh token: they revoked the App.
			now = new Date("2026-09-01T08:59:20.000Z");
			db = new Date("2026-09-01T09:00:20.000Z");
			github.refuseRefresh = true;
			await auth.sessions.use(first, async () => {
				throw new GitHubError("Bad credentials", 401);
			}).catch(() => undefined);
			return exchange(input);
		};
		let refused = await callback(router);
		expect(refused.status).toBe(409);
		expect(await storage.githubRefusals.refusedAt("U_octocat")).toEqual(
			new Date("2026-09-01T09:00:20.000Z"),
		);
	});

	it("keeps pending a refusal GitHub couldn't confirm while a sign-in was exchanged, though this process's clock stepped back a minute meanwhile", async () => {
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		let now = new Date("2026-09-01T09:00:00.000Z");
		// The database's clock, which every process reads alike, keeps time as this one's steps back.
		let db = new Date("2026-09-01T09:00:00.000Z");
		let adapter: StorageAdapter = storage;
		adapter.now = async () => db;
		let router = new Router();
		let auth = registerAuthRoutes(router, { config: CONFIG, storage, github, clock: () => now });
		expect((await callback(router)).status).toBe(303);
		expect((await callback(router)).status).toBe(303);
		let one = (await auth.sessions.forUser("U_octocat"))!;
		let exchange = github.exchange.bind(github);
		github.exchange = async input => {
			// As the code is exchanged, this process's clock steps back a minute while 20 seconds pass.
			// GitHub refuses one sign-in's refresh token and can't say whether it takes the other's.
			now = new Date("2026-09-01T08:59:20.000Z");
			db = new Date("2026-09-01T09:00:20.000Z");
			github.refuseRefresh = true;
			github.checkToken = async () => {
				throw new GitHubError("GitHub's token check is unavailable");
			};
			await auth.sessions.use(one, async () => {
				throw new GitHubError("Bad credentials", 401);
			}).catch(() => undefined);
			return exchange(input);
		};
		expect((await callback(router)).status).toBe(303);
		// Asked after the exchange began: this sign-in doesn't answer it.
		expect(await storage.githubRefusals.pending("U_octocat")).toEqual({
			since: new Date("2026-09-01T09:00:20.000Z"),
			cause: "github-unanswered",
		});
	});

	it("asks a browser to sign in again whose sign-in was kept from before refusals were ordered on one clock, and GitHub refused its person since", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-09-01T09:00:00.000Z");
		// An earlier release signs octocat in, keeping their sign-in without saying which clock its
		// times are on.
		let prepare = CredentialSealer.prototype.prepare;
		let sealing = spyOn(CredentialSealer.prototype, "prepare").mockImplementation(
			async function(this: CredentialSealer) {
				let prepared = await prepare.call(this);
				return {
					...prepared,
					seal: (aad, value) => {
						let { clock: _clock, ...earlier } = value as Record<string, unknown>;
						return prepared.seal(aad, earlier);
					},
				};
			},
		);
		let cookie: string;
		try {
			let router = new Router();
			registerAuthRoutes(router, {
				config: CONFIG,
				storage,
				github: new FakeGitHub(),
				clock: () => now,
			});
			let signedIn = await callback(router);
			expect(signedIn.status).toBe(303);
			cookie = pair(cookies(signedIn).find(value => value.startsWith("__Host-chopin_session="))!);
		} finally {
			sealing.mockRestore();
		}
		// GitHub refuses them, and they sign in again in another browser.
		now = new Date(now.getTime() + 60_000);
		expect(await storage.githubRefusals.refuse("U_octocat", now, now)).toBe(true);
		now = new Date(now.getTime() + 60_000);
		await storage.githubRefusals.signedIn("U_octocat", now);
		// The next process doesn't take the earlier sign-in back, and says why.
		let next = new Router();
		registerAuthRoutes(next, {
			config: CONFIG,
			storage,
			github: new FakeGitHub(),
			clock: () => now,
		});
		let session = await next.handle(
			new Request("https://chopin.test/api/session", { headers: { cookie } }),
		);
		expect(await session!.json()).toMatchObject({ user: null, signInAgain: "refused-since" });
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

	it("keeps logins from before APP_ORIGIN moved when the old origin is listed", async () => {
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		let router = new Router();
		registerAuthRoutes(router, { config: CONFIG, storage, github });
		let cookie = pair(
			cookies(await callback(router)).find(value => value.startsWith("__Host-chopin_session="))!,
		);
		let restart = async (config: AuthConfig) => {
			let restarted = new Router();
			registerAuthRoutes(restarted, { config, storage, github });
			let response = (await restarted.handle(
				new Request(`${config.origin}/api/session`, { headers: { cookie } }),
			))!;
			return ((await response.json()) as { user: { login: string } | null }).user?.login;
		};
		let moved = { ...CONFIG, origin: "https://chopin.example.com" };
		expect(await restart({ ...moved, previousOrigins: ["https://old.example.com"] }))
			.toBeUndefined();
		expect(await restart({ ...moved, previousOrigins: [CONFIG.origin] })).toBe("octocat");
		expect(await restart(moved)).toBe("octocat");
	});

	it("signs in, reports the session, lists repositories and logs out", async () => {
		let now = new Date("2026-08-13T12:00:00.000Z");
		let storage = new MemoryStorage();
		let github = new FakeGitHub();
		let router = new Router();
		let revoked: string[] = [];
		// How many more times this process finds it holds the writer lease.
		let held = Infinity;
		let auth = registerAuthRoutes(router, {
			config: CONFIG,
			storage,
			github,
			clock: () => now,
			writer: () => held-- > 0,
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
		expect(stored).toEqual(expect.objectContaining({
			id: sessionId,
			userId: "U_octocat",
			expiresAt: new Date("2026-09-12T12:00:00.000Z"),
			createdAt: now,
		}));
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
		// A process past its writer lease can't make a sign-out last: the browser keeps its cookie,
		// whether the lease ran out before the sign-out or while it ran.
		for (let checks of [0, 1]) {
			held = checks;
			let unavailable = await router.handle(
				new Request("https://chopin.test/auth/logout", {
					method: "POST",
					headers: { cookie: sessionCookie, origin: "https://chopin.test" },
				}),
			);
			expect(unavailable!.status).toBe(503);
			expect(unavailable!.headers.get("retry-after")).toBe("1");
			expect(cookies(unavailable!)).toEqual([]);
			expect(revoked).toEqual([]);
		}
		held = Infinity;
		let logout = await router.handle(
			new Request("https://chopin.test/auth/logout", {
				method: "POST",
				headers: { cookie: sessionCookie, origin: "https://chopin.test" },
			}),
		);
		expect(logout!.status).toBe(204);
		expect(revoked).toEqual([sessionId]);
		expect(cookies(logout!)[0]).toContain("Max-Age=0");
		// Its token is revoked at GitHub too, with the App's own credentials.
		await auth.sessions.revocations();
		expect(github.revokedTokens).toEqual([{
			clientId: CONFIG.clientId,
			clientSecret: "client-secret",
			accessToken: "ghu_route_secret",
		}]);
		let gone = await router.handle(
			new Request("https://chopin.test/api/session", {
				headers: { cookie: sessionCookie },
			}),
		);
		expect(await gone!.json()).toEqual({ user: null, agent: true });
	});

	it("signs every sign-in of the person out at once with everywhere=1, and asks for a sign-in first", async () => {
		let router = new Router();
		let storage = new MemoryStorage();
		let ended: Array<[string, string | undefined]> = [];
		let auth = registerAuthRoutes(router, {
			config: CONFIG,
			storage,
			github: new FakeGitHub(),
			onSessionRevoked: async (id, end) => {
				ended.push([id, end?.because]);
			},
		});
		await storage.users.put({ id: "U_octocat", login: "octocat", avatarUrl: "", now: new Date() });
		let grant = {
			accessToken: "ghu_everywhere",
			accessExpiresIn: 28_800,
			refreshToken: "ghr_everywhere",
			refreshExpiresIn: 86_400,
		};
		let browser = await auth.sessions.issue("U_octocat", grant);
		let laptop = await auth.sessions.issue("U_octocat", grant);
		let everywhere = (cookie?: string) =>
			router.handle(
				new Request("https://chopin.test/auth/logout?everywhere=1", {
					method: "POST",
					headers: {
						origin: "https://chopin.test",
						...(cookie ? { cookie: cookie.split(";", 1)[0]! } : {}),
					},
				}),
			);
		let anonymous = await everywhere();
		expect(anonymous!.status).toBe(401);
		expect(await anonymous!.json()).toEqual({ error: "sign in to sign out everywhere" });
		let done = await everywhere(browser.cookie);
		expect(done!.status).toBe(204);
		expect(cookies(done!)[0]).toContain("Max-Age=0");
		expect(ended.toSorted()).toEqual(
			[[browser.id, "everywhere"], [laptop.id, "everywhere"]].toSorted() as typeof ended,
		);
		for (let id of [browser.id, laptop.id]) {
			expect(await storage.sessions.get(id, new Date())).toBeUndefined();
		}
		expect(await auth.sessions.forUser("U_octocat")).toBeUndefined();
	});

	it("signs nobody out everywhere when the browser's account isn't the one that confirmed it", async () => {
		let router = new Router();
		let storage = new MemoryStorage();
		let ended: string[] = [];
		let github = new FakeGitHub();
		github.user = async token =>
			token === "ghu_hubot"
				? { id: "U_hubot", login: "hubot", avatarUrl: "" }
				: { id: "U_octocat", login: "octocat", avatarUrl: "" };
		let auth = registerAuthRoutes(router, {
			config: CONFIG,
			storage,
			github,
			onSessionRevoked: async id => {
				ended.push(id);
			},
		});
		let now = new Date();
		await storage.users.put({ id: "U_octocat", login: "octocat", avatarUrl: "", now });
		await storage.users.put({ id: "U_hubot", login: "hubot", avatarUrl: "", now });
		let grant = (who: string) => ({
			accessToken: `ghu_${who}`,
			accessExpiresIn: 28_800,
			refreshToken: `ghr_${who}`,
			refreshExpiresIn: 86_400,
		});
		// Octocat confirmed in one tab; another tab signed this browser in as hubot meanwhile.
		let octocat = await auth.sessions.issue("U_octocat", grant("octocat"));
		let hubot = await auth.sessions.issue("U_hubot", grant("hubot"));
		let everywhere = (cookie: string, as: string) =>
			router.handle(
				new Request(`https://chopin.test/auth/logout?everywhere=1&as=${as}`, {
					method: "POST",
					headers: { origin: "https://chopin.test", cookie: cookie.split(";", 1)[0]! },
				}),
			);
		let refused = await everywhere(hubot.cookie, "U_octocat");
		expect(refused!.status).toBe(409);
		expect(await refused!.json()).toEqual({
			error: "this browser is signed in to another account now, so nobody was signed out",
		});
		expect(refused!.headers.get("set-cookie")).toBeNull();
		expect(ended).toEqual([]);
		for (let id of [octocat.id, hubot.id]) {
			expect(await storage.sessions.get(id, new Date())).toBeDefined();
		}
		// The account that confirmed it is the browser's: its sign-ins end, and only its.
		let done = await everywhere(octocat.cookie, "U_octocat");
		expect(done!.status).toBe(204);
		expect(ended).toEqual([octocat.id]);
		expect(await storage.sessions.get(hubot.id, new Date())).toBeDefined();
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

	/**
	 * A member of an allowed organization, signed in, on a wall clock and a monotonic clock the test
	 * moves; `user` is who the session says is signed in.
	 */
	async function memberSignedIn() {
		let clocks = { wall: Date.parse("2026-08-13T12:00:00.000Z"), monotonic: 0 };
		let github = new FakeGitHub();
		github.membership = { state: "active", role: "member" };
		let router = new Router();
		registerAuthRoutes(router, {
			config: { ...CONFIG, allowedOrganizations: new Set(["githubnext"]) },
			storage: new MemoryStorage(),
			github,
			clock: () => new Date(clocks.wall),
			monotonic: () => clocks.monotonic,
		});
		let signedIn = await callback(router);
		let cookie = pair(
			cookies(signedIn).find(value => value.startsWith("__Host-chopin_session="))!,
		);
		let user = async () =>
			(await (await router.handle(
				new Request("https://chopin.test/api/session", { headers: { cookie } }),
			))!.json()).user;
		return { clocks, github, user };
	}

	it("relies on a sign-in's admission for no more than 30 seconds when the wall clock is set back an hour", async () => {
		let { clocks, github, user } = await memberSignedIn();
		github.membership = undefined;
		clocks.wall -= 60 * 60_000;
		clocks.monotonic += 29_999;
		expect(await user()).toMatchObject({ login: "octocat" });
		clocks.monotonic += 1;
		expect(await user()).toBeNull();
	});

	it("relies on a sign-in's admission for no more than 30 seconds across a suspend, which only the wall clock counts", async () => {
		let { clocks, github, user } = await memberSignedIn();
		github.membership = undefined;
		clocks.wall += 29_999;
		expect(await user()).toMatchObject({ login: "octocat" });
		clocks.wall += 1;
		expect(await user()).toBeNull();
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

	it("asks GitHub, with the App's own credentials, whether a person's authorization stands before a refused refresh token ends every sign-in of theirs", async () => {
		let now = new Date("2026-08-13T12:00:00.000Z");
		let storage = new MemoryStorage();
		await storage.users.put({ id: "U_octocat", login: "octocat", avatarUrl: "", now });
		let github = new FakeGitHub();
		let auth = registerAuthRoutes(new Router(), {
			config: CONFIG,
			storage,
			github,
			clock: () => now,
		});
		let laptop = await auth.sessions.issue("U_octocat", tokens("laptop"));
		now = new Date(now.getTime() + 60 * 60_000);
		let phone = await auth.sessions.issue("U_octocat", tokens("phone"));
		github.refuseRefresh = true;
		now = new Date(now.getTime() + 7 * 60 * 60_000 - 60_000);
		expect(await auth.sessions.resolve(laptop.id)).toBeUndefined();
		expect(github.checkedTokens).toEqual([{
			clientId: CONFIG.clientId,
			clientSecret: "client-secret",
			accessToken: "ghu_phone",
		}]);
		expect(await storage.githubRefusals.refusedAt("U_octocat")).toBeUndefined();
		expect(await auth.sessions.resolve(phone.id)).toBeDefined();
	});
});
