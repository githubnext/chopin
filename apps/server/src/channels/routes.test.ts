import * as Service from "../plan/service";
import { join } from "node:path";
import type { Server } from "bun";
import type { SocketData } from "../wire";
import { Machines } from "../auth/machines";
import { describe, expect, it } from "bun:test";

import { Sessions } from "../auth/session";
import { Admission } from "../auth/admission";
import { GitHubError } from "../github/client";
import { GitHubReferences } from "../github/references";
import { Router } from "../http/router";
import { StorageUnreachable } from "../storage/errors";
import { MemoryStorage } from "../storage/memory/adapter";
import { registerChannelRoutes } from "./routes";
import * as WebApi from "../../../web/src/api";
import { DocumentDeletion } from "./deletion";
import { testLease } from "../storage/contract-support";

import type { HostedAuth } from "../auth/routes";
import type {
	GitHub,
	GitHubConditional,
	GitHubInstallation,
	GitHubReferenceSource,
	GitHubTokenGrant,
	GitHubUser,
	InstallationPage,
	Repository,
	RepositoryPage,
} from "../github/client";
import type {
	GitHubIssueSummary,
	GitHubPullRequestSummary,
} from "@chopin/protocol/github-reference";
import type { JsonValue } from "../storage/model";

class FakeGitHub implements GitHub {
	affiliated = true;
	repo: Repository = {
		id: "R_score",
		owner: "octo-org",
		ownerAvatarUrl: "https://avatars.test/octo-org.png",
		name: "score",
		fullName: "octo-org/score",
		private: true,
		url: "https://github.test/octo-org/score",
		defaultBranch: "main",
		permissions: { pull: true, push: true, admin: false },
	};

	authorize(): string {
		return "https://github.test/authorize";
	}

	async exchange(): Promise<GitHubTokenGrant> {
		return grant("ghu_user");
	}

	async refresh(): Promise<GitHubTokenGrant> {
		return grant("ghu_refreshed");
	}

	async user(): Promise<GitHubUser> {
		return { id: "U_octocat", login: "octocat", avatarUrl: "avatar" };
	}

	async organizationMembership() {
		return undefined;
	}

	async teamMembership() {
		return undefined;
	}

	async installations(): Promise<InstallationPage> {
		return { installations: [], nextPage: undefined };
	}

	async installationRepositories(): Promise<RepositoryPage> {
		return { repositories: [this.repo], nextPage: undefined };
	}

	async repository(_token: string, owner: string, name: string): Promise<Repository> {
		return { ...this.repo, owner, name, fullName: `${owner}/${name}` };
	}

	async repositoryAccess(
		token: string,
		owner: string,
		name: string,
	): Promise<Repository | undefined> {
		return this.affiliated ? this.repository(token, owner, name) : undefined;
	}

	invalidate(): void {}
}

class FakeReferenceSource implements GitHubReferenceSource {
	/** Repository names each user token reaches through its App installation. */
	access = new Map<string, Set<string>>([["ghu_user", new Set(["score", "tools"])]]);
	fetched: Array<{ token: string; path: string }> = [];
	rateLimited = false;

	async installedRepository(token: string, owner: string, name: string) {
		if (this.rateLimited) throw new GitHubError("slow down", 429);
		if (owner !== "octo-org" || !this.access.get(token)?.has(name)) return undefined;
		let installation: GitHubInstallation = {
			id: "101",
			account: { login: "octo-org", avatarUrl: "", type: "organization" },
			repositorySelection: "selected",
			configureUrl: "",
			suspended: false,
			permissions: {
				contents: true,
				pullRequests: true,
				checks: true,
				statuses: true,
				issues: true,
			},
		};
		return {
			repository: {
				id: `R_${name}`,
				owner,
				name,
				fullName: `${owner}/${name}`,
				private: true,
				url: "",
				defaultBranch: "main",
				permissions: { pull: true, push: false, admin: false },
			},
			installation,
		};
	}

	async pullRequest(
		token: string,
		owner: string,
		name: string,
		number: number,
	): Promise<GitHubConditional<GitHubPullRequestSummary>> {
		this.fetched.push({ token, path: `${owner}/${name}/pull/${number}` });
		return {
			kind: "pull",
			owner,
			repository: name,
			number,
			url: `https://github.com/${owner}/${name}/pull/${number}`,
			title: "Ship pills",
			author: null,
			labels: [],
			comments: 0,
			createdAt: "2026-10-01T00:00:00.000Z",
			updatedAt: "2026-10-01T00:00:00.000Z",
			closedAt: null,
			state: "open",
			draft: false,
			mergedAt: null,
			headBranch: "topic",
			baseBranch: "main",
		};
	}

	async issue(
		token: string,
		owner: string,
		name: string,
		number: number,
	): Promise<GitHubConditional<GitHubIssueSummary>> {
		this.fetched.push({ token, path: `${owner}/${name}/issues/${number}` });
		throw new GitHubError("not found", 404);
	}
}

function grant(accessToken: string): GitHubTokenGrant {
	return {
		accessToken,
		accessExpiresIn: 28_800,
		refreshToken: "ghr_user",
		refreshExpiresIn: 15_897_600,
	};
}

function pair(cookie: string): string {
	return cookie.split(";", 1)[0]!;
}

async function setup(
	random?: () => number,
	fork?: Parameters<typeof registerChannelRoutes>[2]["fork"],
) {
	let now = new Date("2026-08-13T12:00:00.000Z");
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_octocat", login: "octocat", avatarUrl: "avatar", now });
	let sessions = new Sessions(storage, true, () => now);
	let issued = await sessions.issue("U_octocat", grant("ghu_user"));
	await storage.users.put({ id: "U_hubot", login: "hubot", avatarUrl: "avatar", now });
	let other = await sessions.issue("U_hubot", grant("ghu_hubot"));
	let github = new FakeGitHub();
	let referenceSource = new FakeReferenceSource();
	let config = {
		origin: "https://chopin.test",
		appSlug: "chopin-test",
		clientId: "client-id",
		clientSecret: "client-secret",
		encryptionKey: new Uint8Array(32).fill(4),
	};
	let auth: HostedAuth = {
		config,
		storage,
		github,
		admission: new Admission(config, github, () => now.getTime()),
		sessions,
		clock: () => now,
		machines: new Machines(storage, () => new Date(), {}),
	};
	let lease = (await storage.leases.acquire("writer", "routes-test", 60_000))!;
	let router = new Router();
	let reset: string[] = [];
	let renamed: string[] = [];
	let archived: Array<{ id: string; changed: boolean }> = [];
	let restored: Array<{ id: string; changed: boolean }> = [];
	let deleted: string[] = [];
	/** Documents a build holds, which deleting refuses. */
	let building = new Set<string>();
	/** Who heard of each delete, after its commit, in order. */
	let announced: Array<{ ids: string[]; by: string }> = [];
	let transitions = new Map<string, Promise<unknown>>();
	let deletion = new DocumentDeletion({
		storage,
		lease: () => lease,
		deleting: new Set(),
		transition: (id, action) => {
			let next = (transitions.get(id) ?? Promise.resolve()).then(action, action);
			transitions.set(id, next.catch(() => {}));
			return next;
		},
		children: async document =>
			(await storage.channels.children(document.id, 100)).map(child => child.id),
		running: async ids =>
			ids.some(id => building.has(id)) ? "This document is being built." : undefined,
		stop: async () => {},
		resume: async () => {},
		deleted: (channels, by) => {
			announced.push({ ids: channels.map(channel => channel.id), by: by.login });
		},
		clock: () => now.getTime(),
	});
	let versionRestores: Array<{ id: string; source: string; author: string }> = [];
	let summaryRequests: Array<{
		id: string;
		versions: { id: string; sourceHash: string }[];
		by: { userId: string; handle: string };
	}> = [];
	/** What the summaries' writer answers a request with. */
	let summaries = { answer: "pending" as "pending" | "unavailable" | "no-ai-account" };
	registerChannelRoutes(router, auth, {
		renameChannel: async (id, title) => {
			let opened = await Service.open(id, {
				documentTitles: true,
				storage,
				lease: () => lease,
				fatal: () => {},
			}, { publish() {} } as unknown as Server<SocketData>);
			try {
				return await Service.exclusive(opened, () => Service.rename(opened, title));
			} finally {
				await Service.close(opened);
			}
		},
		onAgentReset: async id => {
			reset.push(id);
		},
		onChannelArchived: async (id, at) => {
			let result = await storage.channels.archive({ id, now: at, lease: await testLease(storage) });
			archived.push({ id, changed: result.changed });
			return result;
		},
		setFullWidth: (id, fullWidth) => storage.channels.setFullWidth({ id, fullWidth, now }),
		onChannelDeleted: async (id, by) => {
			deleted.push(id);
			return deletion.delete(id, by);
		},
		deletedChannel: id => deletion.recent(id)?.channel,
		onChannelRenamed: channel => {
			renamed.push(channel.title);
		},
		onChannelRestored: async (id, at) => {
			let result = await storage.channels.restore({ id, now: at });
			restored.push({ id, changed: result.changed });
			return result;
		},
		onVersionSummaries: async (id, read) => {
			let versions = await read();
			return {
				versions,
				ask: async by => {
					summaryRequests.push({ id, versions, by });
					return summaries.answer;
				},
			};
		},
		onVersionRestore: async (id, source, author) => {
			versionRestores.push({ id, source, author });
			return { kind: "restored", revision: 7 };
		},
		random,
		references: new GitHubReferences(referenceSource),
		...(fork ? { fork } : {}),
	});
	return {
		router,
		storage,
		github,
		referenceSource,
		cookie: pair(issued.cookie),
		otherCookie: pair(other.cookie),
		sessionId: issued.id,
		reset,
		renamed,
		archived,
		restored,
		deleted,
		building,
		announced,
		versionRestores,
		summaryRequests,
		summaries,
		now,
	};
}

