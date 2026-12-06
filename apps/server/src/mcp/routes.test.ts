import { Machines } from "../auth/machines";
import { describe, expect, it } from "bun:test";

import { Sessions } from "../auth/session";
import { Admission } from "../auth/admission";
import { Router } from "../http/router";
import { GitHubError } from "../github/client";
import { MemoryStorage } from "../storage/memory/adapter";
import { conflict, StorageUnreachable } from "../storage/errors";
import { registerMcpRoutes } from "./routes";

import type { HostedAuth } from "../auth/routes";
import type {
	GitHub,
	GitHubTokenGrant,
	GitHubUser,
	InstallationPage,
	Repository,
	RepositoryPage,
} from "../github/client";

class GitHubBoundary implements GitHub {
	failure: Error | undefined;
	membership: { state: "active" | "pending"; role: "member" } | undefined;
	membershipFailure: GitHubError | undefined;
	repositoryFailure: GitHubError | undefined;
	/** Every token Chopin asked GitHub whose it is. */
	asked: string[] = [];

	authorize(): string {
		return "";
	}

	async exchange(): Promise<GitHubTokenGrant> {
		return grant("access-token");
	}

	async refresh(): Promise<GitHubTokenGrant> {
		return grant("refreshed-access-token");
	}

	async user(token: string): Promise<GitHubUser> {
		this.asked.push(token);
		if (this.failure) throw this.failure;
		return { id: "U_octocat", login: "octocat", avatarUrl: "" };
	}

	async organizationMembership() {
		if (this.membershipFailure) throw this.membershipFailure;
		return this.membership;
	}

	async teamMembership() {
		return undefined;
	}

	async repositories(): Promise<RepositoryPage> {
		return { repositories: [], nextPage: undefined };
	}

	async installations(): Promise<InstallationPage> {
		return { installations: [], nextPage: undefined };
	}

	async installationRepositories(): Promise<RepositoryPage> {
		return this.repositories();
	}

	async repository(_token: string, owner: string, name: string): Promise<Repository> {
		if (this.repositoryFailure) throw this.repositoryFailure;
		return {
			id: "R_score",
			owner,
			name,
			fullName: `${owner}/${name}`,
			private: true,
			url: `https://github.test/${owner}/${name}`,
			defaultBranch: "main",
			permissions: { pull: true, push: true, admin: false },
		};
	}

	async repositoryAccess(): Promise<Repository | undefined> {
		throw new Error("installation-gated access must not be used by MCP");
	}

	invalidate(): void {}
}

function grant(accessToken: string): GitHubTokenGrant {
	return {
		accessToken,
		accessExpiresIn: 28_800,
		refreshToken: "refresh-token",
		refreshExpiresIn: 15_897_600,
	};
}

function setup(
	overrides: Partial<HostedAuth["config"]> = {},
	storage: MemoryStorage = new MemoryStorage(),
) {
	let now = new Date("2026-08-17T12:00:00.000Z");
	let github = new GitHubBoundary();
	let key = new Uint8Array(32).fill(3);
	let config = {
		origin: "https://chopin.test",
		appSlug: "chopin-test",
		clientId: "client-id",
		clientSecret: "client-secret",
		encryptionKey: key,
		...overrides,
	};
	let auth: HostedAuth = {
		config,
		storage,
		github,
		admission: new Admission(config, github, () => now.getTime()),
		sessions: new Sessions(storage, true, () => now),
		clock: () => now,
		machines: new Machines(storage, () => new Date(), {}),
	};
	let router = new Router();
	registerMcpRoutes(router, auth);
	return { github, router };
}

/**
 * `storage`, which refuses every call at once while `refused.now`, as PostgreSQL's connections are
 * refused or reset while it fails over.
 */
function refusing(
	storage: MemoryStorage,
	failure: () => Error = () =>
		new StorageUnreachable(
			"PostgreSQL refused the connection",
			"connection refused",
			new Error("connect ECONNREFUSED"),
		),
): { storage: MemoryStorage; refused: { now: boolean } } {
	let refused = { now: false };
	let refuse = () => {
		throw failure();
	};
	let wrapped = new Proxy(storage, {
		get(target, property, receiver) {
			let value = Reflect.get(target, property, receiver);
			if (typeof value === "function") {
				return (...args: unknown[]) => refused.now ? refuse() : value.apply(target, args);
			}
			if (!value || typeof value !== "object") return value;
			return new Proxy(value, {
				get(store, name) {
					let member = Reflect.get(store, name);
					if (typeof member !== "function") return member;
					return (...args: unknown[]) => refused.now ? refuse() : member.apply(store, args);
				},
			});
		},
	});
	return { storage: wrapped, refused };
}

function request(method: string, init: RequestInit = {}): Request {
	let headers = new Headers({ authorization: "Bearer access-token", ...init.headers });
	return new Request("https://chopin.test/mcp", { method, ...init, headers });
}

