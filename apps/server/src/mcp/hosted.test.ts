import { Machines } from "../auth/machines";
import { describe, expect, it, spyOn } from "bun:test";
import * as dialectParse from "@chopin/dialect/parse";
import { $getRoot, $isParagraphNode, $isTextNode } from "lexical";
import * as Y from "yjs";

import { ulid } from "@chopin/dialect";

import { Sessions } from "../auth/session";
import { Admission } from "../auth/admission";
import { GitHubError } from "../github/client";
import { handler } from "../mcp";
import * as Room from "../plan/room";
import * as Service from "../plan/service";
import * as Rooms from "../rooms";
import { MemoryStorage } from "../storage/memory/adapter";
import { storedQuestion } from "../testing/plan";
import { implementationGraphs } from "../tasks/plan-graphs";
import { hosted } from "./hosted";
import { deterministicChannelId } from "../channels/id";
import { testLease } from "../storage/contract-support";

import type { Server } from "bun";
import type { HostedAuth } from "../auth/routes";
import type {
	GitHub,
	GitHubTokenGrant,
	GitHubUser,
	InstallationPage,
	Repository,
	RepositoryPage,
} from "../github/client";
import type { CreateDocumentInput } from "../mcp";
import type { JsonValue } from "../storage/model";
import type { Socket, SocketData } from "../wire";
import type { PlannerInvocation } from "./hosted";

let creation: CreateDocumentInput = {
	idempotencyKey: "create-plan-1",
	fingerprint: "request-1",
	repository: "octo-org/score",
	baseBranch: "main",
	baseCommit: "0123456789abcdef0123456789abcdef01234567",
	title: "Created plan",
	brief: {
		goal: "Create a collaborative plan.",
		constraints: ["Keep the source canonical."],
		settledDecisions: ["Use hosted storage."],
		openQuestions: ["Who reviews the rollout?"],
		repositoryFindings: ["The repository uses Bun."],
	},
	plan: "# Created\n",
};

let claimTask = {
	id: "claim",
	title: "Claim the graph",
	context: "The graph and run share one durable sidecar.",
	goal: "Lock approved work for one external session.",
	acceptance: ["The graph locks.", "The run is durable."],
	dependsOn: [],
};

function createdDocument(id: string) {
	return {
		id,
		title: "Created",
		brief: creation.brief,
		source: creation.plan,
		revision: 0,
	};
}

class GitHubBoundary implements GitHub {
	readonly userTokens: string[] = [];
	readonly repositoryCalls: Array<{ token: string; owner: string; name: string }> = [];
	/** The commits GitHub has, in every repository. */
	readonly commits = new Set<string>();
	accessible = true;
	repositoryValue: Repository = {
		id: "R_score",
		owner: "octo-org",
		name: "score",
		fullName: "octo-org/score",
		private: true,
		url: "https://github.test/octo-org/score",
		defaultBranch: "main",
		permissions: { pull: true, push: false, admin: false },
	};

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
		this.userTokens.push(token);
		if (token === "denied") throw new GitHubError("bad credentials", 401);
		return { id: `U_${token}`, login: token, avatarUrl: "https://github.test/avatar" };
	}

	async organizationMembership() {
		return undefined;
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

	async repository(token: string, owner: string, name: string): Promise<Repository> {
		this.repositoryCalls.push({ token, owner, name });
		if (!this.accessible) throw new GitHubError("repository not found", 404);
		return this.value(owner, name);
	}

	async repositoryAccess(): Promise<Repository | undefined> {
		throw new Error("installation-gated access must not be used by MCP");
	}

	async hasCommit(_token: string, _owner: string, _name: string, sha: string): Promise<boolean> {
		return this.commits.has(sha);
	}

	invalidate(): void {}

	private value(owner: string, name: string): Repository {
		return {
			...this.repositoryValue,
			owner,
			name,
			fullName: `${owner}/${name}`,
			url: `https://github.test/${owner}/${name}`,
		};
	}
}

function grant(accessToken: string): GitHubTokenGrant {
	return {
		accessToken,
		accessExpiresIn: 28_800,
		refreshToken: "refresh-token",
		refreshExpiresIn: 15_897_600,
	};
}