function request(path: string, cookie?: string, init: RequestInit = {}): Request {
	let headers = new Headers(init.headers);
	if (cookie) headers.set("cookie", cookie);
	return new Request(`https://chopin.test${path}`, { ...init, headers });
}

function decisionRecord(id: string, status: string): JsonValue {
	return { id, status, definition: { questions: [{ id: `${id}-question` }] } };
}

function createChannel(storage: MemoryStorage, now: Date, title: string) {
	return storage.channels.create({
		id: crypto.randomUUID(),
		repositoryId: "R_score",
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title,
		createdBy: "U_octocat",
		now,
	});
}

describe("channel routes", () => {
	it("answers 503 to ask again in 5 s while storage can't answer", async () => {
		let { router, storage, cookie } = await setup();
		storage.channels.list = () => {
			throw new StorageUnreachable("cannot reach storage", "connection refused", undefined);
		};
		let response =
			(await router.handle(request("/api/repositories/octo-org/score/channels", cookie)))!;
		expect([response.status, response.headers.get("retry-after")]).toEqual([503, "5"]);
		expect(await response.json()).toEqual({ error: "storage is unavailable" });
	});

	it("requires authentication and current repository access", async () => {
		let { router, github, cookie } = await setup();
		let anonymous = await router.handle(request("/api/repositories/octo-org/score/channels"));
		expect(anonymous!.status).toBe(401);

		github.repo = { ...github.repo, permissions: { pull: false, push: false, admin: false } };
		let denied = await router.handle(request(
			"/api/repositories/octo-org/score/channels",
			cookie,
		));
		expect(denied!.status).toBe(403);

		github.repo = { ...github.repo, permissions: { pull: true, push: false, admin: false } };
		github.affiliated = false;
		let outsider = await router.handle(request(
			"/api/repositories/octo-org/score/channels",
			cookie,
		));
		expect(outsider!.status).toBe(404);
	});

	it("lets an editor create, list and open a canonical repository channel", async () => {
		let { router, storage, cookie, now } = await setup();
		let created = await router.handle(request(
			"/api/repositories/octo-org/score/channels",
			cookie,
			{
				method: "POST",
				headers: { "content-type": "application/json", origin: "https://chopin.test" },
				body: JSON.stringify({ title: "  Release readiness  " }),
			},
		));
		expect(created!.status).toBe(201);
		let body = await created!.json();
		expect(body.channel.title).toBe("Release readiness");
		expect(body.channel.slug).toBe("release-readiness");
		expect(body.channel.id[14]).toBe("5");
		expect(body.channel.repositoryId).toBe("R_score");
		expect(body.channel.createdBy).toBe("U_octocat");
		expect(created!.headers.get("location"))
			.toBe("/documents/octo-org/score/release-readiness");
		expect(await storage.channels.get(body.channel.id)).toMatchObject({
			repositoryOwner: "octo-org",
			repositoryName: "score",
		});

		let listed = await router.handle(request(
			"/api/repositories/octo-org/score/channels?limit=1",
			cookie,
		));
		expect((await listed!.json()).channels).toHaveLength(1);
		let detail = await router.handle(request(`/api/channels/${body.channel.id}`, cookie));
		expect(detail!.status).toBe(200);
		expect((await detail!.json()).canEdit).toBe(true);
		expect((await storage.collaboration.load(body.channel.id, now))?.channel.id).toBe(
			body.channel.id,
		);
	});

	it("creates a document whose Planner starts from another's saved point, on Linux, or refuses before it is made", async () => {
		let started: Array<[string, string, number]> = [];
		let { router, storage, cookie, deleted } = await setup(undefined, {
			refusal: async source =>
				source === "refused"
					? Response.json({ error: "fork-unavailable" }, { status: 409 })
					: undefined,
			start: async (document, source, generation) => {
				started.push([document, source, generation]);
				return source === "changed"
					? Response.json({ error: "saved-points-busy" }, { status: 409 })
					: undefined;
			},
		});
		let create = async (body: Record<string, unknown>) => {
			let answer = await router.handle(
				request("/api/repositories/octo-org/score/channels", cookie, {
					method: "POST",
					headers: { "content-type": "application/json", origin: "https://chopin.test" },
					body: JSON.stringify(body),
				}),
			);
			return { status: answer!.status, body: await answer!.json() };
		};
		let made = await create({
			title: "Try it the other way",
			fork: { document: "source", generation: 2 },
		});
		expect(made.status).toBe(201);
		let id = made.body.channel.id;
		expect(started).toEqual([[id, "source", 2]]);
		expect((await storage.channels.get(id))?.needs).toEqual(["os:linux"]);
		// Refused before anything is made: nothing to take back.
		expect(await create({ title: "Nope", fork: { document: "refused", generation: 1 } })).toEqual({
			status: 409,
			body: { error: "fork-unavailable" },
		});
		expect(
			(await create({
				title: "On Windows",
				os: "windows",
				fork: { document: "source", generation: 1 },
			}))
				.body.error,
		).toBe("fork-unavailable");
		expect(started).toHaveLength(1);
		// The source changed between the check and the start: the new document goes again.
		let raced = await create({ title: "Raced", fork: { document: "changed", generation: 1 } });
		expect(raced).toEqual({ status: 409, body: { error: "saved-points-busy" } });
		let racedId = started.at(-1)![0];
		expect(deleted).toEqual([racedId]);
		expect(await storage.channels.get(racedId)).toBeUndefined();
		// A Chopin that keeps no saved points says so.
		let plain = await setup();
		let off = await plain.router.handle(
			request("/api/repositories/octo-org/score/channels", plain.cookie, {
				method: "POST",
				headers: { "content-type": "application/json", origin: "https://chopin.test" },
				body: JSON.stringify({ fork: { document: "source", generation: 1 } }),
			}),
		);
		expect([off!.status, (await off!.json()).error]).toEqual([404, "snapshot-images-off"]);
	});

	it("creates a document on the OS asked, the pool's default unless it names one, still open to change", async () => {
		let { router, storage, cookie } = await setup();
		let create = (body: Record<string, unknown>) =>
			router.handle(request("/api/repositories/octo-org/score/channels", cookie, {
				method: "POST",
				headers: { "content-type": "application/json", origin: "https://chopin.test" },
				body: JSON.stringify(body),
			}));
		let windows = await create({ title: "Desktop app", os: "windows" });
		expect(windows!.status).toBe(201);
		let id = (await windows!.json()).channel.id;
		let stored = await storage.channels.get(id);
		expect(stored?.needs).toEqual(["os:windows"]);
		// Its Planner hasn't started: its OS may change until it does.
		expect(stored?.osFixed).toBeUndefined();
		let plain = await create({ title: "Server app" });
		expect((await storage.channels.get((await plain!.json()).channel.id))?.needs).toBeUndefined();
		// A body that doesn't fit is refused as every route refuses one, naming the field and what it
		// takes, never what was sent.
		let refusal = async (body: unknown) => {
			let answer = await router.handle(
				request("/api/repositories/octo-org/score/channels", cookie, {
					method: "POST",
					headers: { "content-type": "application/json", origin: "https://chopin.test" },
					body: JSON.stringify(body),
				}),
			);
			return [answer!.status, await answer!.json()];
		};
		let refused = (said: string) => [400, {
			error: "invalid-request",
			message: `The request doesn't fit this route: ${said}.`,
		}];
		expect(await refusal({ title: "Mac app", os: "macos" })).toEqual(
			refused('`os` takes one of "linux", "windows"'),
		);
		expect(await refusal({ title: 7 })).toEqual(refused("`title` needs a string"));
		expect(await refusal({ title: "Bell\u0007" })).toEqual(
			refused(
				"`title` can't hold control characters other than tabs and line breaks, unpaired surrogates, or U+FFFD",
			),
		);
		expect(await refusal({ title: "Desktop app", parent: "doc-1" })).toEqual(
			refused("it has a field this route doesn't take (it takes only `title`, `os`, and `fork`)"),
		);
		expect(await refusal(["Desktop app"])).toEqual(refused("the body needs an object"));
		// A body that isn't there, isn't JSON or is too large says that, not what an object needs.
		let sent = async (body: string | undefined) => {
			let answer = await router.handle(
				request("/api/repositories/octo-org/score/channels", cookie, {
					method: "POST",
					headers: { "content-type": "application/json", origin: "https://chopin.test" },
					...(body === undefined ? {} : { body }),
				}),
			);
			return [answer!.status, await answer!.json()];
		};
		let unread = (message: string) => [400, { error: "invalid-request", message }];
		expect(await sent(undefined)).toEqual(
			unread("The request has no body: send its fields as JSON."),
		);
		expect(await sent("{title")).toEqual(unread("The request body isn't JSON."));
		expect(await sent(JSON.stringify({ title: "x".repeat(5_000) }))).toEqual(
			unread("The request body is larger than 4096 bytes."),
		);
		// Its bytes as sent are counted: a byte order mark that decoding drops takes one over.
		let atLimit = JSON.stringify({ title: "" }).length;
		let filled = `\uFEFF${JSON.stringify({ title: "x".repeat(4_096 - atLimit - 2) })}`;
		expect(new TextEncoder().encode(filled).length).toBe(4_097);
		expect(await sent(filled)).toEqual(unread("The request body is larger than 4096 bytes."));
		// Both fields may be left out: Chopin names it, on the pool's default OS.
		let defaults = await sent("{}");
		expect(defaults![0]).toBe(201);
	});

	it("is written, as a path on one line, in one file of Chopin's own code: the web app's API client", async () => {
		// A guard on where the route's path is written, not proof of every request to it: a GET of the
		// documents list in the same file matches too, and a path built across lines would not. Making
		// a document over HTTP is the web app's (MCP create_document and orchestrate's open make
		// documents in storage, and the chopin CLI makes none); a new file that writes the path shows
		// here, for its requests to be added to the test below.
		let root = join(import.meta.dir, "..", "..", "..", "..");
		let route = /\/api\/repositories\/[^\n]*?\/channels(?![\w/])/;
		let callers: string[] = [];
		for (
			let glob of [
				"apps/*/src/**/*.{ts,tsx}",
				"apps/connector/install/**/*.{ts,sh,ps1}",
				"packages/*/**/*.ts",
			]
		) {
			for await (let file of new Bun.Glob(glob).scan({ cwd: root })) {
				if (/\.test(-fixtures)?\.tsx?$|\/node_modules\//.test(file)) continue;
				if (file === "apps/server/src/channels/routes.ts") continue;
				if (route.test(await Bun.file(join(root, file)).text())) callers.push(file);
			}
		}
		expect(callers.sort()).toEqual(["apps/web/src/api.ts"]);
	});

	it("takes every body the web app sends to make a document, the only caller of this route", async () => {
		// Chopin's MCP create_document and orchestrate, and the agents that call them, make documents in
		// storage; this route's one caller is the web app's createChannel, as it sends its requests.
		let { router, storage, cookie } = await setup();
		let fetched = globalThis.fetch;
		let sent: unknown[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			sent.push(JSON.parse(String(init?.body)));
			let headers = new Headers(init?.headers);
			headers.set("origin", "https://chopin.test");
			return (await router.handle(request(String(input), cookie, { ...init, headers })))!;
		}) as typeof fetch;
		try {
			for (
				let [title, os] of [
					[undefined, undefined],
					["Desktop app", undefined],
					[undefined, "windows"],
					["Server app", "linux"],
				] as const
			) {
				let made = await WebApi.createChannel("octo-org", "score", title, os);
				expect((await storage.channels.get(made.channel.id))?.id).toBe(made.channel.id);
			}
		} finally {
			globalThis.fetch = fetched;
		}
		// What it sent: the two fields this route takes, and nothing else.
		expect(sent).toEqual([{}, { title: "Desktop app" }, { os: "windows" }, {
			title: "Server app",
			os: "linux",
		}]);
	});

	it("exposes child parents without accepting them on top-level creation", async () => {
		let { router, storage, cookie, now } = await setup();
		let parent = await createChannel(storage, now, "Research parent");
		let child = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Research child",
			createdBy: "U_octocat",
			parentChannelId: parent.id,
			now,
		});

		let detail = await router.handle(request(`/api/channels/${child.id}`, cookie));
		expect(detail!.status).toBe(200);
		expect((await detail!.json()).channel.parentChannelId).toBe(parent.id);

		let listed = await router.handle(request(
			"/api/repositories/octo-org/score/channels",
			cookie,
		));
		let page = await listed!.json();
		expect(page.channels.find((channel: { id: string }) => channel.id === child.id))
			.toMatchObject({ parentChannelId: parent.id });

		let forged = await router.handle(request(
			"/api/repositories/octo-org/score/channels",
			cookie,
			{
				method: "POST",
				headers: { "content-type": "application/json", origin: "https://chopin.test" },
				body: JSON.stringify({
					title: "Forged nested child",
					parentChannelId: child.id,
				}),
			},
		));
		// A parent is a field top-level creation doesn't take: it is refused, and nothing is made.
		expect([forged!.status, await forged!.json()]).toEqual([400, {
			error: "invalid-request",
			message:
				"The request doesn't fit this route: it has a field this route doesn't take (it takes only `title`, `os`, and `fork`).",
		}]);
		let after = await router.handle(request("/api/repositories/octo-org/score/channels", cookie));
		expect(
			(await after!.json()).channels.some((channel: { title: string }) =>
				channel.title === "Forged nested child"
			),
		).toBe(false);
	});

	it("resolves canonical and historical document paths within the authorized repository", async () => {
		let { router, storage, github, cookie, now } = await setup();
		let channel = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Release plan",
			createdBy: "U_octocat",
			now,
		});
		await storage.channels.rename({
			id: channel.id,
			title: "Résumé 計画",
			now: new Date(now.getTime() + 1),
		});

		let canonical = await router.handle(request(
			"/api/repositories/octo-org/score/documents/r%C3%A9sum%C3%A9-%E8%A8%88%E7%94%BB",
			cookie,
		));
		expect(canonical!.status).toBe(200);
		expect((await canonical!.json()).channel).toMatchObject({
			id: channel.id,
			title: "Résumé 計画",
			slug: "résumé-計画",
		});

		let alias = await router.handle(request(
			"/api/repositories/octo-org/score/documents/Release--Plan",
			cookie,
		));
		expect(alias!.status).toBe(200);
		expect((await alias!.json()).channel.slug).toBe("résumé-計画");
		expect(await storage.navigation.projects("U_octocat")).toEqual([]);
		expect(await storage.navigation.get("U_octocat")).toBeUndefined();
		let remembered = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Remembered document",
			createdBy: "U_octocat",
			now,
		});
		await storage.navigation.setLastDocument("U_octocat", remembered.id, now);

		github.repo = { ...github.repo, permissions: { pull: false, push: false, admin: false } };
		let denied = await router.handle(request(
			"/api/repositories/octo-org/score/documents/release-plan",
			cookie,
		));
		expect(denied!.status).toBe(404);
		expect((await storage.navigation.get("U_octocat"))!.lastDocumentId).toBe(remembered.id);

		github.repo = {
			...github.repo,
			id: "R_recreated",
			permissions: { pull: true, push: true, admin: false },
		};
		let recreated = await router.handle(request(
			"/api/repositories/octo-org/score/documents/release-plan",
			cookie,
		));
		expect(recreated!.status).toBe(404);
		expect((await storage.navigation.get("U_octocat"))!.lastDocumentId).toBe(remembered.id);
	});

	it("continues to open a legacy UUIDv4 channel", async () => {
		let { router, storage, cookie, now } = await setup();
		let id = "019c1234-1234-4123-8123-123456789abc";
		await storage.channels.create({
			id,
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Legacy plan",
			createdBy: "U_octocat",
			now,
		});

		let response = await router.handle(request(`/api/channels/${id}`, cookie));
		expect(response!.status).toBe(200);
		expect((await response!.json()).channel.id).toBe(id);
	});

	it("does not mutate navigation while resolving authorized metadata", async () => {
		let { router, storage, cookie, now } = await setup();
		let channel = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Deep link",
			createdBy: "U_octocat",
			now,
		});
		let recorded: Parameters<typeof storage.navigation.recordVisit>[0][] = [];
		let recordVisit = storage.navigation.recordVisit;
		storage.navigation.recordVisit = async input => {
			recorded.push(input);
			return recordVisit(input);
		};

		let response = await router.handle(request(`/api/channels/${channel.id}`, cookie));
		expect(response!.status).toBe(200);
		expect(recorded).toEqual([]);
		expect(await storage.navigation.projects("U_octocat")).toEqual([]);
		expect(await storage.navigation.get("U_octocat")).toBeUndefined();
	});

	it("lets an editor rename the authored title and channel atomically", async () => {
		let { router, storage, cookie, renamed, now } = await setup();
		let channel = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Release plan",
			createdBy: "U_octocat",
			now,
		});
		let response = await router.handle(request(`/api/channels/${channel.id}`, cookie, {
			method: "PATCH",
			headers: { "content-type": "application/json", origin: "https://chopin.test" },
			body: JSON.stringify({ title: "  Launch plan  " }),
		}));

		expect(response!.status).toBe(200);
		let body = await response!.json();
		expect(body.channel).toMatchObject({
			id: channel.id,
			title: "Launch plan",
			slug: "launch-plan",
			revision: channel.revision + 2,
		});
		expect((await storage.collaboration.load(channel.id, now))?.snapshot?.source).toBe(
			"# Launch plan\n",
		);
		expect((await storage.channels.get(channel.id))!.title).toBe("Launch plan");
		expect(renamed).toEqual(["Launch plan"]);

		let repeated = await router.handle(request(`/api/channels/${channel.id}`, cookie, {
			method: "PATCH",
			headers: { origin: "https://chopin.test" },
			body: JSON.stringify({ title: "Launch plan" }),
		}));
		expect(repeated!.status).toBe(200);
		expect(renamed).toEqual(["Launch plan"]);
	});

	it("lets an editor turn the document's Full width on and off for every reader", async () => {
		let { router, storage, github, cookie, renamed, now } = await setup();
		let channel = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Release plan",
			createdBy: "U_octocat",
			now: new Date(now.getTime() - 1000),
		});
		let patch = (body: unknown, origin = "https://chopin.test") =>
			router.handle(request(`/api/channels/${channel.id}`, cookie, {
				method: "PATCH",
				headers: { origin },
				body: JSON.stringify(body),
			}));

		let widened = await patch({ fullWidth: true });
		expect(widened!.status).toBe(200);
		let body = await widened!.json();
		expect(body.channel).toMatchObject({ id: channel.id, title: "Release plan", fullWidth: true });
		expect((await storage.channels.get(channel.id))!.fullWidth).toBe(true);
		expect(renamed).toEqual(["Release plan"]);

		let narrowed = await patch({ fullWidth: false });
		expect(narrowed!.status).toBe(200);
		expect((await narrowed!.json()).channel.fullWidth).toBeUndefined();
		expect((await storage.channels.get(channel.id))!.fullWidth).toBeUndefined();

		expect((await patch({ fullWidth: "yes" }))!.status).toBe(400);
		expect((await patch({ fullWidth: true }, "https://evil.test"))!.status).toBe(403);
		github.repo = { ...github.repo, permissions: { pull: true, push: false, admin: false } };
		expect((await patch({ fullWidth: true }))!.status).toBe(403);
		expect((await storage.channels.get(channel.id))!.fullWidth).toBeUndefined();
	});

	it("normalizes blank and long names and allows duplicate display titles", async () => {
		let { router, storage, cookie, now } = await setup();
		let channel = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Release plan",
			createdBy: "U_octocat",
			now,
		});
		await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Launch plan",
			createdBy: "U_octocat",
			now,
		});
		let patch = (body: unknown) =>
			router.handle(request(`/api/channels/${channel.id}`, cookie, {
				method: "PATCH",
				headers: { origin: "https://chopin.test" },
				body: JSON.stringify(body),
			}));

		expect((await patch({}))!.status).toBe(400);
		expect((await patch({ title: " " }))!.status).toBe(200);
		expect((await storage.channels.get(channel.id))!.title).toBe("Untitled");
		expect((await patch({ title: "x".repeat(51) }))!.status).toBe(200);
		expect((await storage.channels.get(channel.id))!.title).toBe("x".repeat(50));
		let duplicate = await patch({ title: "launch PLAN" });
		expect(duplicate!.status).toBe(200);
		expect((await storage.channels.get(channel.id))!).toMatchObject({
			title: "launch PLAN",
			slug: "launch-plan-2",
		});
	});

	it("requires current write access and the configured origin to rename", async () => {
		let { router, storage, github, cookie, now } = await setup();
		let channel = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Release plan",
			createdBy: "U_octocat",
			now,
		});
		let body = JSON.stringify({ title: "Launch plan" });
		let csrf = await router.handle(request(`/api/channels/${channel.id}`, cookie, {
			method: "PATCH",
			headers: { origin: "https://evil.test" },
			body,
		}));
		expect(csrf!.status).toBe(403);

		github.repo = { ...github.repo, permissions: { pull: true, push: false, admin: false } };
		let viewer = await router.handle(request(`/api/channels/${channel.id}`, cookie, {
			method: "PATCH",
			headers: { origin: "https://chopin.test" },
			body,
		}));
		expect(viewer!.status).toBe(403);
	});

	it("lists matching documents with a query-bound cursor and repository avatar", async () => {
		let { router, storage, cookie, now } = await setup();
		let roadmap;
		for (let title of ["Launch notes", "Launch checklist", "Roadmap"]) {
			let channel = await storage.channels.create({
				id: crypto.randomUUID(),
				repositoryId: "R_score",
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title,
				createdBy: "U_octocat",
				now,
			});
			if (title === "Roadmap") roadmap = channel;
		}
		let lease = await storage.leases.acquire("description-writer", "routes", 60_000);
		await storage.channels.publishDescription({
			channelId: roadmap!.id,
			description: "RFC about payment migration",
			planRevision: 2,
			sourceHash: `sha256:${"a".repeat(64)}`,
			generatorVersion: 1,
			jobId: "description-job",
			now,
			lease: lease!,
		});
		let response = await router.handle(request(
			"/api/repositories/octo-org/score/channels?query=launch&limit=1",
			cookie,
		));
		expect(response!.status).toBe(200);
		let page = await response!.json();
		expect(page.repository.ownerAvatarUrl).toBe("https://avatars.test/octo-org.png");
		expect(page.channels[0].title).toMatch(/launch/i);
		expect(page.nextCursor).toBeString();
		let next = await router.handle(request(
			`/api/repositories/octo-org/score/channels?query=launch&limit=1&cursor=${page.nextCursor}`,
			cookie,
		));
		expect((await next!.json()).channels[0].title).toMatch(/launch/i);
		let described = await router.handle(request(
			"/api/repositories/octo-org/score/channels?query=payment",
			cookie,
		));
		expect((await described!.json()).channels).toMatchObject([{
			id: roadmap!.id,
			description: "RFC about payment migration",
			descriptionRevision: 1,
		}]);
		let mismatch = await router.handle(request(
			`/api/repositories/octo-org/score/channels?query=road&cursor=${page.nextCursor}`,
			cookie,
		));
		expect(mismatch!.status).toBe(400);
	});

	it("excludes archived documents by default and binds cursors to archive mode", async () => {
		let { router, storage, cookie, now } = await setup();
		let first = await createChannel(storage, now, "First active");
		let second = await createChannel(storage, now, "Second active");
		let archived = await createChannel(storage, now, "Archived plan");
		let archivedAt = new Date(now.getTime() + 1_000);
		await storage.channels.archive({
			id: archived.id,
			now: archivedAt,
			lease: await testLease(storage),
		});

		let defaultResponse = await router.handle(request(
			"/api/repositories/octo-org/score/channels",
			cookie,
		));
		expect(defaultResponse!.status).toBe(200);
		let defaultPage = await defaultResponse!.json();
		expect(defaultPage.channels.map((channel: { id: string }) => channel.id).sort()).toEqual(
			[first.id, second.id].sort(),
		);
		expect(defaultPage.channels.every((channel: object) => !("archivedAt" in channel))).toBe(true);

		let includedResponse = await router.handle(request(
			"/api/repositories/octo-org/score/channels?includeArchived=true",
			cookie,
		));
		expect(includedResponse!.status).toBe(200);
		let includedPage = await includedResponse!.json();
		expect(includedPage.channels).toHaveLength(3);
		expect(
			includedPage.channels.find((channel: { id: string }) => channel.id === archived.id),
		).toMatchObject({ id: archived.id, archivedAt: archivedAt.toISOString() });

		let activeFirst = await router.handle(request(
			"/api/repositories/octo-org/score/channels?limit=1",
			cookie,
		));
		let activeCursor = (await activeFirst!.json()).nextCursor;
		expect(activeCursor).toBeString();
		let activeCursorInArchiveMode = await router.handle(request(
			`/api/repositories/octo-org/score/channels?limit=1&includeArchived=true&cursor=${activeCursor}`,
			cookie,
		));
		expect(activeCursorInArchiveMode!.status).toBe(400);

		let includedFirst = await router.handle(request(
			"/api/repositories/octo-org/score/channels?limit=1&includeArchived=true",
			cookie,
		));
		let includedCursor = (await includedFirst!.json()).nextCursor;
		expect(includedCursor).toBeString();
		let includedCursorInActiveMode = await router.handle(request(
			`/api/repositories/octo-org/score/channels?limit=1&cursor=${includedCursor}`,
			cookie,
		));
		expect(includedCursorInActiveMode!.status).toBe(400);
	});

	it("lists unanswered decisions per document and for the whole active catalogue", async () => {
		let { router, storage, cookie, now } = await setup();
		let lease = (await storage.leases.acquire("writer", "routes-test", 60_000))!;
		let commit = (channelId: string, questions: JsonValue[]) =>
			storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: 0,
				operationId: crypto.randomUUID(),
				epoch: "epoch",
				sidecar: { questions },
				events: [],
				now,
			});
		let older = await createChannel(storage, new Date(now.getTime() - 60_000), "Older plan");
		let newer = await createChannel(storage, now, "Newer plan");
		let quiet = await createChannel(storage, now, "Quiet plan");
		await commit(older.id, [decisionRecord("one", "open"), decisionRecord("two", "reopened")]);
		await commit(newer.id, [decisionRecord("three", "open"), decisionRecord("four", "answered")]);
		await commit(quiet.id, [decisionRecord("five", "discarded")]);

		let first = await (await router.handle(request(
			"/api/repositories/octo-org/score/channels?limit=1",
			cookie,
		)))!.json();
		expect(first.channels).toHaveLength(1);
		expect(first.nextCursor).toBeString();
		expect(first.unansweredDecisions).toBe(3);
		let all = await (await router.handle(request(
			"/api/repositories/octo-org/score/channels",
			cookie,
		)))!.json();
		expect(
			Object.fromEntries(
				all.channels.map((channel: { title: string; unansweredDecisions: number }) => [
					channel.title,
					channel.unansweredDecisions,
				]),
			),
		).toEqual({ "Older plan": 2, "Newer plan": 1, "Quiet plan": 0 });

		for (
			let path of [
				"/api/repositories/octo-org/score/channels?query=plan",
				"/api/repositories/octo-org/score/channels?includeArchived=true",
			]
		) {
			let page = await (await router.handle(request(path, cookie)))!.json();
			expect(page.channels.length).toBeGreaterThan(0);
			expect(page).not.toHaveProperty("unansweredDecisions");
		}
	});

	it("returns the active decision total after archiving or restoring a document", async () => {
		let { router, storage, cookie, now } = await setup();
		let lease = (await storage.leases.acquire("writer", "routes-test", 60_000))!;
		let leaving = await createChannel(storage, now, "Leaving plan");
		let staying = await createChannel(storage, now, "Staying plan");
		for (
			let [channel, questions] of [
				[leaving, [decisionRecord("one", "open"), decisionRecord("two", "reopened")]],
				[staying, [decisionRecord("three", "open")]],
			] as const
		) {
			await storage.collaboration.commit({
				channelId: channel.id,
				lease,
				expectedRevision: 0,
				operationId: crypto.randomUUID(),
				epoch: "epoch",
				sidecar: { questions: [...questions] },
				events: [],
				now,
			});
		}
		let transition = async (action: "archive" | "restore") =>
			(await router.handle(request(`/api/channels/${leaving.id}/${action}`, cookie, {
				method: "POST",
				headers: { origin: "https://chopin.test" },
			})))!.json();

		expect(await transition("archive")).toMatchObject({
			channel: { id: leaving.id, unansweredDecisions: 2 },
			unansweredDecisions: 1,
		});
		expect(await transition("restore")).toMatchObject({
			channel: { id: leaving.id, unansweredDecisions: 2 },
			unansweredDecisions: 3,
		});
	});

	it("opens archived documents by slug and UUID as manageable but read-only", async () => {
		let { router, storage, cookie, now } = await setup();
		let channel = await createChannel(storage, now, "Archived direct read");
		let archivedAt = new Date(now.getTime() + 1_000);
		await storage.channels.archive({
			id: channel.id,
			now: archivedAt,
			lease: await testLease(storage),
		});

		for (
			let path of [
				`/api/repositories/octo-org/score/documents/${channel.slug}`,
				`/api/channels/${channel.id}`,
			]
		) {
			let response = await router.handle(request(path, cookie));
			expect(response!.status).toBe(200);
			expect(await response!.json()).toMatchObject({
				canEdit: false,
				canManage: true,
				channel: { id: channel.id, archivedAt: archivedAt.toISOString() },
			});
		}
	});

	it("lets viewers read archived documents but not archive, restore or delete", async () => {
		let { router, storage, github, cookie, archived, restored, deleted, now } = await setup();
		let active = await createChannel(storage, now, "Viewer active");
		let inactive = await createChannel(storage, now, "Viewer archived");
		await storage.channels.archive({
			id: inactive.id,
			now: new Date(now.getTime() + 1_000),
			lease: await testLease(storage),
		});
		github.repo = { ...github.repo, permissions: { pull: true, push: false, admin: false } };

		let read = await router.handle(request(`/api/channels/${inactive.id}`, cookie));
		expect(read!.status).toBe(200);
		expect(await read!.json()).toMatchObject({ canEdit: false, canManage: false });

		for (
			let [method, path] of [
				["POST", `/api/channels/${active.id}/archive`],
				["POST", `/api/channels/${inactive.id}/restore`],
				["DELETE", `/api/channels/${inactive.id}`],
			] as const
		) {
			let response = await router.handle(request(path, cookie, {
				method,
				headers: { origin: "https://chopin.test" },
			}));
			expect(response!.status).toBe(403);
		}
		expect(archived).toEqual([]);
		expect(restored).toEqual([]);
		expect(deleted).toEqual([]);
		expect((await storage.channels.get(active.id))!.archivedAt).toBeUndefined();
		expect((await storage.channels.get(inactive.id))!.archivedAt).toBeDate();
	});

	it("archives and restores idempotently for a writer", async () => {
		let { router, storage, cookie, archived, restored, now } = await setup();
		let channel = await createChannel(storage, now, "Lifecycle");
		let transition = (action: "archive" | "restore") =>
			router.handle(request(`/api/channels/${channel.id}/${action}`, cookie, {
				method: "POST",
				headers: { origin: "https://chopin.test" },
			}));

		let firstArchive = await transition("archive");
		expect(firstArchive!.status).toBe(200);
		let archivedBody = await firstArchive!.json();
		expect(archivedBody).toMatchObject({ canEdit: false, canManage: true });
		expect(archivedBody.channel.archivedAt).toBeString();
		let repeatedArchive = await transition("archive");
		expect(repeatedArchive!.status).toBe(200);
		expect((await repeatedArchive!.json()).channel.archivedAt)
			.toBe(archivedBody.channel.archivedAt);
		expect(archived).toEqual([
			{ id: channel.id, changed: true },
			{ id: channel.id, changed: false },
		]);

		let firstRestore = await transition("restore");
		expect(firstRestore!.status).toBe(200);
		let restoredBody = await firstRestore!.json();
		expect(restoredBody).toMatchObject({ canEdit: true, canManage: true });
		expect(restoredBody.channel).not.toHaveProperty("archivedAt");
		let repeatedRestore = await transition("restore");
		expect(repeatedRestore!.status).toBe(200);
		expect((await repeatedRestore!.json()).channel).not.toHaveProperty("archivedAt");
		expect(restored).toEqual([
			{ id: channel.id, changed: true },
			{ id: channel.id, changed: false },
		]);
	});

	it("requires the exact configured Origin for lifecycle mutations", async () => {
		let { router, storage, cookie, archived, restored, deleted, now } = await setup();
		let active = await createChannel(storage, now, "Origin active");
		let inactive = await createChannel(storage, now, "Origin archived");
		await storage.channels.archive({
			id: inactive.id,
			now: new Date(now.getTime() + 1_000),
			lease: await testLease(storage),
		});

		for (
			let [method, path] of [
				["POST", `/api/channels/${active.id}/archive`],
				["POST", `/api/channels/${inactive.id}/restore`],
				["DELETE", `/api/channels/${inactive.id}`],
			] as const
		) {
			for (let origin of [undefined, "https://chopin.test/", "https://chopin.test.evil"]) {
				let response = await router.handle(request(path, cookie, {
					method,
					headers: origin ? { origin } : undefined,
				}));
				expect(response!.status).toBe(403);
			}
		}
		expect(archived).toEqual([]);
		expect(restored).toEqual([]);
		expect(deleted).toEqual([]);
	});

	it("lets the creator delete a document as it is, active or archived", async () => {
		let { router, storage, cookie, deleted, announced, now } = await setup();
		let active = await createChannel(storage, now, "Delete active");
		let inactive = await createChannel(storage, now, "Delete archived");
		await storage.channels.archive({ id: inactive.id, now, lease: await testLease(storage) });
		for (let channel of [active, inactive]) {
			let response = await router.handle(request(`/api/channels/${channel.id}`, cookie, {
				method: "DELETE",
				headers: { origin: "https://chopin.test" },
			}));
			expect(response!.status).toBe(204);
			expect(response!.headers.get("cache-control")).toBe("no-store");
			expect(await response!.text()).toBe("");
			expect(await storage.channels.get(channel.id)).toBeUndefined();
		}
		expect(deleted).toEqual([active.id, inactive.id]);
		expect(announced).toEqual([
			{ ids: [active.id], by: "octocat" },
			{ ids: [inactive.id], by: "octocat" },
		]);
	});

	it("lets only the creator or a repository admin delete, checked on the server", async () => {
		let { router, storage, github, cookie, otherCookie, deleted, now } = await setup();
		let channel = await createChannel(storage, now, "Someone else's");
		let remove = (as: string) =>
			router.handle(request(`/api/channels/${channel.id}`, as, {
				method: "DELETE",
				headers: { origin: "https://chopin.test" },
			}));

		// hubot can write to the repository but did not create the document: Archive only.
		let writer = await remove(otherCookie);
		expect(writer!.status).toBe(403);
		expect((await writer!.json()).error).toBe(
			"Only the person who created this document or a repository admin can delete it.",
		);
		expect(deleted).toEqual([]);
		expect(await storage.channels.get(channel.id)).toBeDefined();

		// The creator who can no longer write to the repository can't either.
		github.repo = { ...github.repo, permissions: { pull: true, push: false, admin: false } };
		expect((await remove(cookie))!.status).toBe(403);
		expect(deleted).toEqual([]);

		// A repository admin may delete anyone's document.
		github.repo = { ...github.repo, permissions: { pull: true, push: false, admin: true } };
		expect((await remove(otherCookie))!.status).toBe(204);
		expect(deleted).toEqual([channel.id]);
		expect(await storage.channels.get(channel.id)).toBeUndefined();
	});

	it("deletes a document's children with it and never a child on its own", async () => {
		let { router, storage, cookie, deleted, announced, now } = await setup();
		let parent = await createChannel(storage, now, "Parent");
		let child = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Research child",
			createdBy: "U_octocat",
			parentChannelId: parent.id,
			now,
		});
		let remove = (id: string) =>
			router.handle(request(`/api/channels/${id}`, cookie, {
				method: "DELETE",
				headers: { origin: "https://chopin.test" },
			}));

		let alone = await remove(child.id);
		expect(alone!.status).toBe(409);
		expect(deleted).toEqual([]);
		expect(await storage.channels.get(child.id)).toBeDefined();

		expect((await remove(parent.id))!.status).toBe(204);
		expect(await storage.channels.get(parent.id)).toBeUndefined();
		expect(await storage.channels.get(child.id)).toBeUndefined();
		expect(announced).toEqual([{ ids: [parent.id, child.id], by: "octocat" }]);
	});

	it("refuses to delete a document a build holds and deletes nothing", async () => {
		let { router, storage, cookie, building, announced, now } = await setup();
		let channel = await createChannel(storage, now, "Building");
		building.add(channel.id);
		let response = await router.handle(request(`/api/channels/${channel.id}`, cookie, {
			method: "DELETE",
			headers: { origin: "https://chopin.test" },
		}));
		expect(response!.status).toBe(409);
		expect((await response!.json()).error).toBe("This document is being built.");
		expect(await storage.channels.get(channel.id)).toBeDefined();
		expect(announced).toEqual([]);
	});

	it("answers a repeated or concurrent delete as the first", async () => {
		let { router, storage, cookie, otherCookie, announced, now } = await setup();
		let channel = await createChannel(storage, now, "Twice");
		let remove = (as = cookie) =>
			router.handle(request(`/api/channels/${channel.id}`, as, {
				method: "DELETE",
				headers: { origin: "https://chopin.test" },
			}));

		let [first, second] = await Promise.all([remove(), remove()]);
		expect([first!.status, second!.status]).toEqual([204, 204]);
		expect((await remove())!.status).toBe(204);
		// Deleted once, and told once.
		expect(announced).toEqual([{ ids: [channel.id], by: "octocat" }]);
		// Someone who couldn't have deleted it learns nothing from a repeat.
		expect((await remove(otherCookie))!.status).toBe(403);
		expect(await storage.channels.get(channel.id)).toBeUndefined();
	});

	it("creates a unique generated document when a title is omitted", async () => {
		// Both draw the same generated title, which documents may share: each is still its own
		// document, with its own id and slug.
		let { router, cookie } = await setup(() => 0);
		let create = () =>
			router.handle(request(
				"/api/repositories/octo-org/score/channels",
				cookie,
				{ method: "POST", headers: { origin: "https://chopin.test" }, body: "{}" },
			));
		let first = await create();
		let second = await create();
		expect(first!.status).toBe(201);
		expect(second!.status).toBe(201);
		let firstChannel = (await first!.json()).channel;
		let secondChannel = (await second!.json()).channel;
		expect(firstChannel).toMatchObject({ title: "amber-anchor", slug: "amber-anchor" });
		expect(secondChannel).toMatchObject({ title: "amber-anchor", slug: "amber-anchor-2" });
		expect(secondChannel.id).not.toBe(firstChannel.id);
	});

	it("permits a duplicate generated title with its own slug", async () => {
		let { router, storage, cookie, now } = await setup(() => 0);
		await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "amber-anchor",
			createdBy: "U_octocat",
			now,
		});
		let created = await router.handle(request(
			"/api/repositories/octo-org/score/channels",
			cookie,
			{ method: "POST", headers: { origin: "https://chopin.test" }, body: "{}" },
		));
		expect(created!.status).toBe(201);
		expect((await created!.json()).channel).toMatchObject({
			title: "amber-anchor",
			slug: "amber-anchor-2",
		});
	});

	it("keeps viewers read-only and requires a matching Origin", async () => {
		let { router, github, cookie } = await setup();
		github.repo = { ...github.repo, permissions: { pull: true, push: false, admin: false } };
		let viewer = await router.handle(request(
			"/api/repositories/octo-org/score/channels",
			cookie,
			{
				method: "POST",
				headers: { origin: "https://chopin.test" },
				body: JSON.stringify({ title: "No" }),
			},
		));
		expect(viewer!.status).toBe(403);

		github.repo = { ...github.repo, permissions: { pull: true, push: true, admin: false } };
		let csrf = await router.handle(request(
			"/api/repositories/octo-org/score/channels",
			cookie,
			{
				method: "POST",
				headers: { origin: "https://evil.test" },
				body: JSON.stringify({ title: "No" }),
			},
		));
		expect(csrf!.status).toBe(403);
	});

	it("paginates opaquely and rejects malformed cursors", async () => {
		let { router, storage, cookie, now } = await setup();
		let ids = [
			"019c1234-1234-5123-8123-123456789abc",
			"119c1234-1234-4123-8123-123456789abc",
			"219c1234-1234-5123-8123-123456789abc",
		];
		for (let [index, id] of ids.entries()) {
			await storage.channels.create({
				id,
				repositoryId: "R_score",
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: `Channel ${index}`,
				createdBy: "U_octocat",
				now,
			});
		}
		let first = await router.handle(request(
			"/api/repositories/octo-org/score/channels?limit=1",
			cookie,
		));
		let page = await first!.json();
		expect(page.channels).toHaveLength(1);
		expect(page.channels[0].id).toBe(ids[0]);
		expect(page.nextCursor).toBeString();
		let second = await router.handle(request(
			`/api/repositories/octo-org/score/channels?limit=1&cursor=${page.nextCursor}`,
			cookie,
		));
		let secondPage = await second!.json();
		expect(secondPage.channels[0].id).toBe(ids[1]);
		expect(secondPage.nextCursor).toBeString();
		let third = await router.handle(request(
			`/api/repositories/octo-org/score/channels?limit=1&cursor=${secondPage.nextCursor}`,
			cookie,
		));
		expect((await third!.json()).channels[0].id).toBe(ids[2]);
		let bad = await router.handle(request(
			"/api/repositories/octo-org/score/channels?cursor=not-json",
			cookie,
		));
		expect(bad!.status).toBe(400);
	});

	it("refuses a channel whose stored repository id no longer matches", async () => {
		let { router, storage, github, cookie, now } = await setup();
		let channel = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_other",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Hidden",
			createdBy: "U_octocat",
			now,
		});
		github.repo = { ...github.repo, id: "R_score" };
		let response = await router.handle(request(`/api/channels/${channel.id}`, cookie));
		expect(response!.status).toBe(404);
	});

	it("lists a readable document's editing sessions and serves each one's source", async () => {
		let { router, storage, github, cookie, now } = await setup();
		let channel = await createChannel(storage, now, "History");
		let record = (revision: number, minutes: number, authorId?: string) =>
			storage.versions.record({
				channelId: channel.id,
				...(authorId ? { authorId } : {}),
				revision,
				source: `# Plan ${revision}\n`,
				sourceHash: `hash-${revision}`,
				now: new Date(now.getTime() + minutes * 60_000),
				idleMs: 10 * 60_000,
			});
		let first = await record(1, 1, "U_hubot");
		await record(2, 2);

		let listed = await router.handle(request(`/api/channels/${channel.id}/versions`, cookie));
		expect(listed!.status).toBe(200);
		let body = await listed!.json();
		expect(body.created).toEqual({
			at: now.toISOString(),
			author: { login: "octocat", avatarUrl: "avatar" },
		});
		expect(body.versions.map((version: { revision: number }) => version.revision)).toEqual([2, 1]);
		expect(body.versions[0].author).toBeUndefined();
		expect(body.versions[0].authors).toEqual([]);
		expect(body.versions[1].author).toEqual({ login: "hubot", avatarUrl: "avatar" });
		expect(body.versions[1].authors).toEqual([{ login: "hubot", avatarUrl: "avatar" }]);
		// People editing together are one session, with everyone in it.
		await storage.versions.record({
			channelId: channel.id,
			authorIds: ["U_hubot", "U_octocat"],
			revision: 3,
			source: "# Plan 3\n",
			sourceHash: "hash-3",
			now: new Date(now.getTime() + 3 * 60_000),
			idleMs: 10 * 60_000,
		});
		let together = await (await router.handle(
			request(`/api/channels/${channel.id}/versions`, cookie),
		))!.json();
		expect(together.versions[0]).toMatchObject({
			revision: 3,
			author: { login: "hubot", avatarUrl: "avatar" },
			authors: [{ login: "hubot", avatarUrl: "avatar" }, { login: "octocat", avatarUrl: "avatar" }],
		});

		let version = await router.handle(
			request(`/api/channels/${channel.id}/versions/${first!.id}`, cookie),
		);
		expect(await version!.json()).toMatchObject({ revision: 1, source: "# Plan 1\n" });
		let unknown = await router.handle(
			request(`/api/channels/${channel.id}/versions/${crypto.randomUUID()}`, cookie),
		);
		expect(unknown!.status).toBe(404);

		expect((await router.handle(request(`/api/channels/${channel.id}/versions`)))!.status)
			.toBe(401);
		github.repo = { ...github.repo, permissions: { pull: false, push: false, admin: false } };
		let denied = await router.handle(
			request(`/api/channels/${channel.id}/versions/${first!.id}`, cookie),
		);
		expect(denied!.status).toBe(404);
	});

	it("asks for summaries of the newest sessions that have none", async () => {
		let { router, storage, cookie, now, summaryRequests } = await setup();
		let channel = await createChannel(storage, now, "Summaries");
		let record = (revision: number, minutes: number, authorId?: string) =>
			storage.versions.record({
				channelId: channel.id,
				...(authorId ? { authorId } : {}),
				revision,
				source: `# Plan ${revision}\n`,
				sourceHash: `hash-${revision}`,
				now: new Date(now.getTime() + minutes * 60_000),
				idleMs: 10 * 60_000,
			});
		let first = await record(1, 1, "U_hubot");
		let second = await record(2, 2);
		await storage.versions.summarize({
			channelId: channel.id,
			id: first!.id,
			sourceHash: "hash-1",
			summary: "Started the plan",
		});
		let ask = () =>
			router.handle(
				request(`/api/channels/${channel.id}/version-summaries`, cookie, {
					method: "POST",
					headers: { origin: "https://chopin.test" },
				}),
			);

		expect(await (await ask())!.json()).toEqual({ state: "pending" });
		// Asked for whoever opened History, on whose AI accounts they are written.
		expect(summaryRequests).toEqual([{
			id: channel.id,
			versions: [{ id: second!.id, sourceHash: "hash-2" }],
			by: { userId: "U_octocat", handle: "octocat" },
		}]);
		let listed = await (await router.handle(
			request(`/api/channels/${channel.id}/versions`, cookie),
		))!.json();
		expect(listed.versions[1].summary).toBe("Started the plan");

		await storage.versions.summarize({
			channelId: channel.id,
			id: second!.id,
			sourceHash: "hash-2",
			summary: "Retitled it",
		});
		expect(await (await ask())!.json()).toEqual({ state: "complete" });
		expect(summaryRequests).toHaveLength(1);
	});

	it("says summaries that would be written on the asker's AI accounts can't be, for want of one", async () => {
		let { router, storage, cookie, now, summaries } = await setup();
		let channel = await createChannel(storage, now, "No account");
		await storage.versions.record({
			channelId: channel.id,
			revision: 1,
			source: "# Plan\n",
			sourceHash: "hash-1",
			now,
			idleMs: 10 * 60_000,
		});
		summaries.answer = "no-ai-account";
		let asked = await router.handle(
			request(`/api/channels/${channel.id}/version-summaries`, cookie, {
				method: "POST",
				headers: { origin: "https://chopin.test" },
			}),
		);
		expect(await asked!.json()).toEqual({ state: "unavailable", reason: "no-ai-account" });
	});

	it("restores an earlier session for a writer and refuses everyone else", async () => {
		let { router, storage, github, cookie, now, versionRestores } = await setup();
		let channel = await createChannel(storage, now, "Restorable");
		let version = await storage.versions.record({
			channelId: channel.id,
			revision: 1,
			source: "# Earlier\n",
			sourceHash: "hash-1",
			now,
			idleMs: 10 * 60_000,
		});
		let restore = (versionId: string, origin = "https://chopin.test") =>
			router.handle(
				request(`/api/channels/${channel.id}/versions/${versionId}/restore`, cookie, {
					method: "POST",
					headers: { origin },
				}),
			);

		expect((await restore(version!.id, "https://elsewhere.test"))!.status).toBe(403);
		expect((await restore(crypto.randomUUID()))!.status).toBe(404);
		let restored = await restore(version!.id);
		expect(restored!.status).toBe(200);
		expect(await restored!.json()).toEqual({ revision: 7 });
		expect(versionRestores).toEqual([{
			id: channel.id,
			source: "# Earlier\n",
			author: "U_octocat",
		}]);

		github.repo = { ...github.repo, permissions: { pull: true, push: false, admin: false } };
		expect((await restore(version!.id))!.status).toBe(403);
		expect(versionRestores).toHaveLength(1);
	});

	it("lets an editor explicitly release the Copilot owner", async () => {
		let { router, storage, cookie, sessionId, reset, now } = await setup();
		let channel = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Reset",
			createdBy: "U_octocat",
			now,
		});
		await storage.channels.claimAgentOwner(channel.id, sessionId, now);
		let response = await router.handle(request(
			`/api/channels/${channel.id}/agent/reset`,
			cookie,
			{ method: "POST", headers: { origin: "https://chopin.test" } },
		));
		expect(response!.status).toBe(204);
		expect(reset).toEqual([channel.id]);
		expect((await storage.collaboration.load(channel.id, now))!.agent!.ownerSessionId)
			.toBeUndefined();
		// Kept, so a machine's Planner of it starts afresh on a new disk.
		expect(await storage.channels.plannerReset(channel.id)).toBeInstanceOf(Date);
	});

	describe("GitHub references", () => {
		function references(channelId: string, refs: string[]) {
			let query = refs.map(ref => `ref=${encodeURIComponent(ref)}`).join("&");
			return `/api/channels/${channelId}/github-references?${query}`;
		}

		it("requires a session and read access to the document's repository", async () => {
			let { router, storage, github, referenceSource, cookie, now } = await setup();
			let channel = await createChannel(storage, now, "Pills");
			let path = references(channel.id, ["octo-org/score/pull/1"]);
			expect((await router.handle(request(path)))!.status).toBe(401);

			github.repo = { ...github.repo, permissions: { pull: false, push: false, admin: false } };
			expect((await router.handle(request(path, cookie)))!.status).toBe(404);
			github.repo = { ...github.repo, permissions: { pull: true, push: false, admin: false } };
			github.affiliated = false;
			expect((await router.handle(request(path, cookie)))!.status).toBe(404);
			expect(
				(await router.handle(request(references(crypto.randomUUID(), ["a/b/pull/1"]), cookie)))!
					.status,
			).toBe(404);
			expect(referenceSource.fetched).toEqual([]);
		});

		it("summarizes installed references and hides everything else", async () => {
			let { router, storage, referenceSource, cookie, now } = await setup();
			let channel = await createChannel(storage, now, "Pills");
			let response = await router.handle(request(
				references(channel.id, [
					"octo-org/score/pull/1",
					"octo-org/tools/pull/2",
					"octo-org/score/issues/3",
					"octo-org/secret/pull/4",
					"elsewhere/score/pull/5",
					"octo-org/score/pull/1",
				]),
				cookie,
			));
			expect(response!.status).toBe(200);
			expect(response!.headers.get("cache-control")).toBe("no-store");
			let body = await response!.json();
			expect(Object.keys(body.references)).toHaveLength(5);
			expect(body.references["octo-org/score/pull/1"]).toMatchObject({
				status: "ok",
				summary: { kind: "pull", number: 1, state: "open" },
			});
			expect(body.references["octo-org/tools/pull/2"].status).toBe("ok");
			expect(body.references["octo-org/score/issues/3"]).toEqual({ status: "unavailable" });
			expect(body.references["octo-org/secret/pull/4"]).toEqual({ status: "unavailable" });
			expect(body.references["elsewhere/score/pull/5"]).toEqual({ status: "unavailable" });
			expect(referenceSource.fetched.map(call => call.path).sort()).toEqual([
				"octo-org/score/issues/3",
				"octo-org/score/pull/1",
				"octo-org/tools/pull/2",
			]);

			referenceSource.rateLimited = true;
			let limited = await router.handle(request(
				references(channel.id, ["octo-org/score/pull/9"]),
				cookie,
			));
			expect((await limited!.json()).references["octo-org/score/pull/9"]).toEqual({
				status: "rate-limited",
			});
		});

		it("rejects empty, oversized and malformed batches", async () => {
			let { router, storage, referenceSource, cookie, now } = await setup();
			let channel = await createChannel(storage, now, "Pills");
			let twenty = Array.from({ length: 20 }, (_, index) => `octo-org/score/pull/${index + 1}`);
			for (
				let refs of [
					[],
					[...twenty, "octo-org/score/pull/21"],
					["https://github.com/octo-org/score/pull/1"],
					["octo-org/score/pulls/1"],
					["octo-org/score/pull/1", "octo-org/score/commit/abc"],
				]
			) {
				let response = await router.handle(request(references(channel.id, refs), cookie));
				expect(response!.status).toBe(400);
			}
			expect(referenceSource.fetched).toEqual([]);
			let full = await router.handle(request(references(channel.id, twenty), cookie));
			expect(full!.status).toBe(200);
		});

		it("serves a cached summary to another user only after their own access check", async () => {
			let { router, storage, referenceSource, cookie, otherCookie, now } = await setup();
			let channel = await createChannel(storage, now, "Pills");
			let path = references(channel.id, ["octo-org/tools/pull/2"]);
			let first = await router.handle(request(path, cookie));
			expect((await first!.json()).references["octo-org/tools/pull/2"].status).toBe("ok");

			referenceSource.access.set("ghu_hubot", new Set(["score"]));
			let denied = await router.handle(request(path, otherCookie));
			expect(denied!.status).toBe(200);
			expect((await denied!.json()).references["octo-org/tools/pull/2"]).toEqual({
				status: "unavailable",
			});

			referenceSource.access.set("ghu_hubot", new Set(["score", "tools"]));
			let allowed = await router.handle(request(path, otherCookie));
			expect((await allowed!.json()).references["octo-org/tools/pull/2"].status).toBe("ok");
			expect(referenceSource.fetched).toEqual([{
				token: "ghu_user",
				path: "octo-org/tools/pull/2",
			}]);
		});
	});
});