function expectProtected(response: Response | undefined): void {
	expect(response?.headers.get("cache-control")).toBe("no-store");
	expect(response?.headers.get("x-content-type-options")).toBe("nosniff");
}

function listDocuments(): RequestInit {
	return {
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "list_documents", arguments: { repository: "octo-org/score" } },
		}),
	};
}

describe("the hosted MCP route", () => {
	it("passes originless POST and same-origin GET requests to authenticated MCP", async () => {
		let { router } = setup();
		let initialized = await router.handle(request("POST", {
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
		}));
		let stream = await router.handle(request("GET", {
			headers: { origin: "https://chopin.test", accept: "text/event-stream" },
		}));

		expect(initialized?.status).toBe(200);
		expectProtected(initialized);
		expect(await initialized?.json()).toMatchObject({
			jsonrpc: "2.0",
			id: 1,
			result: { serverInfo: { name: "chopin" } },
		});
		expect(stream?.status).toBe(200);
		expectProtected(stream);
		expect(stream?.headers.get("content-type")).toBe("text/event-stream");
	});

	it("rejects every supplied Origin except the configured one", async () => {
		let { router } = setup();
		for (let origin of ["https://attacker.test", ""]) {
			let response = await router.handle(request("POST", {
				headers: { "content-type": "application/json", origin },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
			}));

			expect(response?.status).toBe(403);
			expectProtected(response);
			expect(await response?.text()).toBe("origin is not allowed");
		}
	});

	it("also accepts an origin the deployment moved from", async () => {
		let { router } = setup({ previousOrigins: ["https://old.example.com"] });
		for (
			let [origin, status] of [["https://old.example.com", 200], [
				"https://other.example.com",
				403,
			]] as const
		) {
			let response = await router.handle(request("POST", {
				headers: { "content-type": "application/json", origin },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
			}));
			expect(response?.status).toBe(status);
		}
	});

	it("does not disclose hosted failures through MCP", async () => {
		let { github, router } = setup();
		github.failure = new Error("access-token foreign document: Private roadmap");
		let response = await router.handle(request("POST", {
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
		}));
		let text = await response?.text();

		expect(response?.status).toBe(500);
		expectProtected(response);
		expect(text).toBe("MCP request failed");
		expect(text).not.toContain("access-token");
		expect(text).not.toContain("Private roadmap");
	});

	it("answers 503 with Retry-After and a JSON-RPC error while storage refuses its connections, as in a failover", async () => {
		let { storage, refused } = refusing(new MemoryStorage());
		let { router } = setup({}, storage);
		refused.now = true;
		for (
			let body of [
				{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
				JSON.parse(listDocuments().body as string),
			]
		) {
			let response = await router.handle(request("POST", {
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}));
			expect(response?.status).toBe(503);
			expect(response?.headers.get("retry-after")).toBe("5");
			expect(response?.headers.get("content-type")).toContain("application/json");
			expectProtected(response);
			let answer = await response?.json();
			expect(answer).toMatchObject({
				jsonrpc: "2.0",
				id: null,
				error: { code: -32000, data: { retryAfterSeconds: 5 } },
			});
			expect(answer.error.message).toContain("couldn't complete this request");
			expect(answer.error.message).toContain("Send it again in a few seconds");
			expect(answer.error.message).toContain("part or all of its change");
			expect(JSON.stringify(answer)).not.toContain("ECONNREFUSED");
		}
	});

	it("still answers a storage failure other than unavailable 500, with nothing to send again", async () => {
		let { storage, refused } = refusing(new MemoryStorage(), () => conflict("revision changed"));
		let { router } = setup({}, storage);
		refused.now = true;
		let response = await router.handle(request("POST", listDocuments()));
		expect(response?.status).toBe(500);
		expect(response?.headers.get("retry-after")).toBeNull();
		expect(await response?.text()).toBe("MCP request failed");
		expectProtected(response);
	});

	it("distinguishes denied and temporarily unverifiable organization admission", async () => {
		let denied = setup({ allowedOrganizations: new Set(["githubnext"]) });
		let deniedResponse = await denied.router.handle(request("POST", {
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
		}));
		expect(deniedResponse?.status).toBe(403);
		expect(await deniedResponse?.text()).toBe("forbidden");
		expectProtected(deniedResponse);

		let unavailable = setup({ allowedOrganizations: new Set(["githubnext"]) });
		unavailable.github.membershipFailure = new GitHubError("permission missing", 403);
		let unavailableResponse = await unavailable.router.handle(request("POST", {
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
		}));
		expect(unavailableResponse?.status).toBe(503);
		expect(await unavailableResponse?.text()).toBe("GitHub access is temporarily unavailable");
		expectProtected(unavailableResponse);

		let member = setup({ allowedOrganizations: new Set(["githubnext"]) });
		member.github.membership = { state: "active", role: "member" };
		let memberResponse = await member.router.handle(request("POST", {
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
		}));
		expect(memberResponse?.status).toBe(200);
	});

	it("answers a request it takes as nobody's with a Bearer challenge, saying where to sign in again", async () => {
		let initialize = {
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
		};
		let challenged = async (headers: Record<string, string>) => {
			let { github, router } = setup();
			github.failure = new GitHubError("Bad credentials", 401);
			let response = await router.handle(
				new Request("https://chopin.test/mcp", {
					method: "POST",
					body: initialize.body,
					headers: { "content-type": "application/json", ...headers },
				}),
			);
			expect(response?.status).toBe(401);
			expectProtected(response);
			expect(response?.headers.get("content-type")).toContain("application/json");
			return {
				header: response?.headers.get("www-authenticate"),
				body: await response?.json(),
			};
		};
		// A person's token GitHub no longer takes: their sign-in has ended.
		expect(await challenged({ authorization: "Bearer gho_expired" })).toEqual({
			header: 'Bearer realm="https://chopin.test", error="invalid_token", '
				+ 'error_description="Your chopin.test session has expired. Sign in again at '
				+ 'https://chopin.test."',
			body: {
				error: "invalid_token",
				error_description:
					"Your chopin.test session has expired. Sign in again at https://chopin.test.",
			},
		});
		// A launch's token, which nobody at its machine signs in for.
		expect(await challenged({ authorization: "Bearer chopin_mcp_gone" })).toEqual({
			header: 'Bearer realm="https://chopin.test", error="invalid_token", '
				+ `error_description="This launch's Chopin token is no longer valid."`,
			body: {
				error: "invalid_token",
				error_description: "This launch's Chopin token is no longer valid.",
			},
		});
		// No token at all: the challenge alone, with no error.
		expect(await challenged({})).toEqual({
			header: 'Bearer realm="https://chopin.test"',
			body: { error_description: "Sign in at https://chopin.test to use these tools." },
		});
		// Another scheme altogether: the challenge alone, as for no token (RFC 6750, section 3).
		expect(await challenged({ authorization: "Basic b2N0bzpjYXQ=" })).toEqual({
			header: 'Bearer realm="https://chopin.test"',
			body: { error_description: "Sign in at https://chopin.test to use these tools." },
		});
		// A bearer token that isn't one: a malformed request, not a token that stopped working.
		let { router } = setup();
		let malformed = await router.handle(
			new Request("https://chopin.test/mcp", {
				method: "POST",
				body: initialize.body,
				headers: { "content-type": "application/json", authorization: "Bearer two words" },
			}),
		);
		expect(malformed?.status).toBe(400);
		expect(malformed?.headers.get("www-authenticate")).toBe(
			'Bearer realm="https://chopin.test", error="invalid_request", '
				+ `error_description="This request's bearer token isn't one."`,
		);
	});

	it("takes a launch's token that doesn't verify, or one for another of Chopin's resources, as nobody's, and never asks GitHub about it", async () => {
		let ask = async (token: string) => {
			let { github, router } = setup();
			let response = await router.handle(
				new Request("https://chopin.test/mcp", {
					method: "POST",
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
					headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
				}),
			);
			return { status: response?.status, asked: github.asked };
		};
		for (let prefix of ["chopin_mcp_", "chopin_mcp2_", "chopin_git_", "chopin_ai2_"]) {
			expect(await ask(prefix + "A".repeat(150))).toEqual({ status: 401, asked: [] });
		}
		// A person's token is GitHub's to say whose it is.
		expect((await ask("access-token")).asked).toEqual(["access-token"]);
	});

	it("returns repository-forbidden for direct repository denials", async () => {
		for (let status of [403, 404]) {
			let { github, router } = setup();
			github.repositoryFailure = new GitHubError("private repository title", status);
			let response = await router.handle(request("POST", listDocuments()));
			let body = await response?.json() as {
				result: { structuredContent: { code: string }; isError: boolean };
			};

			expect(response?.status).toBe(200);
			expectProtected(response);
			expect(body.result).toMatchObject({
				structuredContent: { code: "repository-forbidden" },
				isError: true,
			});
			expect(JSON.stringify(body)).not.toContain("private repository title");
		}
	});

	it("maps direct repository authentication and provider failures", async () => {
		for (
			let [provider, expected, message] of [
				// The caller was taken as someone: what a tool's work met is no challenge to its token.
				[401, 401, "unauthorized"],
				[429, 503, "GitHub access is temporarily unavailable"],
				[502, 503, "GitHub access is temporarily unavailable"],
			] as const
		) {
			let { github, router } = setup();
			github.repositoryFailure = new GitHubError("access-token private repository", provider);
			let response = await router.handle(request("POST", listDocuments()));
			let text = await response?.text();

			expect(response?.status).toBe(expected);
			expectProtected(response);
			expect(response?.headers.get("www-authenticate")).toBeNull();
			expect(text).toBe(message);
			expect(text).not.toContain("access-token");
			expect(text).not.toContain("private repository");
		}
	});
});