function setup() {
	let now = new Date("2026-08-17T12:00:00.000Z");
	let storage = new MemoryStorage();
	let github = new GitHubBoundary();
	let key = new Uint8Array(32).fill(3);
	let config = {
		origin: "https://chopin.test",
		appSlug: "chopin-test",
		clientId: "client-id",
		clientSecret: "client-secret",
		encryptionKey: key,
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
	return { auth, github, now, storage };
}

function request(authorization?: string | Headers): Request {
	let headers = authorization instanceof Headers
		? authorization
		: authorization
		? new Headers({ authorization })
		: undefined;
	return new Request("https://chopin.test/mcp", { headers });
}

function call(mcp: (request: Request) => Promise<Response>, body: unknown, session?: string) {
	return mcp(
		new Request("https://chopin.test/mcp", {
			method: "POST",
			headers: {
				authorization: "Bearer allowed",
				...(session ? { "mcp-session-id": session } : {}),
			},
			body: JSON.stringify(body),
		}),
	);
}

async function code(response: Response): Promise<string> {
	return (await response.json()).result.structuredContent.code;
}

async function plan(context: ReturnType<typeof setup>) {
	await context.storage.users.put({
		id: "U_allowed",
		login: "allowed",
		avatarUrl: "",
		now: context.now,
	});
	let channel = await context.storage.channels.create({
		id: crypto.randomUUID(),
		repositoryId: "R_score",
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: "Release readiness",
		createdBy: "U_allowed",
		now: context.now,
	});
	let lease = await context.storage.leases.acquire("writer", "mcp-test", 60_000);
	if (!lease) throw new Error("could not acquire test lease");
	let server = { publish() {} } as unknown as Server<SocketData>;
	let backend: Service.Backend = {
		storage: context.storage,
		lease: () => lease,
		fatal: err => {
			throw err;
		},
	};
	return { channel, lease, server, plan: await Service.open(channel.id, backend, server) };
}

describe("the hosted MCP adapter", () => {
	it("tells sidebars about a document create_document made, once, not on a replay", async () => {
		let context = setup();
		context.github.repositoryValue.permissions.push = true;
		let lease = (await context.storage.leases.acquire("writer", "announce-create", 60_000))!;
		let created: string[] = [];
		let adapter = hosted(context.auth, { lease: () => lease }, {
			onChannelCreated: channel => created.push(`${channel.repositoryId} ${channel.id}`),
		});
		let caller = (await adapter.caller(request("Bearer allowed")))!;
		expect(await adapter.create!.create(caller, creation, "linux")).toMatchObject({
			kind: "created",
		});
		let id = deterministicChannelId("R_score", creation.idempotencyKey);
		expect(created).toEqual([`R_score ${id}`]);
		expect(await adapter.create!.create(caller, creation, "linux")).toMatchObject({
			kind: "replayed",
		});
		expect(created).toEqual([`R_score ${id}`]);
	});

	it("never recreates an import deleted after its durable replay was read", async () => {
		let context = setup();
		context.github.repositoryValue.permissions.push = true;
		let initial = hosted(context.auth);
		let caller = (await initial.caller(request("Bearer allowed")))!;
		let created = await initial.create!.create(caller, creation, "linux");
		expect(created.kind).toBe("created");
		let id = deterministicChannelId("R_score", creation.idempotencyKey);
		let load = context.storage.collaboration.load;
		let deleted = false;
		context.storage.collaboration.load = async (channelId, now) => {
			let snapshot = await load(channelId, now);
			if (channelId === id && snapshot && !deleted) {
				deleted = true;
				await context.storage.channels.delete({ id, lease: await testLease(context.storage) });
			}
			return snapshot;
		};
		let api = hosted(context.auth);
		expect(await api.create!.create(caller, creation, "linux")).toMatchObject({ kind: "replayed" });
		expect(await context.storage.channels.get(id)).toBeUndefined();
	});

	it("offers invoke_planner in hosted and local configuration, passing the caller and any live login", async () => {
		for (let local of [false, true]) {
			let context = setup();
			if (local) {
				context.auth.config.local = {
					installation: "local",
					credentialsDir: "/tmp/unused",
					port: 8795,
				};
			}
			context.github.repositoryValue.permissions.push = true;
			let opened = await plan(context);
			let started: PlannerInvocation[] = [];
			let refusal: "planner-owner-unavailable" | undefined;
			let adapter = hosted(context.auth, undefined, {
				async invokePlanner(input) {
					started.push(input);
					return refusal;
				},
			});
			let caller = (await adapter.caller(request("Bearer allowed")))!;
			let input = { id: opened.channel.id, instruction: "  Review this.\n" };
			try {
				expect(hosted(context.auth).invoke).toBeUndefined();
				let listed = await handler(adapter)(
					new Request("https://chopin.test/mcp", {
						method: "POST",
						headers: { authorization: "Bearer allowed" },
						body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
					}),
				);
				expect((await listed.json()).result.tools.map((tool: { name: string }) => tool.name))
					.toContain("invoke_planner");
				await context.storage.users.put({
					id: "U_other",
					login: "other",
					avatarUrl: "",
					now: context.now,
				});
				await context.auth.sessions.issue("U_other", grant("another-browser"));
				expect(await adapter.invoke!.invoke(caller, input)).toEqual({
					kind: "invoked",
					document: {
						id: opened.channel.id,
						title: opened.channel.title,
						url: "https://chopin.test/documents/octo-org/score/release-readiness",
					},
				});
				expect(started[0]).toMatchObject({
					instruction: input.instruction,
					user: { id: caller.user.id, login: caller.user.login },
					channel: { id: opened.channel.id },
				});
				expect(started[0]!.session).toBeUndefined();
				expect(Object.hasOwn(started[0]!, "checkout")).toBe(false);
				let session = await context.auth.sessions.issue(caller.user.id, grant("browser-token"));
				refusal = "planner-owner-unavailable";
				expect(await adapter.invoke!.invoke(caller, input)).toEqual({
					kind: "refused",
					code: "planner-owner-unavailable",
				});
				expect(started[1]).toMatchObject({
					session: { session: { id: session.id }, user: { id: caller.user.id } },
				});
				expect(Object.hasOwn(started[1]!, "system")).toBe(false);
				refusal = undefined;
				await adapter.invoke!.invoke(caller, { ...input, as: "system" });
				expect(started[2]).toMatchObject({ instruction: input.instruction, system: true });
			} finally {
				await Service.close(opened.plan);
			}
		}
	});

	it("tells an invocation with no attached Planner how to attach one, naming the document URL", async () => {
		let context = setup();
		context.github.repositoryValue.permissions.push = true;
		let opened = await plan(context);
		let adapter = hosted(context.auth, undefined, {
			invokePlanner: async () => "planner-not-attached",
		});
		let caller = (await adapter.caller(request("Bearer allowed")))!;
		try {
			expect(
				await adapter.invoke!.invoke(caller, { id: opened.channel.id, instruction: "Plan it." }),
			).toEqual({
				kind: "refused",
				code: "planner-not-attached",
				message: "This session has no agent client yet, so this message wasn't sent. Connect "
					+ "an agent client to https://chopin.test/documents/octo-org/score/release-readiness "
					+ "over the agent connection, from a checkout of octo-org/score.",
			});
		} finally {
			await Service.close(opened.plan);
		}
	});

	it("passes a URL invocation's checkout through unverified for the harness to judge", async () => {
		let context = setup();
		context.github.repositoryValue.permissions.admin = true;
		let opened = await plan(context);
		let started: PlannerInvocation[] = [];
		let adapter = hosted(context.auth, undefined, {
			async invokePlanner(input) {
				started.push(input);
				return undefined;
			},
		});
		try {
			let caller = (await adapter.caller(request("Bearer allowed")))!;
			let input = {
				id: "https://chopin.test/documents/octo-org/score/release-readiness",
				instruction: "Review",
				checkout: "/does-not-exist",
			};
			expect(await adapter.invoke!.invoke(caller, input)).toMatchObject({
				kind: "invoked",
				document: { id: opened.channel.id, url: input.id },
			});
			expect(started).toHaveLength(1);
			expect(started[0]).toMatchObject({
				checkout: "/does-not-exist",
				instruction: input.instruction,
				repository: { id: "R_score", owner: "octo-org", name: "score" },
			});
		} finally {
			await Service.close(opened.plan);
		}
	});

	it("refuses unavailable, forbidden, archived and deleting documents before starting a Planner", async () => {
		let context = setup();
		let opened = await plan(context);
		let calls = 0;
		let deleting = false;
		let callbacks = {
			async invokePlanner() {
				calls++;
				return undefined;
			},
			isChannelDeleting: () => deleting,
		};
		let adapter = hosted(context.auth, undefined, callbacks);
		let caller = (await adapter.caller(request("Bearer allowed")))!;
		let invoke = (id = opened.channel.id) =>
			adapter.invoke!.invoke(caller, { id, instruction: "Review" });
		try {
			expect(await invoke(crypto.randomUUID())).toEqual({
				kind: "refused",
				code: "document-unavailable",
			});
			expect(await invoke()).toEqual({ kind: "refused", code: "repository-forbidden" });
			context.github.repositoryValue.permissions.push = true;
			context.github.repositoryValue.permissions.pull = false;
			expect(await invoke()).toEqual({ kind: "refused", code: "repository-forbidden" });
			context.github.repositoryValue.permissions.pull = true;
			deleting = true;
			expect(await invoke()).toEqual({ kind: "refused", code: "document-unavailable" });
			deleting = false;
			await context.storage.channels.archive({
				id: opened.channel.id,
				now: context.now,
				lease: await testLease(context.storage),
			});
			expect(await invoke()).toEqual({ kind: "refused", code: "document-archived" });
			expect(calls).toBe(0);
		} finally {
			await Service.close(opened.plan);
		}
	});

	it("accepts exactly one bearer token and validates its GitHub identity per request", async () => {
		let { auth, github } = setup();
		let adapter = hosted(auth);
		let duplicate = new Headers();
		duplicate.append("authorization", "Bearer first");
		duplicate.append("authorization", "Bearer second");

		expect(await adapter.caller(request())).toBeUndefined();
		expect(await adapter.caller(request("Basic token"))).toBeUndefined();
		expect(await adapter.caller(request(duplicate))).toBeUndefined();
		expect(await adapter.caller(request("Bearer denied"))).toBeUndefined();
		let allowed = request("Bearer allowed");
		expect(await adapter.caller(allowed)).toEqual({
			oauthToken: "allowed",
			signal: allowed.signal,
			user: {
				id: "U_allowed",
				login: "allowed",
				avatarUrl: "https://github.test/avatar",
			},
		});
		expect(await adapter.caller(request("bearer allowed"))).toBeDefined();
		expect(await adapter.caller(request("Bearer token+/=="))).toBeDefined();
		expect(github.userTokens).toEqual(["denied", "allowed", "token+/=="]);
	});

	it("lists every channel under the currently readable repository node id", async () => {
		let { auth, github, now, storage } = setup();
		let adapter = hosted(auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");

		expect(await adapter.documents.list(caller, "octo-org/score")).toEqual([]);
		await storage.users.put({ id: "U_allowed", login: "allowed", avatarUrl: "", now });
		for (let index = 0; index < 101; index++) {
			await storage.channels.create({
				id: crypto.randomUUID(),
				repositoryId: "R_score",
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: `Plan ${String(index).padStart(3, "0")}`,
				createdBy: "U_allowed",
				now,
			});
		}
		await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_foreign",
			repositoryOwner: "elsewhere",
			repositoryName: "private",
			title: "Foreign title",
			createdBy: "U_allowed",
			now,
		});
		let listed = await adapter.documents.list(caller, "octo-org/score");
		if (listed === "forbidden") throw new Error("readable repository was forbidden");
		expect(listed).toHaveLength(101);
		expect(listed.map(document => document.title)).not.toContain("Foreign title");
		expect(github.repositoryCalls).toContainEqual({
			token: "allowed",
			owner: "octo-org",
			name: "score",
		});

		github.repositoryValue = {
			...github.repositoryValue,
			permissions: { pull: false, push: true, admin: false },
		};
		expect(await adapter.documents.list(caller, "octo-org/score")).toBe("forbidden");
		github.accessible = false;
		expect(await adapter.documents.list(caller, "octo-org/score")).toBe("forbidden");
	});

	it("archives, lists, reads, and restores documents through storage fallback", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let opened = await plan(context);
		await Service.close(opened.plan);
		let lease = await testLease(context.storage);
		let adapter = hosted(context.auth, { lease: () => lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.archive || !adapter.restore) {
			throw new Error("hosted archive adapter is unavailable");
		}
		let locator = "/documents/octo-org/score/release-readiness";

		let archived = await adapter.archive.archive(caller, locator);
		expect(archived).toMatchObject({
			kind: "archived",
			document: { id: opened.channel.id, title: "Release readiness" },
		});
		if (archived.kind !== "archived") throw new Error("test document was not archived");
		expect(archived.document.archivedAt).toBeString();
		expect(await adapter.archive.archive(caller, opened.channel.id)).toEqual({
			kind: "unchanged",
			document: archived.document,
		});
		expect(await adapter.documents.list(caller, "octo-org/score")).toEqual([]);
		expect(await adapter.documents.list(caller, "octo-org/score", true)).toEqual([
			archived.document,
		]);
		expect(await adapter.documents.read(caller, opened.channel.id)).toMatchObject({
			id: opened.channel.id,
			archivedAt: archived.document.archivedAt,
		});

		let restored = await adapter.restore.restore(caller, locator);
		expect(restored).toEqual({
			kind: "restored",
			document: { id: opened.channel.id, title: "Release readiness" },
		});
		expect(await adapter.restore.restore(caller, opened.channel.id)).toEqual({
			kind: "unchanged",
			document: { id: opened.channel.id, title: "Release readiness" },
		});
	});

	it("coordinates archive callbacks after direct GitHub authorization", async () => {
		let context = setup();
		let opened = await plan(context);
		await Service.close(opened.plan);
		let deleting = false;
		let transitions: string[] = [];
		let adapter = hosted(context.auth, undefined, {
			archiveChannel: async (channelId, now) => {
				transitions.push(`archive:${channelId}`);
				return context.storage.channels.archive({
					id: channelId,
					now,
					lease: await testLease(context.storage),
				});
			},
			isChannelDeleting: channelId => deleting && channelId === opened.channel.id,
			restoreChannel: async (channelId, now) => {
				transitions.push(`restore:${channelId}`);
				return context.storage.channels.restore({ id: channelId, now });
			},
		});
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.archive || !adapter.rename || !adapter.restore) {
			throw new Error("hosted archive adapter is unavailable");
		}

		expect(await adapter.archive.archive(caller, opened.channel.id)).toEqual({
			kind: "forbidden",
		});
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: false, push: true, admin: false },
		};
		expect(await adapter.archive.archive(caller, opened.channel.id)).toEqual({
			kind: "unavailable",
		});
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		expect(await adapter.archive.archive(caller, crypto.randomUUID())).toEqual({
			kind: "unavailable",
		});
		deleting = true;
		expect(await adapter.archive.archive(caller, opened.channel.id)).toEqual({
			kind: "unavailable",
		});
		expect(
			await adapter.rename.rename(caller, {
				id: opened.channel.id,
				title: "Unavailable rename",
			}),
		).toEqual({ kind: "unavailable" });
		deleting = false;
		expect(await adapter.archive.archive(caller, opened.channel.id)).toMatchObject({
			kind: "archived",
		});
		expect(await adapter.restore.restore(caller, opened.channel.id)).toMatchObject({
			kind: "restored",
		});
		expect(transitions).toEqual([
			`archive:${opened.channel.id}`,
			`restore:${opened.channel.id}`,
		]);
	});

	it("creates a durable repository channel for a caller with write access", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let lease = (await context.storage.leases.acquire("writer", "create-rename", 60_000))!;
		let adapter = hosted(context.auth, { lease: () => lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");
		if (!adapter.create) throw new Error("hosted creation adapter is unavailable");

		let result = await adapter.create.create(caller, creation, "linux");
		expect(result.kind).toBe("created");
		if (result.kind !== "created") return;
		expect(result.document.id[14]).toBe("5");
		let expected = {
			...createdDocument(result.document.id),
			url: "/documents/octo-org/score/created",
		};
		expect(result.document).toEqual(expected);
		let stored = await context.storage.collaboration.load(result.document.id, context.now);
		if (!stored) throw new Error("created channel was not stored");
		expect(await Service.readStored(stored)).toMatchObject({
			creation: {
				brief: creation.brief,
				origin: expect.objectContaining({
					idempotencyKey: creation.idempotencyKey,
					fingerprint: creation.fingerprint,
				}),
			},
		});
		expect(await adapter.documents.read(caller, result.document.id)).toEqual(expected);
		expect(await adapter.documents.read(caller, result.document.url)).toEqual(expected);
		expect(await adapter.documents.read(caller, `/channels/${result.document.id}`))
			.toEqual(expected);
		expect(
			await adapter.documents.read(caller, `https://chopin.test/channels/${result.document.id}`),
		).toEqual(expected);

		if (!adapter.rename) throw new Error("hosted rename adapter is unavailable");
		await adapter.rename.rename(caller, { id: result.document.id, title: "Launch plan" });
		expect(await adapter.documents.read(caller, result.document.url)).toEqual({
			...expected,
			source: "# Launch plan\n",
			revision: 1,
			title: "Launch plan",
			url: "/documents/octo-org/score/launch-plan",
		});
	});

	it("renames the authored title with current write access and announces real changes", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		await context.storage.users.put({
			id: "U_allowed",
			login: "allowed",
			avatarUrl: "",
			now: context.now,
		});
		let channel = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Release plan",
			createdBy: "U_allowed",
			now: context.now,
		});
		let announcements: string[] = [];
		let lease = (await context.storage.leases.acquire("writer", "rename", 60_000))!;
		let adapter = hosted(context.auth, { lease: () => lease }, {
			onChannelRenamed: renamed => announcements.push(renamed.title),
		});
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.rename) throw new Error("hosted rename adapter is unavailable");

		let renamed = await adapter.rename.rename(caller, { id: channel.id, title: "Launch plan" });
		expect(renamed).toEqual({
			kind: "renamed",
			document: { id: channel.id, title: "Launch plan" },
		});
		expect((await context.storage.channels.get(channel.id))!.revision).toBe(channel.revision + 2);
		expect((await context.storage.collaboration.load(channel.id, context.now))?.snapshot?.source)
			.toBe("# Launch plan\n");
		expect(announcements).toEqual(["Launch plan"]);

		let repeated = await adapter.rename.rename(caller, { id: channel.id, title: "Launch plan" });
		expect(repeated.kind).toBe("unchanged");
		expect(announcements).toEqual(["Launch plan"]);

		await context.storage.channels.archive({
			id: channel.id,
			now: context.now,
			lease: await testLease(context.storage),
		});
		expect(await adapter.rename.rename(caller, { id: channel.id, title: "Archived plan" }))
			.toEqual({ kind: "archived" });
		expect(announcements).toEqual(["Launch plan"]);
	});

	it("refuses MCP renames without write access and allows duplicate display titles", async () => {
		let context = setup();
		await context.storage.users.put({
			id: "U_allowed",
			login: "allowed",
			avatarUrl: "",
			now: context.now,
		});
		let first = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Release plan",
			createdBy: "U_allowed",
			now: context.now,
		});
		await context.storage.channels.create({
			...first,
			id: crypto.randomUUID(),
			title: "Launch plan",
			now: context.now,
		});
		let lease = (await context.storage.leases.acquire("writer", "rename", 60_000))!;
		let adapter = hosted(context.auth, { lease: () => lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.rename) throw new Error("hosted rename adapter is unavailable");

		expect(await adapter.rename.rename(caller, { id: first.id, title: "Blocked" })).toEqual({
			kind: "forbidden",
		});
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		expect(await adapter.rename.rename(caller, { id: first.id, title: "launch PLAN" })).toEqual({
			kind: "renamed",
			document: { id: first.id, title: "launch PLAN" },
		});
		context.github.accessible = false;
		expect(await adapter.rename.rename(caller, { id: first.id, title: "Hidden" })).toEqual({
			kind: "unavailable",
		});
	});

	it("stores an uploaded image once under its hash for a document writer", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		await context.storage.users.put({
			id: "U_owner",
			login: "owner",
			avatarUrl: "",
			now: context.now,
		});
		let channel = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Release plan",
			createdBy: "U_owner",
			now: context.now,
		});
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.upload) throw new Error("hosted image upload is unavailable");
		let bytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]);
		let hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
		let locator = "/documents/octo-org/score/release-plan";
		let input = { id: locator, mimeType: "image/gif", bytes } as const;

		let uploaded = await adapter.upload.upload(caller, input);
		expect(uploaded).toEqual({ kind: "uploaded", path: `/images/${hash}.gif` });
		expect(await adapter.upload.upload(caller, { ...input, id: channel.id })).toEqual(uploaded);
		expect(await context.storage.images.channels(hash)).toEqual([channel.id]);
		expect(await context.storage.images.get(channel.id, hash)).toMatchObject({
			mimeType: "image/gif",
			bytes,
			size: bytes.byteLength,
			uploadedBy: "U_allowed",
		});
	});

	it("refuses image uploads to readers, archived, deleting and missing documents", async () => {
		let context = setup();
		await context.storage.users.put({
			id: "U_owner",
			login: "owner",
			avatarUrl: "",
			now: context.now,
		});
		let channel = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Release plan",
			createdBy: "U_owner",
			now: context.now,
		});
		let deleting = new Set<string>();
		let adapter = hosted(context.auth, undefined, {
			isChannelDeleting: id => deleting.has(id),
		});
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.upload) throw new Error("hosted image upload is unavailable");
		let bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xdb]);
		let input = { id: channel.id, mimeType: "image/jpeg", bytes } as const;

		expect(await adapter.upload.upload(caller, input)).toEqual({ kind: "forbidden" });
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: false, admin: true },
		};
		expect(await adapter.upload.upload(caller, { ...input, id: crypto.randomUUID() })).toEqual({
			kind: "unavailable",
		});
		deleting.add(channel.id);
		expect(await adapter.upload.upload(caller, input)).toEqual({ kind: "unavailable" });
		deleting.clear();
		await context.storage.channels.archive({
			id: channel.id,
			now: context.now,
			lease: await testLease(context.storage),
		});
		expect(await adapter.upload.upload(caller, input)).toEqual({ kind: "archived" });
		context.github.accessible = false;
		expect(await adapter.upload.upload(caller, input)).toEqual({ kind: "unavailable" });

		let hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
		expect(await context.storage.images.channels(hash)).toEqual([]);
	});

	it("requires repository write access before creating a channel", async () => {
		let context = setup();
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");
		if (!adapter.create) throw new Error("hosted creation adapter is unavailable");

		expect(await adapter.create.create(caller, creation, "linux")).toEqual({ kind: "forbidden" });
		expect((await context.storage.channels.scan("R_score", 10)).channels).toEqual([]);
	});

	it("replays an accepted idempotent creation request", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");
		if (!adapter.create) throw new Error("hosted creation adapter is unavailable");

		let first = await adapter.create.create(caller, creation, "linux");
		expect(first.kind).toBe("created");
		if (first.kind !== "created") return;
		let archived = await context.storage.channels.archive({
			id: first.document.id,
			now: context.now,
			lease: await testLease(context.storage),
		});
		expect(await adapter.create.create(caller, creation, "linux")).toEqual({
			kind: "replayed",
			document: {
				...createdDocument(first.document.id),
				archivedAt: archived.channel.archivedAt?.toISOString(),
				url: "/documents/octo-org/score/created",
			},
		});
		expect((await context.storage.channels.get(first.document.id))?.archivedAt)
			.toEqual(archived.channel.archivedAt);
	});

	it("creates the document's Planner on the OS asked, fixed from creation, and refuses a retry naming another", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");
		if (!adapter.create) throw new Error("hosted creation adapter is unavailable");
		let made = await adapter.create.create(caller, creation, "windows");
		if (made.kind !== "created") throw new Error(`creation was ${made.kind}`);
		expect(await context.storage.channels.get(made.document.id)).toMatchObject({
			needs: ["os:windows"],
			osFixed: true,
		});
		expect(await adapter.create.create(caller, creation, "windows")).toMatchObject({
			kind: "replayed",
		});
		expect(await adapter.create.create(caller, creation, "linux")).toEqual({ kind: "conflict" });
	});

	it("rejects changed content under an accepted idempotency key", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");
		if (!adapter.create) throw new Error("hosted creation adapter is unavailable");
		await adapter.create.create(caller, creation, "linux");

		expect(
			await adapter.create.create(caller, {
				...creation,
				fingerprint: "changed-request",
				title: "Changed title",
			}, "linux"),
		).toEqual({ kind: "conflict" });
	});

	it("allows another document to share a display title", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");
		if (!adapter.create) throw new Error("hosted creation adapter is unavailable");
		await adapter.create.create(caller, creation, "linux");

		expect(
			await adapter.create.create(caller, {
				...creation,
				idempotencyKey: "another-request",
				fingerprint: "another-request",
				title: creation.title.toUpperCase(),
			}, "linux"),
		).toMatchObject({ kind: "created" });
	});

	it("reconstructs a stored checkpoint and journal with the validated plan revision", async () => {
		let context = setup();
		let opened = await plan(context);
		let mutation = Room.insertDecision(opened.plan.document, {
			id: ulid(),
			quote: "Ship the release",
			by: "allowed",
			at: "2026-08-17T12:00:00.000Z",
			notes: [{ by: "allowed", text: "The checks are green" }],
		});
		if (!mutation) throw new Error("test mutation was empty");
		await Service.publish(opened.plan, opened.server, opened.channel.id, mutation);
		let stored = await context.storage.collaboration.load(opened.channel.id, context.now);
		expect(stored?.updates).toHaveLength(1);
		let expectedSource = Service.source(opened.plan);
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");

		expect(await adapter.documents.read(caller, opened.channel.id)).toEqual({
			id: opened.channel.id,
			title: "Release readiness",
			source: expectedSource,
			revision: 1,
			url: "/documents/octo-org/score/release-readiness",
		});
		await Service.close(opened.plan);
	});

	it("reads a child document by its nested canonical URL and refuses a mismatched parent", async () => {
		let context = setup();
		let opened = await plan(context);
		let child = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Rollback research",
			createdBy: "U_allowed",
			parentChannelId: opened.channel.id,
			now: context.now,
		});
		let other = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Unrelated plan",
			createdBy: "U_allowed",
			now: context.now,
		});
		let childPlan = await Service.open(child.id, {
			storage: context.storage,
			lease: () => opened.lease,
			fatal: err => {
				throw err;
			},
		}, opened.server);
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");
		let url = "/documents/octo-org/score/release-readiness/children/rollback-research";

		try {
			expect(await adapter.documents.read(caller, child.id)).toMatchObject({ id: child.id, url });
			expect(await adapter.documents.read(caller, url)).toMatchObject({ id: child.id, url });
			expect(await adapter.documents.read(caller, `https://chopin.test${url}`))
				.toMatchObject({ id: child.id, url });
			expect(
				await adapter.documents.read(
					caller,
					`/documents/octo-org/score/${other.slug}/children/rollback-research`,
				),
			).toBeUndefined();
		} finally {
			await Service.close(childPlan);
			await Service.close(opened.plan);
		}
	});

	it("reads documents by their links on an origin the deployment moved from", async () => {
		let context = setup();
		context.auth.config = {
			...context.auth.config,
			origin: "https://chopin.example.com",
			previousOrigins: ["https://chopin.test"],
		};
		let opened = await plan(context);
		let child = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Rollback research",
			createdBy: "U_allowed",
			parentChannelId: opened.channel.id,
			now: context.now,
		});
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");
		let url = "/documents/octo-org/score/release-readiness";
		let childUrl = `${url}/children/rollback-research`;

		try {
			for (let origin of ["https://chopin.example.com", "https://chopin.test"]) {
				expect(await adapter.documents.read(caller, `${origin}${url}`))
					.toMatchObject({ id: opened.channel.id, url });
				expect(await adapter.documents.read(caller, `${origin}${childUrl}`))
					.toMatchObject({ id: child.id, url: childUrl });
				expect(await adapter.documents.read(caller, `${origin}/channels/${opened.channel.id}`))
					.toMatchObject({ id: opened.channel.id, url });
			}
			expect(await adapter.documents.read(caller, `https://other.example.com${url}`))
				.toBeUndefined();
		} finally {
			await Service.close(opened.plan);
		}
	});

	it("reads an open plan from its authoritative live document", async () => {
		let context = setup();
		let opened = await plan(context);
		let mutation = Room.insertDecision(opened.plan.document, {
			id: ulid(),
			quote: "Live and not checkpointed",
			by: "allowed",
			at: "2026-08-17T12:00:00.000Z",
			notes: [{ by: "allowed", text: "Read the live document" }],
		});
		if (!mutation) throw new Error("test mutation was empty");
		opened.plan.revision = 9;
		let socket = {
			data: { room: opened.channel.id, client: "mcp-test" },
		} as unknown as Socket;
		let live = Rooms.join(socket);
		live.plan = opened.plan;
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");

		try {
			expect(await adapter.documents.read(caller, opened.channel.id)).toEqual({
				id: opened.channel.id,
				title: "Release readiness",
				source: Service.source(opened.plan),
				revision: 9,
				url: "/documents/octo-org/score/release-readiness",
			});
		} finally {
			Rooms.forget(live);
			await Service.close(opened.plan);
		}
	});

	it("reads a large open document's outline from its live document, parsing none of it", async () => {
		let context = setup();
		let source = "# Release readiness\n\n"
			+ Array.from(
				{ length: 60 },
				(_, index) =>
					`## Section ${index}\n\n${
						"Words about the release and what it needs. ".repeat(12).trim()
					}`,
			).join("\n\n") + "\n";
		await context.storage.users.put({
			id: "U_allowed",
			login: "allowed",
			avatarUrl: "",
			now: context.now,
		});
		let channel = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Release readiness",
			createdBy: "U_allowed",
			now: context.now,
			initial: await Service.initial(source, undefined, "Release readiness"),
		});
		let lease = (await context.storage.leases.acquire("writer", "mcp-test", 60_000))!;
		let server = { publish() {} } as unknown as Server<SocketData>;
		let plan = await Service.open(channel.id, {
			storage: context.storage,
			lease: () => lease,
			fatal: err => {
				throw err;
			},
		}, server);
		let live = Rooms.join({ data: { room: channel.id, client: "mcp-test" } } as unknown as Socket);
		live.plan = plan;
		let mcp = handler(hosted(context.auth));
		let read = async () => {
			let response = await call(mcp, {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "read_document", arguments: { id: channel.id } },
			});
			return ((await response.json()) as { result: { content: Array<{ text: string }> } })
				.result.content[0]!.text;
		};
		try {
			// Typing in a browser: the commit converts and parses only the paragraph typed into.
			let peer = await Room.restore(
				plan.document.epoch,
				Y.encodeStateAsUpdate(plan.document.doc),
				Service.source(plan),
				[],
			);
			let vector = Y.encodeStateVector(peer.doc);
			peer.editor.update(() => {
				let text = $getRoot().getChildren().findLast($isParagraphNode)!.getLastChild();
				if (!$isTextNode(text)) throw new Error("expected text");
				text.setTextContent(`${text.getTextContent()} More.`);
			}, { discrete: true });
			await Room.settle();
			Service.submit(
				plan,
				{
					data: { room: channel.id, handle: "allowed", client: "browser", canEdit: true },
					send() {},
					publish() {},
					close() {},
				} as unknown as Socket,
				{
					kind: "plan:update",
					ts: 0,
					rid: "typed",
					id: "typed",
					epoch: plan.document.epoch,
					update: Buffer.from(Y.encodeStateAsUpdate(peer.doc, vector)).toString("base64"),
				},
			);
			await Service.drain(plan);
			let typed = Service.source(plan);
			expect(typed).toContain("More.");
			expect(Buffer.byteLength(typed)).toBeGreaterThan(30_000);

			let parses = spyOn(dialectParse, "parse");
			let text: string;
			try {
				text = await read();
				expect(parses).not.toHaveBeenCalled();
			} finally {
				parses.mockRestore();
			}
			// The outline is every heading where parsing the source puts it.
			let headings = dialectParse.parse(typed).children.flatMap(node =>
				node.type === "heading"
					? [
						`L${node.position!.start.line} ${"#".repeat(node.depth)} ${
							(node.children[0] as { value: string }).value
						}`,
					]
					: []
			);
			let outline = text.split("\n\n").find(part => part.startsWith("Outline (line, heading):"));
			expect(outline?.split("\n").slice(1)).toEqual(headings);
		} finally {
			Rooms.forget(live);
			await Service.close(plan);
		}
	});

	it("reads a live created plan with its public brief but not provenance", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");
		if (!adapter.create) throw new Error("hosted creation adapter is unavailable");
		let result = await adapter.create.create(caller, creation, "linux");
		if (result.kind !== "created") throw new Error("test plan was not created");
		let lease = await context.storage.leases.acquire("writer", "mcp-test", 60_000);
		if (!lease) throw new Error("could not acquire test lease");
		let server = { publish() {} } as unknown as Server<SocketData>;
		let opened = await Service.open(result.document.id, {
			storage: context.storage,
			lease: () => lease,
			fatal: error => {
				throw error;
			},
		}, server);
		let socket = {
			data: { room: result.document.id, client: "mcp-test" },
		} as unknown as Socket;
		let live = Rooms.join(socket);
		live.plan = opened;

		try {
			expect(await adapter.documents.read(caller, result.document.id)).toEqual({
				...createdDocument(result.document.id),
				url: "/documents/octo-org/score/created",
			});
		} finally {
			Rooms.forget(live);
			await Service.close(opened);
		}
	});

	it("reports implemented and delivered lifecycle history for a live hosted plan", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let opened = await plan(context);
		opened.plan.creation = {
			brief: creation.brief,
			origin: {
				idempotencyKey: creation.idempotencyKey,
				fingerprint: creation.fingerprint,
				repository: creation.repository,
				baseBranch: creation.baseBranch,
				baseCommit: creation.baseCommit,
				title: "Created",
			},
		};
		expect(
			(await implementationGraphs().revise(opened.plan, {
				planRevision: 0,
				graphRevision: 0,
				operations: [{ op: "add", task: claimTask }],
			})).ok,
		).toBe(true);
		expect((await implementationGraphs().approve(opened.plan)).ok).toBe(true);
		let socket = {
			data: { room: opened.channel.id, client: "mcp-test" },
		} as unknown as Socket;
		let live = Rooms.join(socket);
		live.plan = opened.plan;
		let serialized: string[] = [];
		let adapter = hosted(context.auth, { lease: () => opened.lease }, {
			serializeDocument: async (channelId, action) => {
				serialized.push(channelId);
				return action();
			},
		});
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.implementations) throw new Error("implementation adapter unavailable");

		try {
			let claimed = await adapter.implementations.startImplementation(caller, {
				id: opened.channel.id,
				planRevision: 0,
				graphVersion: 1,
				graphRevision: 1,
				repository: "octo-org/score",
				branch: "tq/017",
				commit: "deadbeef",
				client: { name: "Codex", version: "1.2.3", session: "session-1" },
			});
			expect(claimed).toMatchObject({ kind: "started" });
			if (claimed.kind !== "started") throw new Error("implementation was not claimed");
			let report = adapter.implementations.reportLifecycle;
			if (!report) throw new Error("lifecycle adapter unavailable");
			for (
				let event of [
					{
						id: opened.channel.id,
						kind: "start" as const,
						runId: claimed.run.id,
						taskId: "claim",
						idempotencyKey: "live-start",
					},
					{
						id: opened.channel.id,
						kind: "report_pr" as const,
						runId: claimed.run.id,
						taskId: "claim",
						url: "https://github.com/octo-org/score/pull/49",
						state: "open" as const,
						idempotencyKey: "live-pr",
					},
					{
						id: opened.channel.id,
						kind: "complete" as const,
						runId: claimed.run.id,
						taskId: "claim",
						summary: "The live graph is durable.",
						idempotencyKey: "live-complete",
					},
					{
						id: opened.channel.id,
						kind: "report_verification" as const,
						runId: claimed.run.id,
						passed: true,
						summary: "The implementation passed review.",
						reviewerMethod: "Ran the focused implementation suite.",
						evidence: [{ taskId: "claim", evidence: ["Focused suite passed."] }],
						tasksNeedingWork: [],
						idempotencyKey: "live-verification",
					},
				]
			) {
				let result = await report(caller, event);
				expect(result).toMatchObject({ kind: "accepted" });
				if (event.kind === "report_verification") {
					expect(result).toMatchObject({
						lifecycle: {
							execution: { state: "idle" },
							history: [{ outcome: { kind: "implemented" } }],
						},
					});
				}
			}
			expect(opened.plan.execution).toBeUndefined();
			expect(opened.plan.lifecycle.history[0]?.events.some(event => "runId" in event)).toBe(false);
			expect(
				await report(caller, {
					id: opened.channel.id,
					kind: "report_pr",
					runId: claimed.run.id,
					taskId: "claim",
					url: "https://github.com/octo-org/score/pull/49",
					state: "merged",
					idempotencyKey: "live-merge",
				}),
			).toMatchObject({
				kind: "accepted",
				lifecycle: { history: [{ outcome: { kind: "delivered" } }] },
			});
			expect(await adapter.implementations.readImplementation(caller, opened.channel.id))
				.toMatchObject({
					execution: { state: "idle" },
					history: [{ outcome: { kind: "delivered" } }],
				});
			expect(serialized).toEqual(Array.from({ length: 6 }, () => opened.channel.id));
		} finally {
			Rooms.forget(live);
			await Service.close(opened.plan);
		}
	});

	it("reads a document still opening from its open, without loading it from storage again", async () => {
		let context = setup();
		let opened = await plan(context);
		opened.plan.creation = {
			brief: creation.brief,
			origin: {
				idempotencyKey: creation.idempotencyKey,
				fingerprint: creation.fingerprint,
				repository: creation.repository,
				baseBranch: creation.baseBranch,
				baseCommit: creation.baseCommit,
				title: "Created",
			},
		};
		expect(
			(await implementationGraphs().revise(opened.plan, {
				planRevision: 0,
				graphRevision: 0,
				operations: [{ op: "add", task: claimTask }],
			})).ok,
		).toBe(true);
		expect((await implementationGraphs().approve(opened.plan)).ok).toBe(true);
		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.implementations) throw new Error("implementation adapter unavailable");
		// What only the open document holds: storage has no open decision.
		opened.plan.records.set("deploy", {
			id: "deploy",
			status: "open" as const,
			origin: "planner" as const,
			definition: {
				questions: [{
					id: "rollout",
					header: "Rollout",
					question: "How should we deploy?",
					multiple: false,
					options: [{ id: "canary", label: "Canary", description: "" }],
				}],
			},
			history: [],
			optionOrigins: {},
			editors: [],
		});
		let loads = spyOn(context.storage.collaboration, "load");
		let live = Rooms.join(
			{ data: { room: opened.channel.id, client: "mcp-opening" } } as unknown as Socket,
		);
		let open = Promise.withResolvers<Service.Plan>();
		live.opening = open.promise;
		try {
			let reading = adapter.implementations.readImplementation(caller, opened.channel.id);
			await Bun.sleep(10);
			expect(loads).not.toHaveBeenCalled();
			live.plan = opened.plan;
			open.resolve(opened.plan);
			expect(await reading).toMatchObject({
				unapprovedDecisions: { decisions: [{ id: "deploy", questionId: "rollout" }] },
			});
			expect(loads).not.toHaveBeenCalled();
		} finally {
			loads.mockRestore();
			Rooms.forget(live);
			await Service.close(opened.plan);
		}
	});

	it("stops waiting for a document's open once its caller has gone, and reads nothing", async () => {
		let context = setup();
		let opened = await plan(context);
		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let gone = new AbortController();
		let caller = await adapter.caller(
			new Request("https://chopin.test/mcp", {
				headers: { authorization: "Bearer allowed" },
				signal: gone.signal,
			}),
		);
		if (!caller || !adapter.implementations) throw new Error("implementation adapter unavailable");
		let loads = spyOn(context.storage.collaboration, "load");
		let live = Rooms.join(
			{ data: { room: opened.channel.id, client: "mcp-opening" } } as unknown as Socket,
		);
		live.opening = Promise.withResolvers<Service.Plan>().promise;
		try {
			let reading = adapter.implementations.readImplementation(caller, opened.channel.id);
			gone.abort();
			expect(await reading).toBeUndefined();
			expect(loads).not.toHaveBeenCalled();
		} finally {
			loads.mockRestore();
			Rooms.forget(live);
			await Service.close(opened.plan);
		}
	});

	it("reads a document from storage when it closed as its open finished", async () => {
		let context = setup();
		let opened = await plan(context);
		opened.plan.creation = {
			brief: creation.brief,
			origin: {
				idempotencyKey: creation.idempotencyKey,
				fingerprint: creation.fingerprint,
				repository: creation.repository,
				baseBranch: creation.baseBranch,
				baseCommit: creation.baseCommit,
				title: "Created",
			},
		};
		expect(
			(await implementationGraphs().revise(opened.plan, {
				planRevision: 0,
				graphRevision: 0,
				operations: [{ op: "add", task: claimTask }],
			})).ok,
		).toBe(true);
		expect((await implementationGraphs().approve(opened.plan)).ok).toBe(true);
		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.implementations) throw new Error("implementation adapter unavailable");
		let live = Rooms.join(
			{ data: { room: opened.channel.id, client: "mcp-opening" } } as unknown as Socket,
		);
		let open = Promise.withResolvers<Service.Plan>();
		live.opening = open.promise;
		let loads = spyOn(context.storage.collaboration, "load");
		// The document's queue is busy, so the read waits there once the open has finished.
		let busy = Promise.withResolvers<void>();
		let holding = Service.exclusive(opened.plan, () => busy.promise);
		try {
			let reading = adapter.implementations.readImplementation(caller, opened.channel.id);
			live.plan = opened.plan;
			open.resolve(opened.plan);
			await Bun.sleep(10);
			// The room closes meanwhile: `closeRoom` takes the plan and closes it.
			live.plan = undefined;
			let closing = Service.close(opened.plan);
			busy.resolve();
			await holding;
			expect(await reading).toMatchObject({ execution: { state: "idle" } });
			// What a closing document held is read from storage, not from the document.
			expect(loads).toHaveBeenCalledTimes(1);
			await closing;
		} finally {
			busy.resolve();
			loads.mockRestore();
			Rooms.forget(live);
		}
	});

	it("refuses a read whose caller lost access to the document while it waited for its open", async () => {
		let context = setup();
		let opened = await plan(context);
		opened.plan.creation = {
			brief: creation.brief,
			origin: {
				idempotencyKey: creation.idempotencyKey,
				fingerprint: creation.fingerprint,
				repository: creation.repository,
				baseBranch: creation.baseBranch,
				baseCommit: creation.baseCommit,
				title: "Created",
			},
		};
		expect(
			(await implementationGraphs().revise(opened.plan, {
				planRevision: 0,
				graphRevision: 0,
				operations: [{ op: "add", task: claimTask }],
			})).ok,
		).toBe(true);
		expect((await implementationGraphs().approve(opened.plan)).ok).toBe(true);
		// The caller's repository access ends as the read gathers the last of its answer.
		let adapter = hosted(context.auth, { lease: () => opened.lease }, {
			heldBuild: async () => {
				context.github.accessible = false;
				return undefined;
			},
		});
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.implementations) throw new Error("implementation adapter unavailable");
		let live = Rooms.join(
			{ data: { room: opened.channel.id, client: "mcp-opening" } } as unknown as Socket,
		);
		let open = Promise.withResolvers<Service.Plan>();
		live.opening = open.promise;
		try {
			let reading = adapter.implementations.readImplementation(caller, opened.channel.id);
			await Bun.sleep(10);
			live.plan = opened.plan;
			open.resolve(opened.plan);
			expect(await reading).toBe("forbidden");
		} finally {
			context.github.accessible = true;
			Rooms.forget(live);
			await Service.close(opened.plan);
		}
	});

	it("refuses a read whose caller's grant ended while their repository access was asked again", async () => {
		let context = setup();
		let opened = await plan(context);
		opened.plan.creation = {
			brief: creation.brief,
			origin: {
				idempotencyKey: creation.idempotencyKey,
				fingerprint: creation.fingerprint,
				repository: creation.repository,
				baseBranch: creation.baseBranch,
				baseCommit: creation.baseCommit,
				title: "Created",
			},
		};
		expect(
			(await implementationGraphs().revise(opened.plan, {
				planRevision: 0,
				graphRevision: 0,
				operations: [{ op: "add", task: claimTask }],
			})).ok,
		).toBe(true);
		expect((await implementationGraphs().approve(opened.plan)).ok).toBe(true);
		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let signedIn = await adapter.caller(request("Bearer allowed"));
		if (!signedIn || !adapter.implementations) {
			throw new Error("implementation adapter unavailable");
		}
		// A caller whose grant Chopin can end: it ends while GitHub is asked about the repository again.
		let standing: "standing" | "ended" = "standing";
		let caller = { ...signedIn, standing: async () => standing };
		let lookups = 0;
		let repository = context.github.repository.bind(context.github);
		context.github.repository = async (...args) => {
			if (++lookups === 2) standing = "ended";
			return repository(...args);
		};
		let live = Rooms.join(
			{ data: { room: opened.channel.id, client: "mcp-opening" } } as unknown as Socket,
		);
		let open = Promise.withResolvers<Service.Plan>();
		live.opening = open.promise;
		try {
			let reading = adapter.implementations.readImplementation(caller, opened.channel.id);
			await Bun.sleep(10);
			live.plan = opened.plan;
			open.resolve(opened.plan);
			expect(await reading).toBe("forbidden");
			expect(lookups).toBe(2);
		} finally {
			Rooms.forget(live);
			await Service.close(opened.plan);
		}
	});

	it("reads a document still opening for get_document from its open, without loading it from storage", async () => {
		let context = setup();
		let opened = await plan(context);
		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.documents) throw new Error("document adapter unavailable");
		let loads = spyOn(context.storage.collaboration, "load");
		let live = Rooms.join(
			{ data: { room: opened.channel.id, client: "mcp-opening" } } as unknown as Socket,
		);
		let open = Promise.withResolvers<Service.Plan>();
		live.opening = open.promise;
		try {
			let reading = adapter.documents.read(caller, opened.channel.id);
			await Bun.sleep(10);
			expect(loads).not.toHaveBeenCalled();
			live.plan = opened.plan;
			open.resolve(opened.plan);
			expect(await reading).toMatchObject({
				id: opened.channel.id,
				revision: opened.plan.revision,
			});
			expect(loads).not.toHaveBeenCalled();
		} finally {
			loads.mockRestore();
			Rooms.forget(live);
			await Service.close(opened.plan);
		}
	});

	it("answers get_document nothing for a caller who lost access to the document while it waited for its open", async () => {
		let context = setup();
		let opened = await plan(context);
		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.documents) throw new Error("document adapter unavailable");
		let live = Rooms.join(
			{ data: { room: opened.channel.id, client: "mcp-opening" } } as unknown as Socket,
		);
		let open = Promise.withResolvers<Service.Plan>();
		live.opening = open.promise;
		try {
			let reading = adapter.documents.read(caller, opened.channel.id);
			await Bun.sleep(10);
			context.github.accessible = false;
			live.plan = opened.plan;
			open.resolve(opened.plan);
			expect(await reading).toBeUndefined();
		} finally {
			context.github.accessible = true;
			Rooms.forget(live);
			await Service.close(opened.plan);
		}
	});

	for (let tool of ["read_implementation", "get_document"] as const) {
		it(`${tool} loads nothing from storage once its caller went while it waited in the document's queue`, async () => {
			let context = setup();
			let opened = await plan(context);
			opened.plan.creation = {
				brief: creation.brief,
				origin: {
					idempotencyKey: creation.idempotencyKey,
					fingerprint: creation.fingerprint,
					repository: creation.repository,
					baseBranch: creation.baseBranch,
					baseCommit: creation.baseCommit,
					title: "Created",
				},
			};
			expect(
				(await implementationGraphs().revise(opened.plan, {
					planRevision: 0,
					graphRevision: 0,
					operations: [{ op: "add", task: claimTask }],
				})).ok,
			).toBe(true);
			expect((await implementationGraphs().approve(opened.plan)).ok).toBe(true);
			let adapter = hosted(context.auth, { lease: () => opened.lease });
			let gone = new AbortController();
			let caller = await adapter.caller(
				new Request("https://chopin.test/mcp", {
					headers: { authorization: "Bearer allowed" },
					signal: gone.signal,
				}),
			);
			if (!caller || !adapter.implementations || !adapter.documents) {
				throw new Error("adapter unavailable");
			}
			let live = Rooms.join(
				{ data: { room: opened.channel.id, client: "mcp-opening" } } as unknown as Socket,
			);
			let open = Promise.withResolvers<Service.Plan>();
			live.opening = open.promise;
			// The document's queue is busy, so the read waits there once the open has finished.
			let busy = Promise.withResolvers<void>();
			let holding = Service.exclusive(opened.plan, () => busy.promise);
			let ahead = opened.plan.flushing;
			let loads = spyOn(context.storage.collaboration, "load");
			try {
				let reading = tool === "get_document"
					? adapter.documents.read(caller, opened.channel.id)
					: adapter.implementations.readImplementation(caller, opened.channel.id);
				await Bun.sleep(10);
				live.plan = opened.plan;
				open.resolve(opened.plan);
				let until = performance.now() + 1_000;
				while (opened.plan.flushing === ahead && performance.now() < until) await Bun.sleep(1);
				expect(opened.plan.flushing).not.toBe(ahead);
				// The caller goes, and the room closes, before the read reaches the document.
				gone.abort();
				live.plan = undefined;
				busy.resolve();
				await holding;
				expect(await reading).toBeUndefined();
				expect(loads).not.toHaveBeenCalled();
			} finally {
				busy.resolve();
				loads.mockRestore();
				Rooms.forget(live);
				await Service.close(opened.plan);
			}
		});
	}

	it("reads a document from storage when the open it waited for failed", async () => {
		let context = setup();
		let opened = await plan(context);
		opened.plan.creation = {
			brief: creation.brief,
			origin: {
				idempotencyKey: creation.idempotencyKey,
				fingerprint: creation.fingerprint,
				repository: creation.repository,
				baseBranch: creation.baseBranch,
				baseCommit: creation.baseCommit,
				title: "Created",
			},
		};
		expect(
			(await implementationGraphs().revise(opened.plan, {
				planRevision: 0,
				graphRevision: 0,
				operations: [{ op: "add", task: claimTask }],
			})).ok,
		).toBe(true);
		expect((await implementationGraphs().approve(opened.plan)).ok).toBe(true);
		await Service.close(opened.plan);
		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.implementations) throw new Error("implementation adapter unavailable");
		let live = Rooms.join(
			{ data: { room: opened.channel.id, client: "mcp-opening" } } as unknown as Socket,
		);
		let open = Promise.withResolvers<Service.Plan>();
		live.opening = open.promise;
		open.promise.catch(() => {});
		try {
			let reading = adapter.implementations.readImplementation(caller, opened.channel.id);
			open.reject(new Error("the document could not open"));
			expect(await reading).toMatchObject({ execution: { state: "idle" } });
		} finally {
			Rooms.forget(live);
		}
	});

	it("lists the decisions still open to a coding agent that reads an approved graph", async () => {
		let context = setup();
		let opened = await plan(context);
		opened.plan.creation = {
			brief: creation.brief,
			origin: {
				idempotencyKey: creation.idempotencyKey,
				fingerprint: creation.fingerprint,
				repository: creation.repository,
				baseBranch: creation.baseBranch,
				baseCommit: creation.baseCommit,
				title: "Created",
			},
		};
		expect(
			(await implementationGraphs().revise(opened.plan, {
				planRevision: 0,
				graphRevision: 0,
				operations: [{ op: "add", task: claimTask }],
			})).ok,
		).toBe(true);
		expect((await implementationGraphs().approve(opened.plan)).ok).toBe(true);
		let definition = {
			questions: [{
				id: "rollout",
				header: "Rollout",
				question: "How should we deploy?",
				multiple: false,
				options: [{ id: "canary", label: "Canary", description: "" }],
			}],
		};
		let decision = {
			id: "deploy",
			status: "open" as const,
			origin: "planner" as const,
			definition,
			history: [],
			optionOrigins: {},
			editors: [],
		};
		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.implementations) throw new Error("implementation adapter unavailable");
		let listed = {
			unapprovedDecisions: {
				decisions: [{
					id: "deploy",
					questionId: "rollout",
					status: "open",
					prompt: "How should we deploy?",
					options: ["Canary"],
				}],
			},
		};

		// With no open decision the agent has nothing to assume.
		let live = Rooms.join(
			{ data: { room: opened.channel.id, client: "mcp-test" } } as unknown as Socket,
		);
		live.plan = opened.plan;
		try {
			expect(await adapter.implementations.readImplementation(caller, opened.channel.id))
				.not.toHaveProperty("unapprovedDecisions");
			opened.plan.records.set("deploy", decision);
			expect(await adapter.implementations.readImplementation(caller, opened.channel.id))
				.toMatchObject(listed);
			opened.plan.records.clear();
		} finally {
			Rooms.forget(live);
		}

		// A closed document answers from its stored sidecar.
		await Service.close(opened.plan);
		let stored = await context.storage.collaboration.load(opened.channel.id, context.now);
		if (!stored?.snapshot) throw new Error("test channel has no checkpoint");
		let sidecar = stored.sidecar as { [key: string]: JsonValue };
		await context.storage.collaboration.commit({
			channelId: opened.channel.id,
			lease: opened.lease,
			expectedRevision: stored.channel.revision,
			operationId: crypto.randomUUID(),
			epoch: stored.snapshot.epoch,
			sidecar: {
				...sidecar,
				revision: Number(sidecar.revision) + 1,
				questions: [decision],
				openQuestions: [{
					id: "deploy",
					definition,
					model: storedQuestion(definition),
					revision: 0,
				}],
			},
			events: [],
			now: context.now,
		});
		expect(await adapter.implementations.readImplementation(caller, opened.channel.id))
			.toMatchObject(listed);
	});

	it("atomically stores one implementation claim for a closed hosted plan", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let opened = await plan(context);
		opened.plan.creation = {
			brief: creation.brief,
			origin: {
				idempotencyKey: creation.idempotencyKey,
				fingerprint: creation.fingerprint,
				repository: creation.repository,
				baseBranch: creation.baseBranch,
				baseCommit: creation.baseCommit,
				title: "Created",
			},
		};
		let graph = await implementationGraphs().revise(opened.plan, {
			planRevision: 0,
			graphRevision: 0,
			operations: [{ op: "add", task: claimTask }],
		});
		expect(graph.ok).toBe(true);
		expect((await implementationGraphs().approve(opened.plan)).ok).toBe(true);
		await Service.close(opened.plan);

		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.implementations) throw new Error("implementation adapter unavailable");
		let input = {
			id: opened.channel.id,
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
			repository: "octo-org/score",
			branch: "tq/017",
			commit: "deadbeef",
			client: { name: "Codex", version: "1.2.3", session: "session-1" },
		};
		expect(
			await adapter.implementations.startImplementation(caller, {
				...input,
				graphVersion: 2,
			}),
		).toEqual({ kind: "refused", reason: "run" });
		let claimed = await adapter.implementations.startImplementation(caller, input);
		expect(claimed).toMatchObject({
			kind: "started",
			run: {
				user: "allowed",
				client: { name: "Codex", version: "1.2.3" },
				session: "session-1",
			},
		});
		if (claimed.kind !== "started") throw new Error("implementation was not claimed");

		let stored = await context.storage.collaboration.load(opened.channel.id, context.now);
		if (!stored) throw new Error("claimed plan was not stored");
		expect(await Service.readStored(stored)).toMatchObject({
			graph: { versions: [{ state: "locked" }] },
			execution: { branch: "tq/017", commit: "deadbeef" },
		});
		expect(await adapter.implementations.readImplementation(caller, opened.channel.id))
			.toMatchObject({
				graph: { state: "locked" },
				execution: { state: "active", run: { session: "session-1" } },
			});
		expect(
			await adapter.implementations.readImplementation(
				caller,
				"/documents/octo-org/score/release-readiness",
			),
		).toMatchObject({
			graph: { state: "locked" },
			execution: { state: "active", run: { session: "session-1" } },
		});
		expect(
			await adapter.implementations.readImplementation(
				caller,
				`/channels/${opened.channel.id}`,
			),
		).toMatchObject({ graph: { state: "locked" } });
		expect(await adapter.implementations.startImplementation(caller, input)).toMatchObject({
			kind: "active",
			run: { session: "session-1" },
		});
		let archived = await context.storage.channels.archive({
			id: opened.channel.id,
			now: context.now,
			lease: await testLease(context.storage),
		});
		expect(await adapter.implementations.readImplementation(caller, opened.channel.id))
			.toMatchObject({
				document: { archivedAt: archived.channel.archivedAt?.toISOString() },
				execution: { state: "active" },
			});
		expect(await adapter.implementations.startImplementation(caller, input)).toEqual({
			kind: "refused",
			reason: "document-archived",
		});
		let report = adapter.implementations.reportLifecycle;
		expect(report).toBeTypeOf("function");
		if (!report) return;
		let start = {
			id: opened.channel.id,
			kind: "start" as const,
			runId: claimed.run.id,
			taskId: "claim",
			idempotencyKey: "start-claim",
		};
		expect(await report(caller, start)).toMatchObject({
			kind: "accepted",
			lifecycle: {
				activity: { tasks: [{ id: "claim", state: "in_progress" }] },
			},
		});
		expect(await report(caller, start)).toMatchObject({ kind: "replayed" });
		let progressed = await context.storage.collaboration.load(opened.channel.id, context.now);
		if (!progressed) throw new Error("lifecycle progress was not stored");
		expect((await Service.readStored(progressed)).lifecycle).toMatchObject({
			events: [{ kind: "start", taskId: "claim", idempotencyKey: "start-claim" }],
		});
		expect(
			await report(caller, {
				id: opened.channel.id,
				kind: "request_revision",
				runId: claimed.run.id,
				reason: "The graph needs another delivery step.",
				idempotencyKey: "request-revision",
			}),
		).toMatchObject({
			kind: "accepted",
			lifecycle: {
				execution: { state: "idle" },
				history: [{ outcome: { kind: "revision_requested" } }],
			},
		});
		let released = await context.storage.collaboration.load(opened.channel.id, context.now);
		if (!released) throw new Error("released lifecycle was not stored");
		let durable = await Service.readStored(released);
		expect(durable).toMatchObject({
			graph: { versions: [{ state: "approved" }] },
		});
		expect(durable.lifecycle?.history[0]?.events.at(-1)).toMatchObject({
			kind: "request_revision",
			reason: "The graph needs another delivery step.",
		});
		expect(durable.lifecycle?.history[0]).not.toHaveProperty("outcome");
		expect(durable.execution).toBeUndefined();
	});

	it("reports deleting, missing, and inaccessible implementation documents as unavailable", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let opened = await plan(context);
		await Service.close(opened.plan);
		let deleting = true;
		let adapter = hosted(context.auth, { lease: () => opened.lease }, {
			isChannelDeleting: channelId => deleting && channelId === opened.channel.id,
		});
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.implementations?.reportLifecycle) {
			throw new Error("implementation adapter unavailable");
		}
		let input = {
			id: opened.channel.id,
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
			repository: "octo-org/score",
			branch: "tq/017",
			commit: "deadbeef",
			client: { name: "Codex", version: "1.2.3", session: "session-1" },
		};
		let report = {
			id: opened.channel.id,
			kind: "start" as const,
			runId: "run-1",
			taskId: "claim",
			idempotencyKey: "start-claim",
		};

		expect(await adapter.implementations.startImplementation(caller, input)).toEqual({
			kind: "unavailable",
		});
		expect(await adapter.implementations.reportLifecycle(caller, report)).toEqual({
			kind: "unavailable",
		});
		deleting = false;
		let missingId = crypto.randomUUID();
		expect(
			await adapter.implementations.startImplementation(caller, { ...input, id: missingId }),
		).toEqual({ kind: "unavailable" });
		expect(
			await adapter.implementations.reportLifecycle(caller, { ...report, id: missingId }),
		).toEqual({ kind: "unavailable" });

		context.github.accessible = false;
		expect(await adapter.implementations.startImplementation(caller, input)).toEqual({
			kind: "unavailable",
		});
		expect(await adapter.implementations.reportLifecycle(caller, report)).toEqual({
			kind: "unavailable",
		});
	});

	it("refuses a verified graph but claims a new version for a closed hosted plan", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let opened = await plan(context);
		opened.plan.creation = {
			brief: creation.brief,
			origin: {
				idempotencyKey: creation.idempotencyKey,
				fingerprint: creation.fingerprint,
				repository: creation.repository,
				baseBranch: creation.baseBranch,
				baseCommit: creation.baseCommit,
				title: "Created",
			},
		};
		expect(
			(await implementationGraphs().revise(opened.plan, {
				planRevision: 0,
				graphRevision: 0,
				operations: [{ op: "add", task: claimTask }],
			})).ok,
		).toBe(true);
		expect((await implementationGraphs().approve(opened.plan)).ok).toBe(true);
		await Service.close(opened.plan);

		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.implementations) throw new Error("implementation adapter unavailable");
		let input = {
			id: opened.channel.id,
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
			repository: "octo-org/score",
			branch: "tq/017",
			commit: "deadbeef",
			client: { name: "Codex", version: "1.2.3", session: "session-1" },
		};
		let claimed = await adapter.implementations.startImplementation(caller, input);
		expect(claimed).toMatchObject({ kind: "started" });
		if (claimed.kind !== "started") throw new Error("implementation was not claimed");
		let report = adapter.implementations.reportLifecycle;
		if (!report) throw new Error("lifecycle adapter unavailable");
		for (
			let event of [
				{
					id: opened.channel.id,
					kind: "start" as const,
					runId: claimed.run.id,
					taskId: "claim",
					idempotencyKey: "verified-start",
				},
				{
					id: opened.channel.id,
					kind: "report_pr" as const,
					runId: claimed.run.id,
					taskId: "claim",
					url: "https://github.com/octo-org/score/pull/49",
					state: "open" as const,
					idempotencyKey: "verified-pr",
				},
				{
					id: opened.channel.id,
					kind: "complete" as const,
					runId: claimed.run.id,
					taskId: "claim",
					summary: "The graph is durable.",
					idempotencyKey: "verified-complete",
				},
				{
					id: opened.channel.id,
					kind: "report_verification" as const,
					runId: claimed.run.id,
					passed: true,
					summary: "The implementation passed review.",
					reviewerMethod: "Ran the focused implementation suite.",
					evidence: [{ taskId: "claim", evidence: ["Focused suite passed."] }],
					tasksNeedingWork: [],
					idempotencyKey: "verified-report",
				},
			]
		) {
			expect(await report(caller, event)).toMatchObject({ kind: "accepted" });
		}
		expect(await adapter.implementations.readImplementation(caller, opened.channel.id))
			.toMatchObject({
				execution: { state: "idle" },
				history: [{
					outcome: { kind: "implemented" },
					progress: { verification: { passed: true } },
				}],
			});
		let verifiedStored = await context.storage.collaboration.load(opened.channel.id, context.now);
		if (!verifiedStored) throw new Error("verified lifecycle was not stored");
		let verifiedDurable = await Service.readStored(verifiedStored);
		expect(verifiedDurable.execution).toBeUndefined();
		expect(verifiedDurable.lifecycle?.history[0]?.events.at(-1)).toMatchObject({
			kind: "report_verification",
			passed: true,
		});
		expect(verifiedDurable.lifecycle?.history[0]?.events.some(event => "runId" in event)).toBe(
			false,
		);

		expect(
			await adapter.implementations.startImplementation(caller, {
				...input,
				client: { ...input.client, session: "session-2" },
			}),
		).toEqual({ kind: "refused", reason: "already-verified" });

		let reopened = await Service.open(opened.channel.id, {
			storage: context.storage,
			lease: () => opened.lease,
			fatal: error => {
				throw error;
			},
		}, opened.server);
		expect(
			(await implementationGraphs().revise(reopened, {
				planRevision: 0,
				graphRevision: 1,
				operations: [{ op: "replace", id: "claim", task: claimTask }],
			})).ok,
		).toBe(true);
		expect((await implementationGraphs().approve(reopened)).ok).toBe(true);
		await Service.close(reopened);

		let newer = await adapter.implementations.startImplementation(caller, {
			...input,
			graphVersion: 2,
			client: { ...input.client, session: "session-2" },
		});
		expect(newer).toMatchObject({ kind: "started" });
		if (newer.kind !== "started") throw new Error("new implementation was not claimed");
		let beforeMerge = await context.storage.collaboration.load(opened.channel.id, context.now);
		if (!beforeMerge) throw new Error("new implementation was not stored");
		let beforeMergeState = await Service.readStored(beforeMerge);
		expect(
			await report(caller, {
				id: opened.channel.id,
				kind: "report_pr",
				runId: claimed.run.id,
				taskId: "claim",
				url: "https://github.com/octo-org/score/pull/49",
				state: "merged",
				idempotencyKey: "verified-merge",
			}),
		).toMatchObject({
			kind: "accepted",
			lifecycle: {
				execution: { state: "active" },
				activity: { tasks: [{ id: "claim", state: "queued" }] },
				history: [{ outcome: { kind: "delivered" } }],
			},
		});
		let mergedStored = await context.storage.collaboration.load(opened.channel.id, context.now);
		if (!mergedStored) throw new Error("delivered lifecycle was not stored");
		let mergedState = await Service.readStored(mergedStored);
		expect(mergedState.execution).toEqual(beforeMergeState.execution);
		expect(mergedState.lifecycle?.events).toEqual(beforeMergeState.lifecycle?.events);
		expect(mergedState.lifecycle?.history[0]?.events.at(-1)).toMatchObject({
			kind: "report_pr",
			state: "merged",
		});
	});

	it("makes an inaccessible channel indistinguishable from a missing channel", async () => {
		let context = setup();
		let opened = await plan(context);
		await Service.close(opened.plan);
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");
		let missing = await adapter.documents.read(caller, crypto.randomUUID());
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			id: "R_replaced",
			permissions: { pull: true, push: true, admin: true },
		};

		expect(await adapter.documents.read(caller, opened.channel.id)).toBe(missing);
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			id: "R_score",
			permissions: { pull: false, push: true, admin: true },
		};
		expect(await adapter.documents.read(caller, opened.channel.id)).toBe(missing);
		expect(missing).toBeUndefined();
	});

	it("treats malformed durable state as an absent channel", async () => {
		let context = setup();
		let opened = await plan(context);
		await Service.close(opened.plan);
		let stored = await context.storage.collaboration.load(opened.channel.id, context.now);
		if (!stored?.snapshot) throw new Error("test channel has no checkpoint");
		await context.storage.collaboration.commit({
			channelId: opened.channel.id,
			lease: opened.lease,
			expectedRevision: stored.channel.revision,
			operationId: crypto.randomUUID(),
			epoch: stored.snapshot.epoch,
			sidecar: { version: 1, revision: 40 },
			events: [],
			now: context.now,
		});
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");

		expect(await adapter.documents.read(caller, opened.channel.id)).toBeUndefined();
	});

	it("treats an invalid open questionnaire as absent durable state", async () => {
		let context = setup();
		let opened = await plan(context);
		await Service.close(opened.plan);
		let stored = await context.storage.collaboration.load(opened.channel.id, context.now);
		if (!stored?.snapshot) throw new Error("test channel has no checkpoint");
		await context.storage.collaboration.commit({
			channelId: opened.channel.id,
			lease: opened.lease,
			expectedRevision: stored.channel.revision,
			operationId: crypto.randomUUID(),
			epoch: stored.snapshot.epoch,
			sidecar: {
				version: 1,
				revision: 40,
				documentSeq: 0,
				questions: [{ id: "question-1", status: "open", definition: {} }],
				openQuestions: [{
					id: "question-1",
					definition: {},
					model: [],
					revision: -1,
				}],
				threads: [],
				transcript: [],
			},
			events: [],
			now: context.now,
		});
		let adapter = hosted(context.auth);
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller) throw new Error("test caller was not authenticated");

		expect(await adapter.documents.read(caller, opened.channel.id)).toBeUndefined();
	});

	it("rewrites a closed document, replays the original result, and conflicts on a changed key", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let opened = await plan(context);
		await Service.close(opened.plan);
		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.update) throw new Error("hosted update adapter is unavailable");
		let client = { name: "Codex", version: "1.2.3" };
		let input = {
			id: opened.channel.id,
			revision: 1,
			plan: "# Revised\n\nUpdated prose.\n",
			idempotencyKey: "update-1",
			fingerprint: "same-request",
		};

		await context.storage.channels.create({
			...opened.channel,
			id: crypto.randomUUID(),
			title: "Revised",
			now: context.now,
		});
		let updated = await adapter.update.update(caller, input, client);
		expect(updated).toMatchObject({
			kind: "updated",
			document: {
				id: opened.channel.id,
				source: "# Revised\n\nUpdated prose.\n",
				revision: 2,
				url: "/documents/octo-org/score/revised-2",
			},
		});
		expect(await adapter.update.update(caller, { ...input, fingerprint: "changed" }, client))
			.toEqual({ kind: "conflict" });

		let later = await adapter.update.update(caller, {
			id: opened.channel.id,
			revision: 2,
			plan: "# Later\n",
			idempotencyKey: "update-2",
			fingerprint: "later-request",
		}, client);
		expect(later).toMatchObject({
			kind: "updated",
			document: { revision: 3, source: "# Later\n" },
		});
		expect(await adapter.update.update(caller, input, client)).toMatchObject({
			kind: "replayed",
			document: {
				title: "Revised",
				url: "/documents/octo-org/score/revised-2",
				source: "# Revised\n\nUpdated prose.\n",
				revision: 2,
			},
		});
	});

	it("refuses a stale rewrite, a pull-only caller, and a locked implementation", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let opened = await plan(context);
		let normalized = Room.enableTitle(opened.plan.document, opened.channel.title);
		if (normalized) {
			await Service.publish(opened.plan, opened.server, opened.channel.id, normalized);
		}
		opened.plan.creation = {
			brief: creation.brief,
			origin: {
				idempotencyKey: creation.idempotencyKey,
				fingerprint: creation.fingerprint,
				repository: creation.repository,
				baseBranch: creation.baseBranch,
				baseCommit: creation.baseCommit,
				title: "Created",
			},
		};
		expect(
			(await implementationGraphs().revise(opened.plan, {
				planRevision: 1,
				graphRevision: 0,
				operations: [{ op: "add", task: claimTask }],
			})).ok,
		).toBe(true);
		expect((await implementationGraphs().approve(opened.plan)).ok).toBe(true);
		await Service.close(opened.plan);
		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.update || !adapter.implementations) {
			throw new Error("hosted update adapter is unavailable");
		}
		let client = { name: "Codex", version: "1.2.3" };

		expect(
			await adapter.update.update(caller, {
				id: opened.channel.id,
				revision: 9,
				plan: "# Stale\n",
				idempotencyKey: "stale",
				fingerprint: "stale",
			}, client),
		).toEqual({ kind: "revision-conflict", revision: 1 });

		expect(
			await adapter.implementations.startImplementation(caller, {
				id: opened.channel.id,
				planRevision: 1,
				graphVersion: 1,
				graphRevision: 1,
				repository: "octo-org/score",
				branch: "tq/017",
				commit: "deadbeef",
				client: { name: "Codex", version: "1.2.3", session: "session-1" },
			}),
		).toMatchObject({ kind: "started" });
		expect(
			await adapter.update.update(caller, {
				id: opened.channel.id,
				revision: 0,
				plan: "# Locked\n",
				idempotencyKey: "locked",
				fingerprint: "locked",
			}, client),
		).toEqual({ kind: "locked" });

		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: false, admin: false },
		};
		expect(
			await adapter.update.update(caller, {
				id: opened.channel.id,
				revision: 0,
				plan: "# Forbidden\n",
				idempotencyKey: "forbidden",
				fingerprint: "forbidden",
			}, client),
		).toEqual({ kind: "forbidden" });
	});

	it("broadcasts live change marks after a durable rewrite and not a planner cursor", async () => {
		let context = setup();
		context.github.repositoryValue = {
			...context.github.repositoryValue,
			permissions: { pull: true, push: true, admin: false },
		};
		let frames: Array<{ kind?: string }> = [];
		let opened = await plan(context);
		opened.server = {
			publish(_topic: string, frame: string) {
				frames.push(JSON.parse(frame) as { kind?: string });
			},
		} as unknown as Server<SocketData>;
		opened.plan.server = opened.server;
		let socket = {
			data: { room: opened.channel.id, client: "mcp-test" },
		} as unknown as Socket;
		let live = Rooms.join(socket);
		live.plan = opened.plan;
		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.update) throw new Error("hosted update adapter is unavailable");

		try {
			let updated = await adapter.update.update(caller, {
				id: opened.channel.id,
				revision: 0,
				plan: "# Live rewrite\n",
				idempotencyKey: "live-update",
				fingerprint: "live-update",
			}, { name: "Codex", version: "1.2.3" });
			expect(updated).toMatchObject({
				kind: "updated",
				document: { source: "# Live rewrite\n", revision: 1 },
			});
			expect(frames.map(frame => frame.kind)).toEqual([
				"plan:update",
				"plan:changes",
				"plan:anchors",
			]);
			expect(frames.some(frame => frame.kind === "plan:awareness")).toBe(false);
			expect(frames.find(frame => frame.kind === "plan:update")).toMatchObject({ agent: true });
			let marked = frames.find(frame => frame.kind === "plan:changes") as
				| { changes: Array<{ attribution?: unknown }> }
				| undefined;
			expect(marked?.changes[0]?.attribution).toMatchObject({
				client: { name: "Codex", version: "1.2.3" },
				user: caller.user.login,
			});
			expect(Service.source(opened.plan)).toBe("# Live rewrite\n");
		} finally {
			Rooms.forget(live);
			await Service.close(opened.plan);
		}
	});
	it("keeps an MCP session across a restart, records its use, and answers an unknown one as before", async () => {
		let context = setup();
		context.github.repositoryValue.permissions.push = true;
		let start = {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: {
				name: "start_implementation",
				arguments: {
					id: crypto.randomUUID(),
					planRevision: 1,
					graphVersion: 1,
					graphRevision: 1,
					repository: "octo-org/score",
					branch: "feature",
					commit: "0123456789abcdef0123456789abcdef01234567",
				},
			},
		};
		let lease = (await context.storage.leases.acquire("writer", "mcp-test", 60_000))!;
		let persistence = { lease: () => lease };
		let first = handler(hosted(context.auth, persistence));
		let initialized = await call(first, {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { clientInfo: { name: "Codex", version: "1.2.3" } },
		});
		let session = initialized.headers.get("mcp-session-id")!;
		expect(await context.storage.mcpSessions.find(session)).toMatchObject({
			userId: "U_allowed",
			clientName: "Codex",
			clientVersion: "1.2.3",
		});

		// A new process over the same database knows the session the old one issued.
		let restarted = handler(hosted(context.auth, persistence));
		expect(await code(await call(restarted, start, session))).not.toBe("session-required");
		expect(await code(await call(restarted, start, crypto.randomUUID()))).toBe("session-required");
		expect(await code(await call(restarted, start))).toBe("session-required");
		expect(await code(await call(restarted, start, "x".repeat(500)))).toBe("session-required");

		// Use is recorded at most once a minute.
		let created = (await context.storage.mcpSessions.find(session))!.lastSeenAt;
		context.now.setTime(context.now.getTime() + 30_000);
		await call(restarted, start, session);
		expect((await context.storage.mcpSessions.find(session))!.lastSeenAt).toEqual(created);
		context.now.setTime(context.now.getTime() + 60_000);
		await call(restarted, start, session);
		expect((await context.storage.mcpSessions.find(session))!.lastSeenAt).toEqual(context.now);

		// Even before deleteIdle runs, a session idle for MCP_SESSION_IDLE_MS is rejected on read
		// and its lastSeenAt is never revived by touch.
		let beforeIdle = new Date(context.now.getTime());
		context.now.setTime(context.now.getTime() + 30 * 24 * 60 * 60_000);
		expect(await code(await call(restarted, start, session))).toBe("session-required");
		expect((await context.storage.mcpSessions.find(session))!.lastSeenAt).toEqual(beforeIdle);

		// An idle one is forgotten, and its id is unknown again.
		await context.storage.mcpSessions.deleteIdle(new Date(context.now.getTime() + 1));
		expect(await code(await call(restarted, start, session))).toBe("session-required");
	});

	it("leaves a document as it was for a Planner's update made in no turn, and rewrites it for the same call in one", async () => {
		let context = setup();
		context.github.repositoryValue.permissions.push = true;
		let opened = await plan(context);
		await Service.close(opened.plan);
		let adapter = hosted(context.auth, { lease: () => opened.lease });
		// A call made in no live turn is the Planner credential's, made as nobody.
		let mcp = handler({
			...adapter,
			caller: async request => {
				let caller = await adapter.caller(request);
				return caller && request.headers.has("x-in-turn")
					? caller
					: caller && { ...caller, launch: { unpaid: true } as never };
			},
		});
		let update = (inTurn: boolean, revision: number, key: string) =>
			mcp(
				new Request("https://chopin.test/mcp", {
					method: "POST",
					headers: { authorization: "Bearer allowed", ...(inTurn ? { "x-in-turn": "1" } : {}) },
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: {
							name: "update_document",
							arguments: {
								id: opened.channel.id,
								revision,
								plan: `# Revised\n\nBy ${key}.\n`,
								idempotencyKey: key,
							},
						},
					}),
				}),
			);
		// The document is at revision 1: a change made as nobody would move it on.
		expect(await code(await update(false, 1, "nobody"))).toBe("turn-required");
		let made = (await (await update(true, 1, "allowed")).json()).result;
		expect(made.isError).toBeUndefined();
		expect(made.structuredContent).toMatchObject({
			revision: 2,
			source: "# Revised\n\nBy allowed.\n",
		});
	});

	it("records where a revision's files were pushed, once checked on GitHub, and keeps it", async () => {
		let context = setup();
		context.github.repositoryValue.permissions.push = true;
		let opened = await plan(context);
		await Service.close(opened.plan);
		let revision = 999;
		let mcp = handler(hosted(context.auth, { lease: () => opened.lease }));
		let record = (args: Record<string, unknown>) =>
			call(mcp, {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "record_plan_source",
					arguments: { id: opened.channel.id, revision, ...args },
				},
			});
		let pushed = { branch: "plans/release", commit: "c".repeat(40) };
		context.github.commits.add(pushed.commit);

		expect(await code(await record({ ...pushed, commit: "abc" }))).toBe("invalid-plan-source");
		expect(await code(await record({ ...pushed, branch: "a..b" }))).toBe("invalid-plan-source");
		expect(await code(await record({ ...pushed, commit: "d".repeat(40) })))
			.toBe("plan-source-unavailable");
		// A revision the document hasn't reached is refused with the one it has.
		let conflict = (await (await record(pushed)).json()).result.structuredContent;
		expect(conflict).toEqual({ code: "revision-conflict", revision: expect.any(Number) });
		revision = conflict.revision;
		let recorded = await (await record(pushed)).json();
		expect(recorded.result.isError).toBeUndefined();
		expect(recorded.result.structuredContent).toEqual({ recorded: true, revision, ...pushed });
		// Recording it again answers the same.
		expect((await (await record(pushed)).json()).result.structuredContent)
			.toEqual(recorded.result.structuredContent);
		let stored = await context.storage.collaboration.load(opened.channel.id, context.now);
		expect((await Service.readStored(stored!)).planSources).toEqual([{ revision, ...pushed }]);

		context.github.repositoryValue.permissions.push = false;
		expect(await code(await record(pushed))).toBe("repository-forbidden");
	});

	it("returns document-archived cleanly when a channel is archived concurrently during update_document, record_plan_source, or set_plan_state", async () => {
		let context = setup();
		context.github.repositoryValue.permissions.push = true;
		let opened = await plan(context);
		await Service.close(opened.plan);
		let commit = "d".repeat(40);
		context.github.commits.add(commit);

		let origCommit = context.storage.collaboration.commit.bind(context.storage.collaboration);
		let archiveOnNextCommit = false;
		(context.storage.collaboration as { commit: typeof origCommit }).commit = async input => {
			if (archiveOnNextCommit) {
				archiveOnNextCommit = false;
				await context.storage.channels.archive({
					id: opened.channel.id,
					now: context.now,
					lease: opened.lease,
				});
			}
			return origCommit(input);
		};

		let mcp = handler(hosted(context.auth, { lease: () => opened.lease }));
		// Opening under hosted documentTitles normalizes the seed document to revision 1.
		let rev = 1;
		// 1. update_document races with archive -> clean document-archived refusal (not fatal or 500).
		archiveOnNextCommit = true;
		let updateRes = await call(mcp, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "update_document",
				arguments: {
					id: opened.channel.id,
					revision: rev,
					plan: "# Archived mid-flight\n",
					idempotencyKey: "race-update-1",
				},
			},
		});
		expect(await code(updateRes)).toBe("document-archived");

		// Restore and test record_plan_source racing with archive.
		await context.storage.channels.restore({ id: opened.channel.id, now: context.now });
		archiveOnNextCommit = true;
		let sourceRes = await call(mcp, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: {
				name: "record_plan_source",
				arguments: {
					id: opened.channel.id,
					revision: rev,
					branch: "plans/race",
					commit,
				},
			},
		});
		expect(await code(sourceRes)).toBe("document-archived");

		// Restore and test set_plan_state racing with archive.
		await context.storage.channels.restore({ id: opened.channel.id, now: context.now });
		archiveOnNextCommit = true;
		let stateRes = await call(mcp, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: {
				name: "set_plan_state",
				arguments: {
					id: opened.channel.id,
					state: "draft",
					reason: "Drafting",
					revision: rev,
					idempotencyKey: "race-state-1",
				},
			},
		});
		expect(await code(stateRes)).toBe("document-archived");
	});

	it("keeps live and reopened documents unchanged when a source document is archived during MCP orchestrate index", async () => {
		let context = setup();
		context.github.repositoryValue.permissions.push = true;
		let opened = await plan(context);
		let originalSource = Service.source(opened.plan);
		let childId = crypto.randomUUID();
		await context.storage.channels.create({
			id: childId,
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Follow-on doc",
			createdBy: "U_allowed",
			createdFrom: opened.channel.id,
			now: context.now,
		});

		let live = Rooms.hold(opened.channel.id);
		live.room.plan = opened.plan;
		let origCreatedFrom = context.storage.channels.createdFrom.bind(context.storage.channels);
		let origCommit = context.storage.collaboration.commit.bind(context.storage.collaboration);
		let archiveOnCreatedFrom = false;
		let archiveOnCommit = false;
		(context.storage.channels as { createdFrom: typeof origCreatedFrom }).createdFrom = async (
			id,
			limit,
		) => {
			let rows = await origCreatedFrom(id, limit);
			if (archiveOnCreatedFrom && id === opened.channel.id) {
				archiveOnCreatedFrom = false;
				await context.storage.channels.archive({
					id: opened.channel.id,
					now: context.now,
					lease: opened.lease,
				});
			}
			return rows;
		};
		(context.storage.collaboration as { commit: typeof origCommit }).commit = async input => {
			if (archiveOnCommit && input.channelId === opened.channel.id) {
				archiveOnCommit = false;
				await context.storage.channels.archive({
					id: opened.channel.id,
					now: context.now,
					lease: opened.lease,
				});
			}
			return origCommit(input);
		};

		let adapter = hosted(context.auth, { lease: () => opened.lease });
		let caller = await adapter.caller(request("Bearer allowed"));
		if (!caller || !adapter.documents) throw new Error("document adapter unavailable");
		let mcp = handler(adapter);
		let runIndex = (id: number) =>
			call(mcp, {
				jsonrpc: "2.0",
				id,
				method: "tools/call",
				params: {
					name: "orchestrate",
					arguments: { id: opened.channel.id, operation: "index" },
				},
			});

		try {
			// Case A: archived after outer lifecycle check, before serializeDocument's re-check.
			archiveOnCreatedFrom = true;
			let lockedRes = (await (await runIndex(1)).json()).result;
			expect(lockedRes.isError).toBeUndefined();
			expect(lockedRes.structuredContent.index).toMatchObject({
				state: "refused",
				reason: "document-unavailable",
			});
			expect(Service.source(opened.plan)).toBe(originalSource);
			expect(Service.source(opened.plan)).not.toContain("Documents created from this one");
			let readA = await adapter.documents.read(caller, opened.channel.id);
			expect(readA?.source).toBe(originalSource);

			// Case B: restored, then archived concurrently right as commit runs after live Yjs edit.
			await context.storage.channels.restore({ id: opened.channel.id, now: context.now });
			archiveOnCommit = true;
			let raceRes = (await (await runIndex(3)).json()).result;
			expect(raceRes.isError).toBeUndefined();
			expect(raceRes.structuredContent.index).toMatchObject({
				state: "refused",
				reason: "document-unavailable",
			});
			// Dirty live room is evicted immediately and subsequent live/MCP reads see original text.
			expect(Service.discarded(opened.plan)).toBe(true);
			expect(Rooms.get(opened.channel.id)?.plan).toBeUndefined();
			expect(Service.source(opened.plan)).toBe(originalSource);
			let readB = await adapter.documents.read(caller, opened.channel.id);
			expect(readB?.source).toBe(originalSource);
			expect(readB?.source).not.toContain("Documents created from this one");

			// Sidecar maintenance + close checkpoint must never persist the refused index table.
			opened.plan.chat.initiativePaused = true;
			await Service.close(opened.plan);
			let reopened = await Service.open(opened.channel.id, {
				documentTitles: true,
				storage: context.storage,
				lease: () => opened.lease,
				fatal: err => {
					throw err;
				},
			}, opened.plan.server);
			try {
				expect(Service.source(reopened)).toBe(originalSource);
				expect(Service.source(reopened)).not.toContain("Documents created from this one");
			} finally {
				await Service.close(reopened);
			}
		} finally {
			live.release();
			Rooms.forget(live.room);
			await Service.close(opened.plan);
		}
	});
});
