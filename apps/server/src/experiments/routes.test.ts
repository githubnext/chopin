import { SQL } from "bun";
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { MICROVMS, WINDOWS_SESSIONS } from "../testing/microvms";
import { machineStoreAnswer, repositoryStoreAnswer } from "@chopin/protocol/machine-store";
import {
	POOL_STORE_ANSWER,
	READ_BY_0_0_67,
	REPOSITORY_STORE_ANSWER,
} from "@chopin/protocol/machine-store.test-fixtures";
import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "@chopin/experiment/fixtures";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_SANDBOX_FIX_HEADER,
	CONNECTOR_SANDBOX_HEADER,
	CONNECTOR_SANDBOX_REASON_HEADER,
	CONNECTOR_SNAPSHOT_KEYS_HEADER,
	CONNECTOR_UPDATE_REQUIRED,
	CONNECTOR_VERSION_HEADER,
	resourcesHeaders,
} from "@chopin/protocol/connector";
import { runOwner } from "../ai/launches";
import { runClaimValue } from "../auth/launch-token-read";
import { Admission } from "../auth/admission";
import { AllowedTeams } from "../auth/teams";
import type { AllowedTeam, AuthConfig } from "../auth/config";
import { Machines } from "../auth/machines";
import { Sessions } from "../auth/session";
import { GitHubError } from "../github/client";
import { attachLink } from "../harness/remote/registry";
import type { AgentLink } from "../harness/remote/link";
import type { PlannerAttachments } from "../harness/remote/attachments";
import type { GitHub, GitHubTeamIds } from "../github/client";
import { Router } from "../http/router";
import { registerGitHubWebhook } from "../auth/github-webhook";
import { MemoryStorage } from "../storage/memory/adapter";
import { PostgresStorage } from "../storage/postgres/adapter";
import type { StorageAdapter } from "../storage/port";
import { CONNECTOR_PROTOCOLS, registerExperimentRoutes } from "./routes";
import type { GitHubApp } from "../github/app";
import type { PullRequestApi } from "../github/pull-requests";
import type { PoolAttestationConfig } from "./pool-attestation";
import { type SignedEnvelope, signer, trustedKeys, verifySigned } from "./pool-signed";
import type { ImdsVerifier } from "./pool-imds";
import { azureSubscription, azureVm, imdsFixture } from "./pool-imds.test-fixtures";
import { createLocalJWKSet, SignJWT } from "jose";
import type { JWTVerifyGetKey } from "jose";
import { handler } from "../mcp";
import { hosted, locateDocument } from "../mcp/hosted";
import { credentialDigest, McpTokens, RUN_MCP_TOKEN_MS } from "./mcp-token";
import { registerOAuthRoutes } from "../oauth/server";
import type { OAuthServer } from "../oauth/server";
import {
	AI_LAUNCH_CREDENTIAL_TYPE,
	MACHINE_TOKEN_TYPE,
	PLANNER_CREDENTIAL_TYPE,
	RUN_CREDENTIAL_TYPE,
	TOKEN_EXCHANGE,
} from "../oauth/exchange";
import { runnerKey } from "./runner-key";
import { PROVIDER_SECRETS, providerWordsWithSecrets } from "../chat/provider-secrets.test-fixtures";
import { Connections } from "./connections";
import { testLease } from "../storage/contract-support";
import { ChannelArchived, ChannelMissing } from "../storage/errors";
import type { ImplementationConnector } from "../tasks/connector";
import type { RepositoryLaunch } from "../machine-store/repositories";
import { AiCredentialError } from "../ai/credentials";
import { EndedLaunches } from "../ai/ended-launches";
import type { AiCredentials, AiLaunch, AiLaunchGrants, SessionLaunch } from "../ai/credentials";
import { AI_ACCOUNT_UNCHECKED_RUN, NO_AI_ACCOUNT_RUN } from "@chopin/protocol/ai-credentials";
import { MachineStores } from "../machine-store/service";
import { FakeMachineStoreServer } from "../machine-store/fake-server.test-fixtures";
import { MachinePlanners } from "../harness/remote/machine-planners";
import { launchIssuers, registerIssuers } from "../machine-issuers";
import { repositoryStoreName } from "../machine-store/names";
import { RepositoryStores } from "../machine-store/repositories";
import { fakeAzure, fakeSnapshotStore } from "../snapshot-store/fake-azure.test-fixtures";
import { SnapshotStore } from "../snapshot-store/store";
import { storedMachineMay } from "../testing/machine-may";
import { localWrapper, SnapshotKeys } from "../snapshot-store/data-keys";
import { type BuilderJob, jobOf } from "../../../connector/src/base-builder";
import { baseEngine, engineCheckpoint } from "../../../connector/src/base-engine";
import { atomicSnapshots } from "../../../connector/src/testing/atomic-snapshots";
import { applyRequestTimeout, BASE_REPORT_SECONDS } from "../http/timeout";
import { Requests, routedRequest } from "../handover/requests";
import type { SnapshotKeyWrapper } from "../snapshot-store/data-keys";

function text(value: { result: { content: Array<{ text: string }> } }) {
	return JSON.parse(value.result.content[0].text);
}

function error(value: { result: { isError?: boolean; content: Array<{ text: string }> } }) {
	return value.result.isError ? value.result.content[0].text : "";
}

/**
 * What a current connector sends with every request, and as it connects, that its agents run in
 * microVMs; browser routes ignore it.
 */
const CURRENT = {
	[CONNECTOR_VERSION_HEADER]: "dev",
	[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
	// It keeps Chopin's snapshot keys in memory alone, as a pool machine with no swap on says.
	[CONNECTOR_SNAPSHOT_KEYS_HEADER]: "memory",
	...MICROVMS,
};

/** What a current Linux pool machine of the pool's size says as it pairs and connects. */
const POOL_LINUX = { ...CURRENT, [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" };
const POOL_WINDOWS = {
	...CURRENT,
	...WINDOWS_SESSIONS,
	[CONNECTOR_CAPABILITIES_HEADER]: "os:windows,arch:x64,size:8",
};

/** The build connector of a server with no builds anywhere, for tests of the polls alone. */
function noBuilds(): ImplementationConnector {
	let none: Pick<
		ImplementationConnector,
		"poll" | "busy" | "going" | "place" | "connected" | "disconnected" | "revoked"
	> = {
		poll: async () => ({ offers: [], busy: false }),
		busy: async () => false,
		going: async () => [],
		place: async () => {},
		connected: async () => {},
		disconnected: async () => {},
		revoked: async () => {},
	};
	return none as ImplementationConnector;
}

async function setup(
	shared?: { storage: StorageAdapter; lease: unknown },
	{ durable = true, origin = "https://chopin.test", ...extra }: {
		implementations?: () => ImplementationConnector | undefined;
		origin?: string;
		/** Whether machines hold their own GitHub authorization, as everywhere but AUTH_MODE=local. */
		durable?: boolean;
		app?: GitHubApp;
		ai?: () => AiCredentials | undefined;
		machineStores?: MachineStores;
		repositoryStores?: RepositoryStores;
		/** The chopin release this server recommends; `0.1.3` unless said. */
		connectorVersion?: string | undefined;
		/** Whom this Chopin admits: GitHub logins, organizations and teams; everyone unless said. */
		allowed?: { users?: string[]; organizations?: string[]; teams?: AllowedTeam[] };
		/** The GitHub logins of the pool's operators (CHOPIN_OPERATORS); none unless said. */
		operators?: string[];
		/**
		 * The people whose authorization GitHub refuses: their sign-ins' tokens are answered with 401,
		 * refreshed or not.
		 */
		refusing?: Set<string>;
		/** How pool machines pair with their Azure VM's attestation; not at all unless said. */
		attestation?: PoolAttestationConfig;
		snapshotImages?: AuthConfig["snapshotImages"];
		tenantKeys?: JWTVerifyGetKey;
		verifyPoolImds?: ImdsVerifier;
		/** Told when a document's runner's OS or phase may have changed. */
		runnerChanged?: (documentId: string) => void;
		/** Whether Chopin's OAuth authorization server is served, with token exchange. */
		oauth?: boolean;
		plannerNotice?: (documentId: string, text: string, id?: string) => unknown;
		/** Where pool Planners keep their saved files (SNAPSHOT_STORE_URL). */
		snapshotStore?: SnapshotStore;
		/** Posts an operator's line in a document's Chat (`POST /api/pool/notices`). */
		operatorNotice?: (
			documentId: string,
			notice: { id: string; text: string },
		) => Promise<"posted" | "skipped" | void>;
		/** Whether `/mcp` offers launches the pull request tools (GITHUB_TOOLS=on). */
		githubTools?: true;
		/** GIT_RELAY=off: the version answer advertises no relay. */
		gitRelayOff?: true;
		/** GitHub's pull request endpoints for those tools; GitHub's own unless said. */
		pullRequestApi?: PullRequestApi;
		/** Where the server's attached Planners are held; none unless said. */
		attachments?: () => PlannerAttachments | undefined;
		/** The most live pool connections this server takes at once (POOL_CONNECTIONS_MAX). */
		poolConnectionsMax?: number;
		/** The secret Chopin's git proxy holds (GIT_PROXY_SECRET); no git proxy unless said. */
		gitProxy?: { secret: string };
		/** Whether `/api/connector/version` advertises `gitPush: true` (GIT_PROXY_PUSH=on). */
		gitProxyPush?: true;
		/** The key that wraps snapshot keys, which turns snapshot encryption on; off unless said. */
		snapshotKeyWrapper?: SnapshotKeyWrapper;
	} = {},
) {
	let storage = shared?.storage ?? new MemoryStorage();
	let now = new Date();
	for (let id of ["alice", "bob"]) await storage.users.put({ id, login: id, avatarUrl: "", now });
	async function document(repository = "repo") {
		let id = crypto.randomUUID();
		await storage.channels.create({
			id,
			repositoryId: repository,
			repositoryOwner: "org",
			repositoryName: repository,
			title: `Investigate ${id}`,
			createdBy: "alice",
			now,
		});
		return id;
	}
	let documentId = await document();
	let lease = (shared?.lease as Awaited<ReturnType<typeof storage.leases.acquire>>)
		?? (await storage.leases.acquire("writer", "test", 60_000))!;
	let refusing = extra.refusing;
	/** What was minted on a person's word ends once they are signed out everywhere, as main.ts wires it. */
	let everywhere = {
		onSignedOutEverywhere: async (userId: string) => runtime.userEnded(userId),
	};
	let sessions = new Sessions(
		storage,
		true,
		undefined,
		refusing
			? {
				...everywhere,
				authorize: async user => {
					if (refusing.has(user.id)) throw new GitHubError("Bad credentials", 401);
					return true;
				},
				refresh: async () => ({
					accessToken: "token",
					accessExpiresIn: 3600,
					refreshToken: "refresh",
					refreshExpiresIn: 7200,
				}),
			}
			: everywhere,
	);
	let grant = {
		accessToken: "token",
		accessExpiresIn: 3600,
		refreshToken: "refresh",
		refreshExpiresIn: 7200,
	};
	let alice = await sessions.issue("alice", grant);
	let bob = await sessions.issue("bob", grant);
	/** The GitHub tokens repository checks were made with, most recent last. */
	let checked: string[] = [];
	let github = {
		user: async () => ({ id: "alice", login: "alice", avatarUrl: "" }),
		repository: async (_token: string, owner: string, name: string) => ({
			id: name,
			owner,
			name,
			fullName: `${owner}/${name}`,
			defaultBranch: "main",
			permissions: { pull: true, push: name !== "readonly", admin: false },
		}),
		repositoryAccess: async (token: string, owner: string, name: string) => {
			checked.push(token);
			let push = name !== "readonly";
			return {
				id: name,
				owner,
				name,
				fullName: `${owner}/${name}`,
				defaultBranch: "main",
				permissions: { pull: true, push, admin: false },
			};
		},
		/** The App is installed on every repository and may write; `readonly` is only read. */
		installedRepository: async (_token: string, owner: string, name: string) => ({
			repository: {
				id: name,
				owner,
				name,
				fullName: `${owner}/${name}`,
				defaultBranch: "main",
				permissions: { pull: true, push: name !== "readonly", admin: false },
			},
			installation: { id: "1", writable: { contents: true, pullRequests: true } },
		}),
		/** Each repository's default branch is at a commit of its name's first letter. */
		branchHead: async (_token: string, _owner: string, name: string) =>
			(/^[a-f]/.test(name) ? name[0]! : "c").repeat(40),
	} as unknown as GitHub;
	let {
		allowed,
		operators,
		refusing: _refusing,
		attestation,
		oauth,
		snapshotImages,
		githubTools,
		gitRelayOff,
		gitProxy,
		gitProxyPush,
		snapshotKeyWrapper,
		...rest
	} = extra;
	let config = {
		origin,
		appSlug: "test",
		clientId: "test",
		clientSecret: "secret",
		encryptionKey: new Uint8Array(32).fill(3),
		...(allowed?.users ? { allowedUsers: new Set(allowed.users) } : {}),
		...(allowed?.organizations ? { allowedOrganizations: new Set(allowed.organizations) } : {}),
		...(allowed?.teams ? { allowedTeams: allowed.teams } : {}),
		...(operators ? { operators: new Set(operators) } : {}),
		...(attestation ? { poolAttestation: attestation } : {}),
		...(snapshotImages ? { snapshotImages } : {}),
		...(githubTools ? { githubTools } : {}),
		...(gitRelayOff ? { gitRelayOff } : {}),
		...(gitProxy ? { gitProxy } : {}),
		...(gitProxyPush ? { gitProxyPush } : {}),
	};
	/** Time moved on (`offset`), and a step of the wall clock alone (`stepped`). */
	let clock = { offset: 0, stepped: 0 };
	let machines = new Machines(storage, () => new Date(Date.now() + clock.offset + clock.stepped), {
		key: durable ? config.encryptionKey : undefined,
		lease: () => lease,
		revoked: async id => {
			await extra.machineStores?.disable(id);
			await extra.repositoryStores?.machineEnded(id);
		},
	});
	let router = new Router();
	let lock = { locked: false, documents: new Set<string>() };
	let auth = {
		storage,
		sessions,
		github,
		config,
		admission: new Admission(config, github),
		teams: new AllowedTeams(config.allowedTeams ?? [], {
			app: extra.app,
			store: storage.allowedTeams,
			lease: () => lease,
		}),
		clock: () => new Date(Date.now() + clock.offset + clock.stepped),
		machines,
		oauth: undefined as OAuthServer | undefined,
	};
	if (oauth) {
		auth.oauth = registerOAuthRoutes(router, {
			config: config as never,
			storage,
			sessions,
			admission: auth.admission,
			clock: auth.clock,
			signIn: async () => new Response(null, { status: 302 }),
		});
	}
	let runtime = registerExperimentRoutes(router, auth as never, {
		lease: () => lease,
		changed: () => {},
		context: async () => ({ source: "# Context", revision: 0 }),
		canMutate: async id => !lock.locked && !lock.documents.has(id),
		connectorVersion: "0.1.3",
		monotonic: () => globalThis.performance.now() + clock.offset,
		...(snapshotKeyWrapper
			? { snapshotKeys: new SnapshotKeys(snapshotKeyWrapper, storage.machines) }
			: {}),
		...rest,
	});
	async function request(
		path: string,
		body?: unknown,
		cookie?: string,
		token?: string,
		extra: Record<string, string> = CURRENT,
	) {
		return (await router.handle(
			new Request(`https://chopin.test${path}`, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					"content-type": "application/json",
					origin: config.origin,
					...(cookie ? { cookie: cookie.split(";")[0] } : {}),
					...(token ? { authorization: `Bearer ${token}` } : {}),
					...extra,
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		))!;
	}
	async function tool(token: string, name: string, args: unknown) {
		return (await request(
			"/connector/mcp",
			{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
			undefined,
			token,
		)).json();
	}
	/**
	 * A pool machine, paired by an operator and owned by nobody, connected as a pool VM's connector
	 * does: with no checkout, for any repository, saying its OS and size and that it runs Planners.
	 */
	async function pairPool(label = "pool-linux-1") {
		let { machine, token } = await machines.pairPool(label);
		return connectPool(machine.id, token, label);
	}
	/**
	 * A pool machine leased as `document`'s runner for `user`'s work, as the line leases one, and
	 * connected as `pairPool`'s is. It is leased before this server first reads the pool's runners,
	 * as one leased before a restart is.
	 */
	async function pairRunner(document: string, user = "alice", label = "pool-linux-1") {
		let { machine, token } = await machines.pairPool(label);
		let runner = { key: runnerKey(document, user), document, userId: user };
		expect(await storage.machines.lease(lease, machine.id, runner, new Date())).toBe(true);
		return connectPool(machine.id, token, label);
	}
	/**
	 * A person's own machine, as one paired before people's machines went and not yet revoked, and
	 * its token.
	 */
	async function personal(userId = "alice") {
		let token = `chopin_m_${crypto.randomUUID().replaceAll("-", "").padEnd(43, "p")}`;
		let id = crypto.randomUUID();
		await storage.machines.create({
			id,
			owner: { kind: "user", userId },
			label: "Laptop",
			repositories: [],
			autoRun: false,
			tokenHash: new Uint8Array(new Bun.CryptoHasher("sha256").update(token).digest()),
			createdAt: new Date(),
			lastSeenAt: new Date(),
		});
		return { machine: id, machineToken: token };
	}
	/** A pool machine's connector connects with its machine token, as `pairPool`'s does. */
	function openPool(machineToken: string, extra: Record<string, string> = {}) {
		return request(
			"/api/connector/connections",
			{ label: "pool-linux-1", checkouts: [] },
			undefined,
			machineToken,
			{
				...CURRENT,
				[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8",
				[CONNECTOR_PLANNER_COMMAND_HEADER]: "1",
				...extra,
			},
		);
	}
	async function connectPool(machine: string, token: string, label: string) {
		let opened = await (await request(
			"/api/connector/connections",
			{ label, checkouts: [] },
			undefined,
			token,
			{
				...CURRENT,
				[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8",
				[CONNECTOR_PLANNER_COMMAND_HEADER]: "1",
			},
		)).json();
		return { machine, machineToken: token, ...opened };
	}
	return {
		router,
		storage,
		lease,
		sessions,
		config,
		alice,
		bob,
		document,
		documentId,
		request,
		tool,
		pairPool,
		pairRunner,
		personal,
		openPool,
		checked,
		clock,
		lock,
		runtime,
		auth,
	};
}

/** A request with any method, as a browser or a script sends one. */
async function send(
	context: Awaited<ReturnType<typeof setup>>,
	method: string,
	path: string,
	options: { body?: unknown; cookie?: string; token?: string } = {},
) {
	return (await context.router.handle(
		new Request(`https://chopin.test${path}`, {
			method,
			headers: {
				"content-type": "application/json",
				...(options.cookie
					? { cookie: options.cookie.split(";")[0], origin: context.config.origin }
					: {}),
				...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
			},
			...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
		}),
	))!;
}

test("an operator signs a person out everywhere, ending every sign-in of theirs; nobody else can", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let refused = await send(context, "POST", "/api/operators/people/alice/sign-out-everywhere", {
		body: {},
		cookie: context.bob.cookie,
	});
	expect(refused.status).toBe(403);
	expect((await refused.json()).error).toBe("operator-required");
	expect(await context.sessions.forUser("alice")).toBeDefined();
	let other = await context.sessions.issue("bob", {
		accessToken: "token",
		accessExpiresIn: 28_800,
		refreshToken: "refresh",
		refreshExpiresIn: 86_400,
	});
	// It takes no fields: one sent is refused, and nobody is signed out.
	let fielded = await send(context, "POST", "/api/operators/people/bob/sign-out-everywhere", {
		body: { reason: "left" },
		cookie: context.alice.cookie,
	});
	expect([fielded.status, (await fielded.json()).message]).toEqual([
		400,
		"The request doesn't fit this route: it has a field this route doesn't take (it takes no fields).",
	]);
	expect(await context.sessions.forUser("bob")).toBeDefined();
	let done = await send(context, "POST", "/api/operators/people/bob/sign-out-everywhere", {
		body: {},
		cookie: context.alice.cookie,
	});
	expect(done.status).toBe(200);
	expect(await done.json()).toEqual({ signedOut: "bob", ended: 2 });
	expect(await context.sessions.forUser("bob")).toBeUndefined();
	expect(await context.storage.sessions.get(other.id, new Date())).toBeUndefined();
	// Their browser is signed out with them.
	let browser = new Request("https://chopin.test/", {
		headers: { cookie: context.bob.cookie.split(";")[0]! },
	});
	expect(await context.sessions.authenticate(browser)).toBeUndefined();
	let unknown = await send(context, "POST", "/api/operators/people/nobody/sign-out-everywhere", {
		body: {},
		cookie: context.alice.cookie,
	});
	expect(unknown.status).toBe(404);
});

test("an operator endpoint that can't answer now, as while the database is away, says when to ask again", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let away = spyOn(context.storage.pool, "createScalerToken").mockImplementation(async () => {
		throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
	});
	try {
		let answer = await send(context, "POST", "/api/pool/scaler-tokens", {
			body: { name: "scaler-1" },
			cookie: context.alice.cookie,
		});
		expect(answer.status).toBe(503);
		expect(answer.headers.get("retry-after")).toBe("5");
		// Nothing of why reaches the caller: the database's own words stay in the server's log.
		expect(await answer.json()).toEqual({ error: "unavailable" });
	} finally {
		away.mockRestore();
	}
	// A refusal that isn't about now, such as a body that doesn't fit, names no wait.
	let unfit = await send(context, "POST", "/api/pool/scaler-tokens", {
		body: { label: "scaler-1" },
		cookie: context.alice.cookie,
	});
	expect(unfit.status).toBe(400);
	expect(unfit.headers.get("retry-after")).toBeNull();
});

test("only an operator mints a pool pairing key, signed in or with their own GitHub token", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let minted = await send(context, "POST", "/api/pool/pairing-keys", {
		body: { label: "pool-linux-1" },
		cookie: context.alice.cookie,
	});
	expect(minted.status).toBe(201);
	let { key, label, expiresAt } = await minted.json();
	expect(key).toMatch(/^chopin_pk_[A-Za-z0-9_-]{43}$/);
	expect(label).toBe("pool-linux-1");
	expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(14 * 60_000);
	expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000);
	// Its digest, never the key, is what Chopin keeps; it pairs that label once.
	let digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(key).digest());
	let lease = await testLease(context.storage);
	expect(await context.storage.pool.spendPairingKey(lease, digest, "pool-linux-1", new Date()))
		.toBeString();
	expect(await context.storage.pool.spendPairingKey(lease, digest, "pool-linux-1", new Date()))
		.toBeUndefined();
	// The operator's own GitHub token, as a deploy script gets from gh auth token, works too.
	let scripted = await send(context, "POST", "/api/pool/pairing-keys", {
		body: { label: "pool-linux-2", ttlMinutes: 60 },
		token: "token",
	});
	expect(scripted.status).toBe(201);
	// Anyone else is refused, and so is a key's life past an hour.
	let refused = await send(context, "POST", "/api/pool/pairing-keys", {
		body: { label: "pool-linux-3" },
		cookie: context.bob.cookie,
	});
	expect(refused.status).toBe(403);
	expect((await refused.json()).error).toBe("operator-required");
	expect(
		(await send(context, "POST", "/api/pool/pairing-keys", {
			body: { label: "pool-linux-3", ttlMinutes: 61 },
			cookie: context.alice.cookie,
		})).status,
	).toBe(400);
	// A body that doesn't fit says which fields didn't, and never echoes a value sent.
	let misnamed = await send(context, "POST", "/api/pool/scaler-tokens", {
		body: { label: "scaler-secret-label" },
		cookie: context.alice.cookie,
	});
	expect(misnamed.status).toBe(400);
	let said = await misnamed.json() as { error: string; message: string };
	expect(said.error).toBe("invalid-request");
	expect(said.message).toBe(
		"The request doesn't fit this route: `name` needs a string; it has a field this route doesn't "
			+ "take (it takes only `name`).",
	);
	// Nothing sent is quoted back, a field it doesn't take included: one may hold a secret.
	let keyed = await send(context, "POST", "/api/pool/scaler-tokens", {
		body: { name: "scaler-1", "chopin_pk_not-a-field": "scaler-secret-value" },
		cookie: context.alice.cookie,
	});
	let keyedSaid = JSON.stringify(await keyed.json());
	expect(keyed.status).toBe(400);
	for (let sent of ["scaler-secret-label", "chopin_pk_not-a-field", "scaler-secret-value"]) {
		expect(said.message + keyedSaid).not.toContain(sent);
	}
	let unread = (await context.router.handle(
		new Request("https://chopin.test/api/pool/status-tokens", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				cookie: context.alice.cookie.split(";")[0]!,
				origin: context.config.origin,
			},
			body: "{name",
		}),
	))!;
	expect([unread.status, await unread.json()]).toEqual([400, {
		error: "invalid-request",
		message: "The request body isn't JSON.",
	}]);
	// Without operators, there is no pool to manage.
	let none = await setup();
	let disabled = await send(none, "POST", "/api/pool/pairing-keys", {
		body: { label: "pool-linux-1" },
		cookie: none.alice.cookie,
	});
	expect(disabled.status).toBe(404);
	expect((await disabled.json()).error).toBe("pool-disabled");
});

test("a request whose body isn't there, isn't an object or fits no form says what the route needs", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let refusal = async (method: string, path: string, body?: unknown) => {
		let answer = await send(context, method, path, { body, cookie: context.alice.cookie });
		return [answer.status, await answer.json()];
	};
	let refused = (message: string) => [400, { error: "invalid-request", message }];
	expect(await refusal("POST", "/api/pool/scaler-tokens")).toEqual(
		refused("The request has no body: send its fields as JSON."),
	);
	expect(await refusal("POST", "/api/pool/scaler-tokens", ["scaler"])).toEqual(
		refused("The request doesn't fit this route: the body needs an object."),
	);
	expect(await refusal("POST", "/api/pool/pairing-keys", { label: "pool-1", ttlMinutes: 1.5 }))
		.toEqual(refused("The request doesn't fit this route: `ttlMinutes` needs a whole number."));
	// The composer's OS menu sends { os }: what of that form didn't fit is said, not only that no
	// form did.
	let needs = `/api/documents/${context.documentId}/needs`;
	expect(await refusal("PUT", needs, { os: "macos" })).toEqual(
		refused('The request doesn\'t fit this route: `os` takes one of "linux", "windows".'),
	);
	expect(await refusal("PUT", needs, { needs: ["x".repeat(101)] })).toEqual(
		refused("The request doesn't fit this route: `needs.0` needs at most 100 characters."),
	);
	expect(await refusal("PUT", needs, {})).toEqual(
		refused(
			"The request doesn't fit this route: the body needs one of these forms: `{ needs }` or `{ os }`.",
		),
	);
});

test("the scaler's VM mapping refuses a body that isn't JSON, or isn't there, saying so", async () => {
	let keys = await snapshotPairing();
	let context = await setup(undefined, keys.config);
	let { token } = await scaler(context);
	let map = async (body?: string) => {
		let answer = (await context.router.handle(
			new Request("https://chopin.test/api/pool/attestations/mappings", {
				method: "PUT",
				headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
				...(body === undefined ? {} : { body }),
			}),
		))!;
		return [answer.status, await answer.json()];
	};
	expect(await map("{resourceId")).toEqual([400, {
		error: "invalid-request",
		message: "The request body isn't JSON.",
	}]);
	expect(await map()).toEqual([400, {
		error: "invalid-request",
		message: "The request has no body: send its fields as JSON.",
	}]);
	expect(await map(JSON.stringify({ resourceId: keys.resource("vm-1"), vmId: "vm-1" }))).toEqual([
		400,
		{
			error: "invalid-request",
			message: "The request doesn't fit this route: `vmId` needs the guid format.",
		},
	]);
	expect(await map(JSON.stringify({ resourceId: "/subscriptions/x", vmId: crypto.randomUUID() })))
		.toEqual([400, {
			error: "invalid-request",
			message:
				"resourceId isn't a virtual machine's Azure resource ID: give /subscriptions/SUBSCRIPTION/resourceGroups/GROUP/providers/Microsoft.Compute/virtualMachines/NAME.",
		}]);
	// Only a mapping being made says when its VM was made: removing one takes no createdAt.
	let removing = await vmMapping(
		context,
		token,
		keys.resource("vm-1"),
		crypto.randomUUID(),
		"DELETE",
		new Date().toISOString(),
	);
	expect([removing.status, await removing.json()]).toEqual([400, {
		error: "invalid-request",
		message:
			"The request doesn't fit this route: it has a field this route doesn't take (it takes only `resourceId` and `vmId`).",
	}]);
});

test("a pool machine pairs once with an operator's key for its label, owned by nobody, and replaces one of the same label", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let mint = async (label: string) =>
		(await (await send(context, "POST", "/api/pool/pairing-keys", {
			body: { label },
			cookie: context.alice.cookie,
		})).json()).key as string;
	let pair = (body: unknown) =>
		context.request("/api/connector/pairings", body, undefined, undefined, POOL_LINUX);
	let key = await mint("pool-linux-1");
	// Another label, another key's kind, or none at all: no machine.
	for (
		let body of [
			{ label: "pool-linux-2", pool: true, key },
			{ label: "pool-linux-1", pool: true, key: "chopin_k_" + "x".repeat(43) },
			{ label: "pool-linux-1", pool: true },
		]
	) {
		let refused = await pair(body);
		expect(refused.status).toBe(403);
		expect((await refused.json()).error).toBe("pool-key-invalid");
	}
	let paired = await pair({ label: "pool-linux-1", pool: true, key });
	expect(paired.status).toBe(200);
	let { token } = await paired.json();
	let machine = await context.auth.machines.authenticate(token);
	expect(machine).toMatchObject({
		owner: { kind: "pool" },
		label: "pool-linux-1",
		repositories: [],
	});
	expect(machine.credentials).toBeUndefined();
	// The key is spent.
	expect((await pair({ label: "pool-linux-1", pool: true, key })).status).toBe(403);
	// A fresh key for the label pairs a new machine, and the one before is revoked.
	let again = await pair({ label: "pool-linux-1", pool: true, key: await mint("pool-linux-1") });
	expect(again.status).toBe(200);
	expect((await context.storage.machines.get(machine.id))?.revokedAt).toBeInstanceOf(Date);
	await expect(context.auth.machines.authenticate(token)).rejects.toMatchObject({
		code: "machine-revoked",
	});
	// It asks for GitHub tokens only for its launches: never for an owner's own, which it has none of.
	let legacy = await context.request(
		"/api/connector/github-token",
		{ repository: "org/repo" },
		undefined,
		(await again.json()).token,
	);
	expect(legacy.status).toBe(400);
	expect((await legacy.json()).error).toBe("invalid-request");
	// A pool machine never has a checkout of its own.
	expect(
		(await pair({
			label: "pool-linux-3",
			pool: true,
			key: await mint("pool-linux-3"),
			repository: "org/repo",
			commit: "a".repeat(40),
		})).status,
	).toBe(400);
	// A person's own machine pairs no more, in the browser or with a person's key.
	for (
		let body of [
			{ label: "Laptop", repository: "org/repo", commit: "a".repeat(40) },
			{ label: "Laptop", key: "chopin_k_" + "x".repeat(43) },
		]
	) {
		let refused = await pair(body);
		expect(refused.status).toBe(404);
		expect(await refused.json()).toEqual({
			error: "not-found",
			message:
				"Chopin pairs only its pool's machines, with an operator's key or a VM's attestation.",
		});
	}
	// Without operators there is no pool to pair with.
	let none = await setup();
	let disabled = await none.request("/api/connector/pairings", {
		label: "pool-linux-1",
		pool: true,
		key,
	});
	expect(disabled.status).toBe(404);
	expect((await disabled.json()).error).toBe("pool-disabled");
});

test("a pool machine is stored with the labels it paired with: no read of the pool ever finds it saying no OS", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let key = (await (await send(context, "POST", "/api/pool/pairing-keys", {
		body: { label: "pool-linux-1" },
		cookie: context.alice.cookie,
	})).json()).key as string;
	// What a read of the pool finds the moment the machine is stored, as a demand or settle racing
	// the pairing would.
	let machines = context.storage.machines;
	let create = machines.create.bind(machines);
	let seen: (string[] | undefined)[] = [];
	machines.create = async (...args: Parameters<typeof create>) => {
		let made = await create(...args);
		seen.push((await machines.get(args[0].id))?.capabilities);
		return made;
	};
	let paired = await context.request(
		"/api/connector/pairings",
		{ label: "pool-linux-1", pool: true, key },
		undefined,
		undefined,
		{ ...CURRENT, [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
	);
	expect(paired.status).toBe(200);
	expect(seen).toEqual([["os:linux", "arch:x64", "size:8"]]);
});

test("a pool machine that doesn't say its OS once and its size on that OS's ladder is refused as it pairs and as it connects", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let mint = async (label: string) =>
		(await (await send(context, "POST", "/api/pool/pairing-keys", {
			body: { label },
			cookie: context.alice.cookie,
		})).json()).key as string;
	let said = (labels: string) => ({ ...CURRENT, [CONNECTOR_CAPABILITIES_HEADER]: labels });
	let pair = async (labels: string) =>
		context.request(
			"/api/connector/pairings",
			{ label: "pool-linux-1", pool: true, key: await mint("pool-linux-1") },
			undefined,
			undefined,
			said(labels),
		);
	let { token } = await context.auth.machines.pairPool("pool-linux-2");
	let connect = (labels: string) =>
		context.request(
			"/api/connector/connections",
			{ label: "pool-linux-2", checkouts: [] },
			undefined,
			token,
			said(labels),
		);
	let wrong = [
		["arch:x64", "it said none"],
		["os:linux,arch:x64", "size:<cores> (2, 4, 8, 16, 32 for Linux); it said none"],
		["os:linux,size:3", "size:3 isn't a size a Linux pool machine is made at"],
		["os:windows,size:2", "size:2 isn't a size a Windows pool machine is made at: 4, 8, 16, 32"],
		["os:linux,os:windows,size:8", "it said os:linux and os:windows"],
		["os:linux,size:8,size:16", "it said size:8 and size:16"],
		["os:mac,size:8", "not os:mac"],
	];
	// What its last connection left, which a refused one doesn't touch.
	let pooled = (await context.storage.machines.pool()).find(value =>
		value.label === "pool-linux-2"
	)!;
	await context.storage.machines.vmProblem(pooled.id, { reason: "kept" }, pooled.tokenHash);
	for (let [labels, words] of wrong) {
		for (let asked of [await pair(labels!), await connect(labels!)]) {
			expect(asked.status, labels).toBe(422);
			let answer = await asked.json();
			expect(answer.error, labels).toBe("pool-labels-invalid");
			expect(answer.message, labels).toContain(words);
		}
	}
	expect(await context.storage.machines.get(pooled.id)).toMatchObject({
		vmProblem: { reason: "kept" },
	});
	expect((await context.storage.machines.get(pooled.id))?.capabilities).toBeUndefined();
	// Refused before its key was spent: the machine set up right pairs with the same key.
	let key = await mint("pool-linux-3");
	let ask = (labels: string) =>
		context.request(
			"/api/connector/pairings",
			{ label: "pool-linux-3", pool: true, key },
			undefined,
			undefined,
			said(labels),
		);
	expect((await ask("os:linux,arch:x64")).status).toBe(422);
	expect((await ask("os:linux,arch:x64,size:8")).status).toBe(200);
	// Nothing it said was kept, and one that says what it is connects.
	expect((await context.storage.machines.pool()).map(machine => machine.capabilities ?? []))
		.not.toContainEqual(["arch:x64"]);
	for (let labels of ["os:linux,arch:x64,size:8", "os:windows,arch:x64,size:4"]) {
		expect((await connect(labels)).status, labels).toBe(200);
	}
});

test(
	"the test connector, paired into the pool with no size or a size off its OS's ladder, is refused and pairs nothing",
	async () => {
		let context = await setup(undefined, { operators: ["alice"] });
		let server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				return await context.router.handle(request) ?? new Response(null, { status: 404 });
			},
		});
		/** `connect` with a fresh key, as a pool image boots, with `labels` as its capabilities. */
		async function boot(labels: string[]) {
			let key = (await (await send(context, "POST", "/api/pool/pairing-keys", {
				body: { label: "pool-labelled" },
				cookie: context.alice.cookie,
			})).json()).key as string;
			let home = await mkdtemp(join(tmpdir(), "chopin-pool-labels-"));
			try {
				let connector = Bun.spawn([
					process.execPath,
					"--no-env-file",
					join(import.meta.dir, "../../../connector/src/testing/chopin-on-host.ts"),
					"connect",
					"--name",
					"pool-labelled",
					...labels.flatMap(label => ["--capability", label]),
					"--",
					"false",
				], {
					env: {
						...process.env,
						CHOPIN_URL: `http://127.0.0.1:${server.port}`,
						CHOPIN_HOME: home,
						CHOPIN_POOL_KEY: key,
						NO_COLOR: "1",
					},
					stdout: "pipe",
					stderr: "pipe",
				});
				let exited = await Promise.race([
					connector.exited,
					Bun.sleep(20_000).then(() => "running"),
				]);
				if (exited === "running") connector.kill("SIGKILL");
				let output = await new Response(connector.stdout).text()
					+ await new Response(connector.stderr).text();
				return { exited, output };
			} finally {
				await rm(home, { recursive: true, force: true });
			}
		}
		try {
			// No size: today's connector refuses before it asks, and Chopin refuses one that asks anyway.
			let sizeless = await boot([]);
			expect(sizeless.exited, sizeless.output).toBe(1);
			expect(sizeless.output).toContain("size:<cores>");
			// A size its connector takes, off the Linux ladder: Chopin refuses it as it pairs.
			let offLadder = await boot(["size:3"]);
			expect(offLadder.exited, offLadder.output).toBe(1);
			// The connector shows Chopin's own words for a refusal it has none of its own for.
			expect(offLadder.output).toContain(
				"size:3 isn't a size a Linux pool machine is made at: 2, 4, 8, 16, 32.",
			);
			expect(await context.storage.machines.pool()).toEqual([]);
		} finally {
			await server.stop(true);
		}
	},
	60_000,
);

test("only a snapshot-enabled server advertises and issues signed pairing challenges", async () => {
	let disabled = await setup();
	expect((await (await disabled.request("/api/connector/version")).json()).snapshotImages)
		.toBeUndefined();
	for (let route of ["pair-challenges", "register-key-challenges", "register-key"]) {
		expect((await disabled.request(`/api/connector/${route}`, {})).status).toBe(404);
	}

	let keys = await snapshotPairing();
	let enabled = await setup(undefined, keys.config);
	expect(await (await enabled.request("/api/connector/version")).json()).toMatchObject({
		snapshotImages: true,
		snapshotImagesOs: ["linux"],
	});
	let resourceId = keys.resource("prepared-vm");
	expect((await vmMapping(enabled, (await scaler(enabled)).token, resourceId, azureVm)).status)
		.toBe(204);
	let before = Date.now();
	let issued = await pairChallenge(enabled, resourceId);
	expect(issued.status).toBe(200);
	let { challenge } = await issued.json();
	let verified = verifySigned(challenge, trustedKeys([keys.signing.publicKey]), "pair", before);
	expect(verified.fields).toEqual({ resourceId, nonce: expect.stringMatching(/^[0-4][0-9]{9}$/) });
	expect(
		await enabled.storage.machines.poolImageChallenge(verified.fields.nonce as string, new Date()),
	).toBeUndefined();
	expect(verified.expiresAt).toBeLessThanOrEqual(Date.now() + 300_000);
});

test(
	"unknown resources don't spend pairing budget and signing limits stay isolated by slot",
	() =>
		withImds(async fixture => {
			let keys = await snapshotPairing(fixture);
			let context = await setup(undefined, keys.config);
			let second = await setup({ storage: context.storage, lease: context.lease }, keys.config);
			let { token } = await snapshotMachine(context, fixture, keys, "already-paired");
			let resourceId = keys.resource("prepared-vm");
			expect(
				(await vmMapping(context, (await scaler(context)).token, resourceId, crypto.randomUUID()))
					.status,
			).toBe(204);
			let at = Date.now() + 60_000;
			let now = spyOn(Date, "now").mockImplementation(() => at);
			try {
				let unprepared = keys.resource("unprepared-vm");
				for (let count = 0; count < 1_000; count++) {
					expect((await pairChallenge(context, unprepared)).status).toBe(503);
				}
				for (let count = 0; count < 1_000; count++) {
					expect((await pairChallenge(context, resourceId)).status).toBe(200);
				}
				let refused = await pairChallenge(context, resourceId);
				expect(refused.status).toBe(429);
				expect(refused.headers.get("retry-after")).toBe("1");
				expect((await pairChallenge(second, resourceId)).status).toBe(200);
				let enrollment = await context.request(
					"/api/connector/register-key-challenges",
					{ publicKey: snapshotSigningKey().publicKey },
					undefined,
					token,
				);
				expect(enrollment.status).toBe(200);
			} finally {
				now.mockRestore();
			}
		}),
	10_000,
);

test("a scaler token revoked while its request waits maps and fences nothing", async () => {
	let keys = await snapshotPairing();
	let context = await setup(undefined, keys.config);
	let revoked = await scaler(context);
	let live = await scaler(context);
	let resourceId = keys.resource("revoked-scaler");
	let vmId = crypto.randomUUID();
	// The token is live when the route first reads it, and revoked before the write.
	let read = context.storage.pool.scalerToken.bind(context.storage.pool);
	let spy = spyOn(context.storage.pool, "scalerToken").mockImplementation(async digest => {
		let found = await read(digest);
		if (found?.id === revoked.id) {
			await context.storage.pool.revokeScalerToken(revoked.id, new Date());
		}
		return found;
	});
	try {
		let put = await vmMapping(context, revoked.token, resourceId, vmId);
		expect(put.status).toBe(401);
		expect(await context.storage.machines.poolVmCanPair(resourceId)).toBe(false);
		let removed = await vmMapping(context, revoked.token, resourceId, vmId, "DELETE");
		expect(removed.status).toBe(401);
	} finally {
		spy.mockRestore();
	}
	// No fence of the VM's UUID was written: a live scaler still maps it.
	expect((await vmMapping(context, live.token, resourceId, vmId)).status).toBe(204);
	expect(await context.storage.machines.poolVmCanPair(resourceId)).toBe(true);
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
	"in PostgreSQL a scaler token's revocation that commits first leaves no mapping",
	async () => {
		let url = process.env.TEST_DATABASE_URL!;
		let storage = new PostgresStorage(url);
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let lease = await storage.leases.acquire(
				"scaler-revocation-test",
				crypto.randomUUID(),
				60_000,
			);
			let commit = Promise.withResolvers<void>();
			let revocation: Promise<void> | undefined;
			let put: ReturnType<typeof vmMapping> | undefined;
			try {
				let keys = await snapshotPairing();
				let context = await setup({ storage, lease }, keys.config);
				let controller = await scaler(context);
				let resourceId = keys.resource(`revoked-${crypto.randomUUID().slice(0, 8)}`);
				let revoking = Promise.withResolvers<void>();
				// A revocation holds the token's row, uncommitted, while the mapping request arrives.
				revocation = sql.begin(async transaction => {
					await transaction`UPDATE pool_scaler_tokens SET revoked_at = now() WHERE id = ${controller.id}`;
					revoking.resolve();
					await commit.promise;
				});
				await revoking.promise;
				put = vmMapping(context, controller.token, resourceId, crypto.randomUUID());
				// The mapping write has read the token and waits on the revocation's row lock.
				let blocked = async () => {
					let [row] = await sql<{ waiting: number }[]>`
						SELECT count(*)::int AS waiting FROM pg_stat_activity
						WHERE wait_event_type = 'Lock' AND query LIKE '%pool_scaler_tokens%FOR SHARE%'
					`;
					return row!.waiting;
				};
				for (let tries = 0; await blocked() === 0; tries++) {
					expect(tries).toBeLessThan(500);
					await Bun.sleep(10);
				}
				commit.resolve();
				await revocation;
				expect((await put).status).toBe(401);
				let [mapping] = await sql`SELECT 1 FROM pool_vm_mappings WHERE resource_id = ${resourceId}`;
				expect(mapping).toBeUndefined();
			} finally {
				commit.resolve();
				await Promise.allSettled([revocation, put]);
				if (lease) await storage.leases.release(lease);
			}
		} finally {
			await Promise.all([storage.close(), sql.close()]);
		}
	},
	15_000,
);

test.skipIf(!process.env.TEST_DATABASE_URL)(
	"in PostgreSQL a new VM pairs at a revoked machine's resource ID, which keeps it beside",
	() =>
		withImds(async fixture => {
			let url = process.env.TEST_DATABASE_URL!;
			let storage = new PostgresStorage(url);
			let sql = new SQL(url);
			try {
				await storage.migrate();
				let lease = await storage.leases.acquire(
					"resource-reuse-test",
					crypto.randomUUID(),
					60_000,
				);
				let scalerId: string | undefined;
				try {
					let keys = await snapshotPairing(fixture);
					let context = await setup({ storage, lease }, keys.config);
					let controller = await scaler(context);
					scalerId = controller.id;
					let name = crypto.randomUUID();
					let firstVm = crypto.randomUUID();
					let first = await snapshotMachine(
						context,
						fixture,
						keys,
						name,
						firstVm,
						controller.token,
					);
					expect(await storage.machines.revokePool(lease!, first.machine!.id, new Date()))
						.toBe(true);
					// The scaler removes the old VM's mapping before Azure makes a new VM of that name.
					let resourceId = keys.resource(name);
					expect((await vmMapping(context, controller.token, resourceId, firstVm, "DELETE")).status)
						.toBe(204);
					let second = await snapshotMachine(
						context,
						fixture,
						keys,
						name,
						crypto.randomUUID(),
						controller.token,
					);
					expect((await storage.machines.get(second.machine!.id))?.resourceId).toBe(resourceId);
					expect((await storage.machines.get(first.machine!.id))?.resourceId).toBeUndefined();
					let [kept] = await sql<{ superseded: string }[]>`
						SELECT superseded_resource_id AS superseded FROM machines WHERE id = ${
						first.machine!.id
					}
					`;
					expect(kept?.superseded).toBe(resourceId);
				} finally {
					if (scalerId) await storage.pool.revokeScalerToken(scalerId, new Date());
					if (lease) await storage.leases.release(lease);
				}
			} finally {
				await Promise.all([storage.close(), sql.close()]);
			}
		}),
	15_000,
);

test("public pairing runs at most 2 database lookups at once, without queueing", async () => {
	let keys = await snapshotPairing();
	let context = await setup(undefined, keys.config);
	let resourceId = keys.resource("lookup-capacity");
	let entered = Promise.withResolvers<void>();
	let held = Promise.withResolvers<boolean>();
	let lookups = 0;
	let spy = spyOn(context.storage.machines, "poolVmCanPair").mockImplementation(() => {
		if (++lookups === 2) entered.resolve();
		return held.promise;
	});
	let pending = Array.from({ length: 2 }, () => pairChallenge(context, resourceId));
	try {
		await entered.promise;
		let refused = await pairChallenge(context, resourceId);
		expect(refused.status).toBe(503);
		expect(refused.headers.get("retry-after")).toBe("1");
		expect(await refused.json()).toMatchObject({ error: "attestation-busy" });
		expect(lookups).toBe(2);
		held.reject(new Error("lookup failed"));
		await Promise.all(pending);
		spy.mockResolvedValue(true);
		expect((await pairChallenge(context, resourceId)).status).toBe(200);
	} finally {
		held.resolve(false);
		await Promise.allSettled(pending);
		spy.mockRestore();
	}
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
	"in PostgreSQL public lookups at capacity leave connections for other work and end within 2 seconds",
	async () => {
		let url = process.env.TEST_DATABASE_URL!;
		// The server's connections carry a name of this test's own, after the name of this release's
		// process, so it watches only its own lookups.
		let name = `lookup-${crypto.randomUUID().slice(0, 8)}`;
		let named = new URL(url);
		named.searchParams.set("application_name", name);
		let storage = new PostgresStorage(named.toString());
		let sql = new SQL(url);
		try {
			await storage.migrate();
			let lease = await storage.leases.acquire("lookup-pool-test", crypto.randomUUID(), 60_000);
			let locked = Promise.withResolvers<number>();
			let unlock = Promise.withResolvers<void>();
			let lock: Promise<void> | undefined;
			try {
				let keys = await snapshotPairing();
				let context = await setup({ storage, lease }, keys.config);
				let resourceId = keys.resource("lookup-pool");
				// Every eligibility lookup waits on this lock while it is held.
				lock = sql.begin(async transaction => {
					let [row] = await transaction<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
					await transaction`LOCK TABLE pool_vm_mappings IN ACCESS EXCLUSIVE MODE`;
					locked.resolve(row!.pid);
					await unlock.promise;
				});
				let holder = await locked.promise;
				// How many of this test's eligibility lookups PostgreSQL holds waiting on its lock.
				let waitingOnLock = async () => {
					let [row] = await sql<{ waiting: number }[]>`
						SELECT count(*)::int AS waiting FROM pg_stat_activity
						WHERE application_name LIKE ${`chopin fence-v1 % ${name}`}
							AND ${holder} = ANY(pg_blocking_pids(pid))
							AND query LIKE ${"%FROM pool_vm_mappings WHERE resource_id = $1%AND NOT consumed%"}
					`;
					return row!.waiting;
				};
				// Until PostgreSQL holds `count` lookups waiting on the lock, or 10 seconds have passed.
				let waitedOnLock = async (count: number) => {
					for (let deadline = Date.now() + 10_000; await waitingOnLock() !== count;) {
						if (Date.now() > deadline) throw new Error(`no ${count} lookups waited on the lock`);
						await Bun.sleep(10);
					}
				};
				let started = Date.now();
				let waiting = [pairChallenge(context, resourceId), pairChallenge(context, resourceId)];
				// Both have their places once both wait on the lock.
				await waitedOnLock(2);
				expect((await pairChallenge(context, resourceId)).status).toBe(503);
				// 8 other reads at once still find connections while both lookups wait.
				let reads = await Promise.all(
					Array.from({ length: 8 }, () => storage.machines.get(crypto.randomUUID())),
				);
				expect(reads.filter(read => read === undefined)).toHaveLength(8);
				expect(Date.now() - started).toBeLessThan(1_500);
				for (let answer of await Promise.all(waiting)) expect(answer.status).toBe(503);
				// PostgreSQL ends both waiting queries at their statement timeout, and once the server has given
				// their places back a lookup is admitted again under the lock, where it waits. Until then one is
				// refused at once, busy, and asked again.
				await waitedOnLock(0);
				let again: Promise<Response> | undefined;
				for (let attempt = 0; !again; attempt++) {
					expect(attempt).toBeLessThan(100);
					let lookup = pairChallenge(context, resourceId);
					let answered = lookup.then(() => true, () => true);
					// Admitted, it waits on the lock; refused, it is answered at once.
					while (!again) {
						if (await Promise.race([answered, Bun.sleep(20).then(() => false)])) break;
						if (await waitingOnLock() > 0) again = lookup;
					}
					if (!again) {
						expect(await (await lookup).json()).toMatchObject({ error: "attestation-busy" });
						await Bun.sleep(50);
					}
				}
				unlock.resolve();
				expect(await (await again).json()).toMatchObject({ error: "attestation-not-registered" });
				expect(Date.now() - started).toBeLessThan(6_000);
			} finally {
				unlock.resolve();
				await lock;
				if (lease) await storage.leases.release(lease);
			}
		} finally {
			await Promise.all([storage.close(), sql.close()]);
		}
	},
	15_000,
);

test(
	"a public pairing lookup answers busy after 2 seconds and holds its place until it ends",
	async () => {
		let keys = await snapshotPairing();
		let context = await setup(undefined, keys.config);
		let resourceId = keys.resource("lookup-deadline");
		let held = Promise.withResolvers<boolean>();
		let spy = spyOn(context.storage.machines, "poolVmCanPair").mockImplementation(() =>
			held.promise
		);
		try {
			let started = Date.now();
			let slow = await Promise.all([
				pairChallenge(context, resourceId),
				pairChallenge(context, resourceId),
			]);
			expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
			for (let answer of slow) {
				expect(answer.status).toBe(503);
				expect(await answer.json()).toMatchObject({ error: "attestation-busy" });
			}
			// Both lookups still hold their database work, so another is refused at once.
			let refused = await pairChallenge(context, resourceId);
			expect(refused.status).toBe(503);
			held.resolve(true);
			await Bun.sleep(0);
			expect((await pairChallenge(context, resourceId)).status).toBe(200);
		} finally {
			held.resolve(false);
			spy.mockRestore();
		}
	},
	10_000,
);

test("a Windows pool machine pairs without a helper and cannot register an image key when Linux snapshots are on", async () => {
	let keys = await snapshotPairing();
	let context = await setup(undefined, keys.config);
	let name = "windows_01234567";
	let wrongName = await context.request(
		"/api/connector/pairings",
		{
			pool: true,
			attestation: await keys.jwt("windows_012345678"),
		},
		undefined,
		undefined,
		POOL_WINDOWS,
	);
	expect(wrongName.status).toBe(422);
	let controller = await scaler(context);
	expect(await (await vmMapping(context, controller.token, keys.resource(name), azureVm)).json())
		.toMatchObject({ error: "snapshot-os-unsupported" });
	let attestation = await keys.jwt(name);
	let challenge = keys.signing.sign("pair", Date.now() + 60_000, {
		nonce: "0123456789",
		resourceId: keys.resource(name),
	});
	let wrongProof = await context.request(
		"/api/connector/pairings",
		{
			pool: true,
			attestation,
			challenge,
			document: { encoding: "pkcs7", signature: "fixture" },
		},
		undefined,
		undefined,
		POOL_WINDOWS,
	);
	expect(await wrongProof.json()).toMatchObject({ error: "snapshot-os-unsupported" });
	let paired = await context.request(
		"/api/connector/pairings",
		{ pool: true, attestation },
		undefined,
		undefined,
		POOL_WINDOWS,
	);
	expect(paired.status).toBe(200);
	let { token } = await paired.json();
	let machine = await context.auth.machines.authenticate(token);
	expect(machine.vmId).toBeUndefined();
	expect(machine.helperPublicKey).toBeUndefined();
	let forbidden = await context.request(
		"/api/connector/register-key-challenges",
		{ publicKey: snapshotSigningKey().publicKey },
		undefined,
		token,
		POOL_WINDOWS,
	);
	expect(await forbidden.json()).toMatchObject({ error: "snapshot-os-unsupported" });
});

test("a Windows label cannot bypass trusted resource classification", async () => {
	let keys = await snapshotPairing();
	let context = await setup(undefined, {
		...keys.config,
		attestation: { ...keys.config.attestation, windowsResources: [] },
	});
	let warning = spyOn(console, "warn").mockImplementation(() => {});
	try {
		for (let name of ["linux-vm", "windows_89abcdef"]) {
			let refused = await context.request(
				"/api/connector/pairings",
				{ pool: true, attestation: await keys.jwt(name) },
				undefined,
				undefined,
				POOL_WINDOWS,
			);
			expect(refused.status).toBe(422);
		}
		expect(await context.storage.machines.pool()).toHaveLength(0);
		expect(warning.mock.calls.map(call => call[0])).toContain(
			`chopin: refused pool VM ${
				JSON.stringify(keys.resource("windows_89abcdef"))
			} with a mismatching OS label; check CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES`,
		);
	} finally {
		warning.mockRestore();
	}
});

async function checkMappedWindowsRefused(
	context: Awaited<ReturnType<typeof setup>>,
	keys: Awaited<ReturnType<typeof snapshotPairing>>,
) {
	let controller = await scaler(context);
	try {
		let name = `windows_${crypto.randomUUID().slice(0, 8)}`;
		let resourceId = keys.resource(name);
		let operatorRefused = await send(context, "POST", "/api/pool/attestations/fence", {
			cookie: context.alice.cookie,
			body: { resourceId, os: "windows" },
		});
		expect(operatorRefused.status).toBe(403);
		expect(await operatorRefused.json()).toMatchObject({ error: "scaler-required" });
		// The scaler fences a Linux VM by its UUID, not by name: os:linux is understood, and refused so.
		let byName = await send(context, "POST", "/api/pool/attestations/fence", {
			token: controller.token,
			body: { resourceId, os: "linux" },
		});
		expect(await byName.json()).toMatchObject({ error: "snapshot-uuid-required" });
		let formerConfig = await setup({ storage: context.storage, lease: context.lease }, {
			...keys.config,
			attestation: { ...keys.config.attestation, windowsResources: [] },
		});
		expect(
			(await vmMapping(formerConfig, controller.token, resourceId, crypto.randomUUID())).status,
		).toBe(204);
		let refused = await context.request(
			"/api/connector/pairings",
			{
				pool: true,
				attestation: await keys.jwt(name),
			},
			undefined,
			undefined,
			POOL_WINDOWS,
		);
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({ error: "attestation-required" });
	} finally {
		await context.storage.pool.revokeScalerToken(controller.id, new Date());
	}
}

test("a remembered Linux mapping prevents legacy creation even after an OS configuration change", async () => {
	let keys = await snapshotPairing();
	await checkMappedWindowsRefused(await setup(undefined, keys.config), keys);
});

test("a public pair-challenge request for an unprepared resource grants no challenge", async () => {
	let keys = await snapshotPairing();
	let context = await setup(undefined, keys.config);
	let response = await pairChallenge(context, keys.resource("no-scaler-registration"));
	expect(response.status).toBe(503);
	expect(await response.json()).toMatchObject({ error: "attestation-not-registered" });
});

async function snapshotPairing(fixture?: ReturnType<typeof imdsFixture>) {
	let pairKey = generateKeyPairSync("ed25519");
	let signing = signer(pairKey.privateKey.export({ type: "pkcs8", format: "pem" }));
	let tenantKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
	let tenantKeys = createLocalJWKSet({
		keys: [{ ...tenantKey.publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256" }],
	});
	let tenant = "99999999-2222-3333-4444-555555555555";
	let audience = "https://management.azure.com/";
	let rg = `/subscriptions/${azureSubscription}/resourcegroups/pool`;
	let principal = "aaaaaaaa-0000-0000-0000-000000000001";
	let identity = `${rg}/providers/microsoft.managedidentity/userassignedidentities/pool`;
	let attestation = {
		tenant,
		audience,
		resources: [rg],
		windowsResources: [`${rg}/providers/microsoft.compute/virtualmachinescalesets/windows`],
		principals: new Set([principal]),
		identities: new Set([identity]),
	};
	let resource = (name: string) => `${rg}/providers/microsoft.compute/virtualmachines/${name}`;
	let jwt = (name: string) => {
		let now = Math.floor(Date.now() / 1000);
		return new SignJWT({
			ver: "1.0",
			iss: `https://sts.windows.net/${tenant}/`,
			aud: audience,
			tid: tenant,
			oid: principal,
			iat: now - 1,
			nbf: now - 60,
			exp: now + 3600,
			xms_mirid: identity,
			xms_az_rid: resource(name),
		}).setProtectedHeader({ alg: "RS256", kid: "k" }).sign(tenantKey.privateKey);
	};
	return {
		config: {
			snapshotImages: { signing, openssl: Bun.which("openssl")! },
			attestation,
			tenantKeys,
			...(fixture ? { verifyPoolImds: fixture.verify } : {}),
			operators: ["alice"],
		},
		signing,
		jwt,
		resource,
	};
}

async function scaler(
	context: Awaited<ReturnType<typeof setup>>,
): Promise<{ id: string; token: string }> {
	let minted = await send(context, "POST", "/api/pool/scaler-tokens", {
		body: { name: "scaler" },
		cookie: context.alice.cookie,
	});
	expect(minted.status).toBe(201);
	return await minted.json();
}

function vmMapping(
	context: Awaited<ReturnType<typeof setup>>,
	token: string,
	resourceId: string,
	vmId: string,
	method = "PUT",
	createdAt?: string,
) {
	return send(context, method, "/api/pool/attestations/mappings", {
		token,
		body: { resourceId, vmId, createdAt },
	});
}

function pairChallenge(context: Awaited<ReturnType<typeof setup>>, resourceId: string) {
	return context.request(
		"/api/connector/pair-challenges",
		{ resourceId },
		undefined,
		undefined,
		POOL_LINUX,
	);
}

test("pairing reports when a matching Azure metadata name has an unpinned issuer", async () => {
	let fixture = imdsFixture("metadata.azure.com");
	try {
		let keys = await snapshotPairing();
		let context = await setup(undefined, keys.config);
		let name = "rotate-issuer", resourceId = keys.resource(name);
		expect((await vmMapping(context, (await scaler(context)).token, resourceId, azureVm)).status)
			.toBe(204);
		let { challenge } = await (await pairChallenge(context, resourceId)).json();
		let { fields } = verifySigned(
			challenge,
			trustedKeys([keys.signing.publicKey]),
			"pair",
			Date.now(),
		);
		let response = await context.request(
			"/api/connector/pairings",
			{
				pool: true,
				attestation: await keys.jwt(name),
				challenge,
				document: fixture.document(fields.nonce as string, new Date()),
			},
			undefined,
			undefined,
			POOL_LINUX,
		);
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({ error: "attestation-issuer-unpinned" });
		expect(await context.storage.machines.pool()).toHaveLength(0);
	} finally {
		fixture.close();
	}
});

test("snapshot pairing requires Azure proof, records its VM ID, and accepts the nonce only once", () =>
	withImds(async fixture => {
		let { config, signing, jwt, resource } = await snapshotPairing(fixture);
		let context = await setup(undefined, config);
		let pair = async (name: string, proof = {}) =>
			context.request(
				"/api/connector/pairings",
				{
					pool: true,
					attestation: await jwt(name),
					...proof,
				},
				undefined,
				undefined,
				POOL_LINUX,
			);
		expect((await pair("vm-a")).status).toBe(403);
		let resourceId = resource("vm-a");
		let pending = await pairChallenge(context, resourceId);
		expect(pending.status).toBe(503);
		expect(pending.headers.get("retry-after")).toBe("60");
		expect((await vmMapping(context, (await scaler(context)).token, resourceId, azureVm)).status)
			.toBe(204);
		let { challenge } = await (await pairChallenge(context, resourceId)).json();
		let { fields: { nonce } } = verifySigned(
			challenge,
			trustedKeys([signing.publicKey]),
			"pair",
			Date.now(),
		);
		let document = fixture.document(nonce as string, new Date());
		let paired = await pair("vm-a", { challenge, document });
		expect(paired.status).toBe(200);
		let { token } = await paired.json();
		let machine = await context.auth.machines.authenticate(token);
		expect(machine.vmId).toBe(azureVm);
		expect((await pair("vm-b", { challenge, document })).status).toBe(403);
		expect((await pairChallenge(context, resourceId)).status).toBe(503);
		expect(await context.storage.machines.pool()).toHaveLength(1);
	}));

test("the scaler says which scale set a VM belongs to, by its resource ID, kept lower-cased for the machine that pairs as it", () =>
	withImds(async fixture => {
		let { config, signing, jwt, resource } = await snapshotPairing(fixture);
		let context = await setup(undefined, config);
		let { token } = await scaler(context);
		let resourceId = resource("copier-vm");
		let group = resourceId.slice(0, resourceId.indexOf("/providers/"));
		let scaleSet = `${group}/providers/Microsoft.Compute/virtualMachineScaleSets/Copiers`;
		let map = (scaleSet: string) =>
			send(context, "PUT", "/api/pool/attestations/mappings", {
				token,
				body: { resourceId, vmId: azureVm, scaleSet },
			});
		// A VM's own ID, or anything else that names no scale set, is refused.
		let refused = await map(resourceId);
		expect([refused.status, (await refused.json()).message]).toEqual([
			400,
			"The request doesn't fit this route: `scaleSet` needs a scale set's resource ID: /subscriptions/SUBSCRIPTION/resourceGroups/GROUP/providers/Microsoft.Compute/virtualMachineScaleSets/NAME.",
		]);
		expect((await map(scaleSet)).status).toBe(204);
		// The first said is fixed: the same again is taken, another is refused and changes nothing.
		expect((await map(scaleSet)).status).toBe(204);
		let changed = await map(scaleSet.replace("Copiers", "Runners"));
		expect([changed.status, (await changed.json()).message]).toEqual([
			409,
			"This VM was first mapped with another scale set, or none, and a mapping's scale set never changes. Send exactly what the first mapping sent.",
		]);
		// A scaler sends it only where the version answer says this Chopin takes it.
		expect(await (await context.request("/api/connector/version")).json()).toMatchObject({
			poolVmScaleSet: true,
		});
		let { challenge } = await (await pairChallenge(context, resourceId)).json();
		let { fields: { nonce } } = verifySigned(
			challenge,
			trustedKeys([signing.publicKey]),
			"pair",
			Date.now(),
		);
		let paired = await context.request(
			"/api/connector/pairings",
			{
				pool: true,
				attestation: await jwt("copier-vm"),
				challenge,
				document: fixture.document(nonce as string, new Date()),
			},
			undefined,
			undefined,
			POOL_LINUX,
		);
		expect(paired.status).toBe(200);
		let machine = await context.auth.machines.authenticate((await paired.json()).token);
		expect(await context.storage.machines.poolVmScaleSet(machine.id)).toBe(scaleSet.toLowerCase());
		// Once its VM paired, no mapping of it changes.
		let again = await map(scaleSet);
		expect([again.status, (await again.json()).message]).toEqual([
			409,
			"This VM paired or was removed already, so its mapping can't change. Map a new VM instead.",
		]);
	}));

test("the trusted scaler's exact VM mapping must still be available when pairing commits", () =>
	withImds(async fixture => {
		let keys = await snapshotPairing(fixture);
		let context = await setup(undefined, keys.config);
		let name = "registered-vm";
		let resource = keys.resource(name);
		let { token: controller } = await scaler(context);
		expect(
			(await send(context, "PUT", "/api/pool/attestations/mappings", {
				cookie: context.alice.cookie,
				body: { resourceId: resource, vmId: azureVm },
			})).status,
		).toBe(401);
		expect(
			(await vmMapping(context, controller, resource.toUpperCase(), azureVm.toUpperCase())).status,
		).toBe(204);
		let otherVm = "abcddcba-74ef-476e-8182-f6d2ba4166a6";
		expect((await vmMapping(context, controller, resource, otherVm)).status).toBe(409);
		let pair = async (name: string, attestedVm: string, challenge?: SignedEnvelope) => {
			if (!challenge) {
				let issued = await pairChallenge(context, keys.resource(name));
				if (!issued.ok) return issued;
				challenge = (await issued.json()).challenge as SignedEnvelope;
			}
			let { fields } = verifySigned(
				challenge,
				trustedKeys([keys.signing.publicKey]),
				"pair",
				Date.now(),
			);
			return context.request(
				"/api/connector/pairings",
				{
					pool: true,
					attestation: await keys.jwt(name),
					challenge,
					document: fixture.document(fields.nonce as string, new Date(), { vmId: attestedVm }),
				},
				undefined,
				undefined,
				POOL_LINUX,
			);
		};
		let { challenge } = await (await pairChallenge(context, resource)).json();
		expect((await pair(name, otherVm, challenge)).status).toBe(503);
		expect(await context.storage.machines.pool()).toHaveLength(0);
		expect((await pair(name, azureVm, challenge)).status).toBe(200);
		expect((await vmMapping(context, controller, resource, azureVm)).status).toBe(409);
		expect((await vmMapping(context, controller, keys.resource("replayed-vm"), azureVm)).status)
			.toBe(409);
		expect((await vmMapping(context, controller, resource, azureVm, "DELETE")).status).toBe(409);
		expect((await pair(name, azureVm, challenge)).status).toBe(409);
		let removed = "removed-vm";
		expect(
			(await vmMapping(context, controller, keys.resource(removed).toUpperCase(), otherVm)).status,
		).toBe(204);
		expect((await vmMapping(context, controller, keys.resource(removed), otherVm, "DELETE")).status)
			.toBe(204);
		expect((await vmMapping(context, controller, keys.resource(removed), otherVm)).status).toBe(
			409,
		);
		expect(
			(await vmMapping(context, controller, keys.resource("replayed-removed-vm"), otherVm)).status,
		).toBe(409);
		expect((await pair(removed, otherVm)).status).toBe(503);
		expect((await pair("replayed-removed-vm", otherVm)).status).toBe(503);
		let replacement = "95d3a735-b02b-4c64-9eae-3f6897c666bd";
		expect((await vmMapping(context, controller, keys.resource(removed), replacement)).status).toBe(
			204,
		);
		expect((await pair(removed, otherVm)).status).toBe(503);
		expect((await pair(removed, replacement)).status).toBe(200);
		let unmappedName = "unmapped-vm", unmappedUuid = crypto.randomUUID();
		for (let attempt = 0; attempt < 2; attempt++) {
			expect(
				(await vmMapping(context, controller, keys.resource(unmappedName), unmappedUuid, "DELETE"))
					.status,
			).toBe(204);
		}
		expect((await vmMapping(context, controller, keys.resource(unmappedName), unmappedUuid)).status)
			.toBe(409);
		expect((await pair(unmappedName, unmappedUuid)).status).toBe(503);
		expect(await context.storage.machines.pool()).toHaveLength(2);
	}));

async function snapshotMachine(
	context: Awaited<ReturnType<typeof setup>>,
	fixture: ReturnType<typeof imdsFixture>,
	keys: Awaited<ReturnType<typeof snapshotPairing>>,
	name: string,
	vmId = azureVm,
	controller?: string,
) {
	let resourceId = keys.resource(name);
	let scalerToken = controller ?? (await scaler(context)).token;
	expect((await vmMapping(context, scalerToken, resourceId, vmId)).status).toBe(204);
	let issued = await pairChallenge(context, resourceId);
	expect(issued.status).toBe(200);
	let { challenge } = await issued.json();
	let { fields: { nonce } } = verifySigned(
		challenge,
		trustedKeys([keys.signing.publicKey]),
		"pair",
		Date.now(),
	);
	let paired = await context.request(
		"/api/connector/pairings",
		{
			pool: true,
			attestation: await keys.jwt(name),
			challenge,
			document: fixture.document(nonce as string, new Date(), { vmId }),
		},
		undefined,
		undefined,
		POOL_LINUX,
	);
	expect(paired.status).toBe(200);
	let { token } = await paired.json();
	let machine = await context.auth.machines.authenticate(token);
	return { machine, token: token as string };
}

async function withImds(action: (fixture: ReturnType<typeof imdsFixture>) => Promise<void>) {
	let fixture = imdsFixture();
	try {
		await action(fixture);
	} finally {
		fixture.close();
	}
}

function snapshotSigningKey() {
	let key = generateKeyPairSync("ed25519").privateKey;
	return {
		...signer(key.export({ format: "pem", type: "pkcs8" })),
		proof: (payload: string) =>
			sign(
				null,
				Buffer.concat([
					Buffer.from("chopin-pool-key-proof/v1\n"),
					Buffer.from(payload, "base64url"),
				]),
				key,
			).toString("base64url"),
	};
}

async function keyRegistration(
	context: Awaited<ReturnType<typeof setup>>,
	key: ReturnType<typeof snapshotSigningKey>,
	poolKey: ReturnType<typeof signer>,
	fixture: ReturnType<typeof imdsFixture>,
	token: string,
	vmId = azureVm,
) {
	let issued = await context.request(
		"/api/connector/register-key-challenges",
		{ publicKey: key.publicKey },
		undefined,
		token,
	);
	expect(issued.status).toBe(200);
	let { challenge }: { challenge: SignedEnvelope } = await issued.json();
	let verified = verifySigned(
		challenge,
		trustedKeys([poolKey.publicKey]),
		"register-key",
		Date.now(),
	);
	let fields = verified.fields as Record<string, string>;
	return {
		challenge,
		proof: key.proof(challenge.payload),
		document: fixture.document(fields.nonce!, new Date(), { vmId }),
	};
}

test("an attested pool machine binds exactly one helper key with proof of possession", () =>
	withImds(async fixture => {
		let keys = await snapshotPairing(fixture);
		let context = await setup(undefined, keys.config);
		let { token, machine } = await snapshotMachine(context, fixture, keys, "vm-key");
		let key = snapshotSigningKey();
		let answer = await keyRegistration(context, key, keys.signing, fixture, token);
		let retry = await keyRegistration(context, snapshotSigningKey(), keys.signing, fixture, token);
		let register = (body: unknown) =>
			context.request("/api/connector/register-key", body, undefined, token);
		let { fields } = verifySigned(
			answer.challenge,
			trustedKeys([keys.signing.publicKey]),
			"register-key",
			Date.now(),
		);
		let at = Date.now();
		let signedAt = (offset: number) => ({
			...answer,
			document: fixture.document(fields.nonce as string, new Date(at + offset)),
		});
		let outside = await register(signedAt(180_000));
		expect(outside.status).toBe(503);
		expect(outside.headers.get("retry-after")).toBe("5");
		expect((await register(signedAt(1_000))).status).toBe(204);
		let resumed = await keyRegistration(context, key, keys.signing, fixture, token);
		let resumedNonce = verifySigned(
			resumed.challenge,
			trustedKeys([keys.signing.publicKey]),
			"register-key",
			Date.now(),
		).fields.nonce as string;
		resumed.document = fixture.document(resumedNonce, new Date(Date.now() - 61_000));
		expect((await register(resumed)).status).toBe(204);
		expect((await register(resumed)).status).toBe(403);
		expect((await register(retry)).status).toBe(409);
		expect((await context.storage.machines.get(machine.id))?.helperPublicKey).toBe(key.publicKey);
	}));

async function checkMachineKeyCap(
	context: Awaited<ReturnType<typeof setup>>,
	keys: Awaited<ReturnType<typeof snapshotPairing>>,
	fixture: ReturnType<typeof imdsFixture>,
	token: string,
	vmId: string,
) {
	let key = snapshotSigningKey();
	let issue = () =>
		context.request(
			"/api/connector/register-key-challenges",
			{ publicKey: key.publicKey },
			undefined,
			token,
		);
	let first: Response;
	context.clock.offset = -60_000;
	try {
		first = await issue();
	} finally {
		context.clock.offset = 0;
	}
	expect(first.status).toBe(200);
	let { challenge }: { challenge: SignedEnvelope } = await first.json();
	let verified = verifySigned(
		challenge,
		trustedKeys([keys.signing.publicKey]),
		"register-key",
		Date.now(),
	);
	for (let i = 0; i < 3; i++) expect((await issue()).status).toBe(200);
	let limited = await issue();
	expect(limited.status).toBe(429);
	let retry = Number(limited.headers.get("retry-after"));
	let remaining = Math.ceil((verified.expiresAt - Date.now()) / 1000);
	expect(Math.abs(retry - remaining)).toBeLessThanOrEqual(1);
	let bound = await context.request(
		"/api/connector/register-key",
		{
			challenge,
			proof: key.proof(challenge.payload),
			document: fixture.document(verified.fields.nonce as string, new Date(), { vmId }),
		},
		undefined,
		token,
	);
	expect(bound.status).toBe(204);
	expect((await issue()).status).toBe(200);
}

test("one machine can hold four live key challenges and gets a slot back on consumption", () =>
	withImds(async fixture => {
		let keys = await snapshotPairing(fixture);
		let context = await setup(undefined, keys.config);
		let paired = await snapshotMachine(context, fixture, keys, "vm-capacity");
		await checkMachineKeyCap(context, keys, fixture, paired.token, azureVm);
	}));

test("a fresh-looking proof cannot reissue a quarantined key nonce", () =>
	withImds(async fixture => {
		let keys = await snapshotPairing(fixture);
		let context = await setup(undefined, keys.config);
		let { token, machine } = await snapshotMachine(context, fixture, keys, "vm-quarantine");
		let key = snapshotSigningKey();
		let nonce = "5123456789";
		let fields = { nonce, machineId: machine.id, publicKey: key.publicKey };
		let now = new Date();
		let issue = (issuedAt: Date) => {
			let expiresAt = new Date(issuedAt.getTime() + 300_000);
			let challenge = keys.signing.sign("register-key", expiresAt.getTime(), fields);
			return {
				challenge,
				stored: {
					nonce,
					purpose: "register-key" as const,
					machineId: machine.id,
					payload: challenge.payload,
					issuedAt,
					expiresAt,
				},
			};
		};
		let old = issue(new Date(now.getTime() - 3_600_000)).stored;
		expect(await context.storage.machines.reservePoolImageChallenge(old, old.issuedAt)).toBe(
			"reserved",
		);
		let fresh = issue(now);
		expect(await context.storage.machines.reservePoolImageChallenge(fresh.stored, now)).toBe(
			"collision",
		);
		let refused = await context.request(
			"/api/connector/register-key",
			{
				challenge: fresh.challenge,
				document: fixture.document(nonce, now),
				proof: key.proof(fresh.challenge.payload),
			},
			undefined,
			token,
		);
		expect(refused.status).toBe(403);
		expect((await context.storage.machines.get(machine.id))?.helperPublicKey).toBeUndefined();
	}));

test("snapshot pairing refuses an unusable Azure document or challenge without consuming it", () =>
	withImds(async fixture => {
		let keys = await snapshotPairing(fixture);
		let context = await setup(undefined, keys.config);
		let resourceId = keys.resource("vm-evidence");
		expect((await vmMapping(context, (await scaler(context)).token, resourceId, azureVm)).status)
			.toBe(204);
		let issued = await pairChallenge(context, resourceId);
		let { challenge }: { challenge: SignedEnvelope } = await issued.json();
		let { fields, expiresAt } = verifySigned(
			challenge,
			trustedKeys([keys.signing.publicKey]),
			"pair",
			Date.now(),
		);
		let nonce = fields.nonce as string;
		let now = new Date();
		let valid = fixture.document(nonce, now);
		let token = await keys.jwt("vm-evidence");
		let pair = (challenge: SignedEnvelope, document: typeof valid) =>
			context.request(
				"/api/connector/pairings",
				{ pool: true, attestation: token, challenge, document },
				undefined,
				undefined,
				POOL_LINUX,
			);
		let invalid = [
			["document has register nonce", challenge, fixture.document("9123456789", now)],
			["other subscription", challenge, fixture.document(nonce, now, { subscriptionId: azureVm })],
			[
				"unknown signing key",
				snapshotSigningKey().sign("pair", expiresAt, { nonce, resourceId }),
				valid,
			],
			["wrong purpose", keys.signing.sign("register-key", expiresAt, { nonce }), valid],
			["missing resource", keys.signing.sign("pair", expiresAt, { nonce }), valid],
			[
				"overlong lifetime",
				keys.signing.sign("pair", now.getTime() + 600_000, { nonce, resourceId }),
				valid,
			],
		] as const;
		for (let [why, envelope, document] of invalid) {
			expect((await pair(envelope, document)).status, why).toBe(403);
		}
		// A proof is the challenge and the document together: either alone says which is missing.
		for (
			let [half, missing] of [
				[{ challenge }, "document"],
				[{ document: valid }, "challenge"],
			] as const
		) {
			let answer = await context.request(
				"/api/connector/pairings",
				{ pool: true, attestation: token, ...half },
				undefined,
				undefined,
				POOL_LINUX,
			);
			let said = await answer.json();
			expect([answer.status, said.error], missing).toEqual([400, "invalid-request"]);
			expect(said.message, missing).toStartWith(
				`The request doesn't fit this route: \`${missing}\``,
			);
		}
		let tooOld = await pair(challenge, fixture.document(nonce, new Date(now.getTime() - 180_000)));
		expect(tooOld.status).toBe(503);
		expect(await tooOld.json()).toMatchObject({ error: "attestation-clock" });
		expect(await context.storage.machines.pool()).toHaveLength(0);
		context.clock.offset = 300_001;
		expect((await pair(challenge, valid)).status).toBe(403);
		context.clock.offset = 0;
		expect((await pair(challenge, valid)).status).toBe(200);
	}));

test("key registration refuses another machine, VM, proof, or purpose", () =>
	withImds(async fixture => {
		let keys = await snapshotPairing(fixture);
		let context = await setup(undefined, keys.config);
		let a = await snapshotMachine(context, fixture, keys, "vm-a");
		let otherSubscription = await setup({ storage: context.storage, lease: context.lease }, {
			...keys.config,
			attestation: {
				...keys.config.attestation,
				resources: [`/subscriptions/${azureSubscription}/resourcegroups/another-pool`],
			},
		});
		expect(
			(await otherSubscription.request(
				"/api/connector/register-key-challenges",
				{ publicKey: snapshotSigningKey().publicKey },
				undefined,
				a.token,
			)).status,
		).toBe(403);
		for (let publicKey of ["A".repeat(43), `${snapshotSigningKey().publicKey}=`]) {
			let refused = await context.request(
				"/api/connector/register-key-challenges",
				{ publicKey },
				undefined,
				a.token,
			);
			expect(await refused.json()).toMatchObject({
				error: "key-invalid",
				message: expect.stringContaining("base64url"),
			});
		}
		let b = await snapshotMachine(
			context,
			fixture,
			keys,
			"vm-b",
			"abcddcba-74ef-476e-8182-f6d2ba4166a6",
		);
		let key = snapshotSigningKey();
		let answer = await keyRegistration(context, key, keys.signing, fixture, a.token);
		let wrongVm = await keyRegistration(
			context,
			key,
			keys.signing,
			fixture,
			a.token,
			b.machine.vmId,
		);
		let { fields, expiresAt } = verifySigned(
			answer.challenge,
			trustedKeys([keys.signing.publicKey]),
			"register-key",
			Date.now(),
		);
		let otherProof = snapshotSigningKey().proof(answer.challenge.payload);
		let wrongChallenge = keys.signing.sign("pair", expiresAt, { nonce: fields.nonce as string });
		let register = (body: unknown, token = a.token) =>
			context.request("/api/connector/register-key", body, undefined, token);
		expect((await register(answer, b.token)).status).toBe(403);
		expect((await register(wrongVm)).status).toBe(403);
		expect(
			(await register({ ...answer, document: fixture.document("0123456789", new Date()) })).status,
		).toBe(403);
		expect((await register({ ...answer, proof: otherProof })).status).toBe(403);
		expect((await register({ ...answer, challenge: wrongChallenge })).status).toBe(403);
		expect((await context.storage.machines.get(a.machine.id))?.helperPublicKey).toBeUndefined();
		expect((await register(answer)).status).toBe(204);
		expect((await register(answer)).status).toBe(403);
	}));

test("a leased pool machine whose image helper comes back with a different key is revoked, and its document's people are told", () =>
	withImds(async fixture => {
		let keys = await snapshotPairing(fixture);
		let before = await setup(undefined, keys.config);
		let { token, machine } = await snapshotMachine(before, fixture, keys, "vm-leased-helper");
		let key = snapshotSigningKey();
		let answer = await keyRegistration(before, key, keys.signing, fixture, token);
		expect((await before.request("/api/connector/register-key", answer, undefined, token)).status)
			.toBe(204);
		let document = before.documentId;
		let runner = { key: "runner", document, userId: "alice" };
		expect(await before.storage.machines.lease(before.lease, machine.id, runner, new Date())).toBe(
			true,
		);
		expect(
			await before.storage.machines.plannerRecord(before.lease, machine.id, {
				plannerTurn: 1,
				plannerSaved: false,
			}, undefined),
		).toBe(true);
		let notices: Array<[string, string]> = [];
		let after = await setup({ storage: before.storage, lease: before.lease }, {
			...keys.config,
			plannerNotice: (document, text) => notices.push([document, text]),
		});
		let different = snapshotSigningKey();
		let refused = await after.request(
			"/api/connector/register-key-challenges",
			{ publicKey: different.publicKey },
			undefined,
			token,
		);
		expect(refused.status).toBe(401);
		expect((await after.request("/api/connector/machine", undefined, undefined, token)).status)
			.toBe(401);
		expect(after.runtime.runnerState(machine.id)).toMatchObject({
			closeWhy: "gone",
			gone: "revoked",
		});
		expect(notices).toEqual([[
			document,
			"This session's machine stopped before the last reply's file changes were saved. Its conversation is kept.",
		]]);
	}));

test("registration refuses a legacy machine and one that took a lease after challenge issuance", () =>
	withImds(async fixture => {
		let keys = await snapshotPairing(fixture);
		let context = await setup(undefined, keys.config);
		let legacy = await context.auth.machines.pairPool("legacy");
		let key = snapshotSigningKey();
		let legacyRegistration = await context.request(
			"/api/connector/register-key-challenges",
			{ publicKey: key.publicKey },
			undefined,
			legacy.token,
		);
		expect(legacyRegistration.status).toBe(403);
		expect(await legacyRegistration.json()).toMatchObject({
			error: "attestation-required",
			message: expect.stringContaining("image helper"),
		});
		let { token, machine } = await snapshotMachine(context, fixture, keys, "vm-leased");
		let answer = await keyRegistration(context, key, keys.signing, fixture, token);
		let runner = { key: "runner", document: context.documentId, userId: "alice" };
		expect(await context.storage.machines.lease(context.lease, machine.id, runner, new Date()))
			.toBe(true);
		expect(await context.storage.machines.spend(context.lease, machine.id, new Date())).toBe(true);
		expect((await context.request("/api/connector/register-key", answer, undefined, token)).status)
			.toBe(401);
		expect((await context.storage.machines.get(machine.id))?.helperPublicKey).toBeUndefined();
		expect((await context.storage.machines.get(machine.id))?.revokedAt).toBeInstanceOf(Date);
	}));

test.skipIf(!process.env.TEST_DATABASE_URL)(
	"two PostgreSQL slots share the last helper-key challenge reservation",
	() =>
		withImds(async fixture => {
			let url = process.env.TEST_DATABASE_URL!;
			let aStorage = new PostgresStorage(url), bStorage = new PostgresStorage(url);
			let sql = new SQL(url);
			let marker = `capacity-${crypto.randomUUID()}`;
			try {
				await aStorage.migrate();
				let keys = await snapshotPairing(fixture);
				let lease = await aStorage.leases.acquire(
					"snapshot-capacity-test",
					crypto.randomUUID(),
					60_000,
				);
				let scalerId: string | undefined;
				try {
					let a = await setup({ storage: aStorage, lease }, keys.config);
					let b = await setup({ storage: bStorage, lease }, keys.config);
					let controller = await scaler(a);
					scalerId = controller.id;
					let capVm = crypto.randomUUID();
					let capMachine = await snapshotMachine(
						a,
						fixture,
						keys,
						crypto.randomUUID(),
						capVm,
						controller.token,
					);
					await checkMachineKeyCap(a, keys, fixture, capMachine.token, capVm);
					let { token } = await snapshotMachine(
						a,
						fixture,
						keys,
						crypto.randomUUID(),
						crypto.randomUUID(),
						controller.token,
					);
					await sql`
				INSERT INTO pool_image_challenges (nonce, purpose, machine_id, payload, issued_at, expires_at, consumed_at)
				SELECT nonce, 'register-key', ${marker} || nonce, ${marker}, now(), now() + interval '90 seconds', now()
				FROM (SELECT sequence::text AS nonce FROM generate_series(8000000000, 8000002000) AS sequence) candidate
				WHERE NOT EXISTS (SELECT 1 FROM pool_image_challenges WHERE nonce = candidate.nonce)
				LIMIT (SELECT 1999 - count(*) FROM pool_image_challenges WHERE expires_at > now())
			`;
					let key = snapshotSigningKey();
					let issue = (slot: typeof a) =>
						slot.request(
							"/api/connector/register-key-challenges",
							{ publicKey: key.publicKey },
							undefined,
							token,
						);
					let results = await Promise.all([issue(a), issue(b)]);
					expect(results.map(answer => answer.status).sort()).toEqual([200, 429]);
					let retryAfter = Number(
						results.find(answer => answer.status === 429)?.headers.get("retry-after"),
					);
					expect(retryAfter).toBeGreaterThanOrEqual(88);
					expect(retryAfter).toBeLessThanOrEqual(90);
					expect((await issue(b)).status).toBe(429);
					await sql`UPDATE pool_image_challenges SET issued_at = now() - interval '2 minutes', expires_at = now() - interval '1 second' WHERE payload = ${marker}`;
					expect((await issue(b)).status).toBe(200);
				} finally {
					if (scalerId) await aStorage.pool.revokeScalerToken(scalerId, new Date());
					if (lease) await aStorage.leases.release(lease);
				}
			} finally {
				await sql`DELETE FROM pool_image_challenges WHERE payload = ${marker}`;
				await Promise.all([aStorage.close(), bStorage.close(), sql.close()]);
			}
		}),
	15_000,
);

test.skipIf(!process.env.TEST_DATABASE_URL)(
	"two servers sharing PostgreSQL serialize pairing, key binding and mapping removal",
	() =>
		withImds(async fixture => {
			let aStorage = new PostgresStorage(process.env.TEST_DATABASE_URL!);
			let bStorage = new PostgresStorage(process.env.TEST_DATABASE_URL!);
			try {
				await aStorage.migrate();
				let lease = await aStorage.leases.acquire("writer", crypto.randomUUID(), 60_000);
				expect(lease).toBeDefined();
				let scalerId: string | undefined;
				try {
					let keys = await snapshotPairing(fixture);
					let a = await setup({ storage: aStorage, lease }, keys.config);
					let b = await setup({ storage: bStorage, lease }, keys.config);
					let nameA = crypto.randomUUID(), nameB = crypto.randomUUID();
					let uuidA = crypto.randomUUID(), uuidB = crypto.randomUUID();
					let { token: controller, id } = await scaler(a);
					scalerId = id;
					expect((await vmMapping(a, controller, keys.resource(nameA), uuidA)).status).toBe(204);
					expect((await vmMapping(b, controller, keys.resource(nameB), uuidB)).status).toBe(204);
					let { challenge } = await (await pairChallenge(a, keys.resource(nameA))).json();
					let { fields } = verifySigned(
						challenge,
						trustedKeys([keys.signing.publicKey]),
						"pair",
						Date.now(),
					);
					let pair = async (slot: typeof a, name: string, vmId: string) =>
						slot.request(
							"/api/connector/pairings",
							{
								pool: true,
								attestation: await keys.jwt(name),
								challenge,
								document: fixture.document(fields.nonce as string, new Date(), { vmId }),
							},
							undefined,
							undefined,
							POOL_LINUX,
						);
					let responses = await Promise.all([pair(a, nameA, uuidA), pair(b, nameA, uuidA)]);
					expect(responses.filter(response => response.status === 200)).toHaveLength(1);
					expect(responses.every(response => [200, 403, 409].includes(response.status))).toBe(true);
					expect((await pair(b, nameB, uuidB)).status).toBe(403);
					let matchingCookie = keys.signing.sign("pair", Date.now() + 60_000, {
						resourceId: keys.resource(nameB),
						nonce: fields.nonce as string,
					});
					let conflicting = await b.request(
						"/api/connector/pairings",
						{
							pool: true,
							attestation: await keys.jwt(nameB),
							challenge: matchingCookie,
							document: fixture.document(fields.nonce as string, new Date(), { vmId: uuidB }),
						},
						undefined,
						undefined,
						POOL_LINUX,
					);
					expect(conflicting.status).toBe(409);
					let { token } = await responses.find(response => response.ok)!.json();
					let machine = await a.auth.machines.authenticate(token);
					let firstKey = snapshotSigningKey(), secondKey = snapshotSigningKey();
					let first = await keyRegistration(
						a,
						firstKey,
						keys.signing,
						fixture,
						token,
						machine.vmId,
					);
					let second = await keyRegistration(
						b,
						secondKey,
						keys.signing,
						fixture,
						token,
						machine.vmId,
					);
					let [registered, competing] = await Promise.all([
						a.request("/api/connector/register-key", first, undefined, token),
						b.request("/api/connector/register-key", second, undefined, token),
					]);
					expect([registered.status, competing.status].sort()).toEqual([204, 409]);
					let boundKey = registered.ok ? firstKey : secondKey;
					expect((await bStorage.machines.get(machine.id))?.helperPublicKey).toBe(
						boundKey.publicKey,
					);
					let recovery = await keyRegistration(
						b,
						boundKey,
						keys.signing,
						fixture,
						token,
						machine.vmId,
					);
					expect(
						(await b.request("/api/connector/register-key", recovery, undefined, token)).status,
					).toBe(204);

					let name = crypto.randomUUID(), vmId = crypto.randomUUID();
					let resource = keys.resource(name);
					expect((await vmMapping(a, controller, resource, vmId)).status).toBe(204);
					let race = await (await pairChallenge(a, resource)).json();
					let claims = verifySigned(
						race.challenge,
						trustedKeys([keys.signing.publicKey]),
						"pair",
						Date.now(),
					);
					let boot = {
						pool: true,
						attestation: await keys.jwt(name),
						challenge: race.challenge,
						document: fixture.document(claims.fields.nonce as string, new Date(), { vmId }),
					};
					let [paired, removed] = await Promise.all([
						a.request("/api/connector/pairings", boot, undefined, undefined, POOL_LINUX),
						vmMapping(b, controller, resource, vmId, "DELETE"),
					]);
					expect([paired.status, removed.status]).toEqual(
						paired.ok ? [200, 409] : [503, 204],
					);
					expect((await vmMapping(b, controller, keys.resource(crypto.randomUUID()), vmId)).status)
						.toBe(409);

					let legacy = await setup({ storage: bStorage, lease }, {
						...keys.config,
						snapshotImages: undefined,
					});
					let legacyName = crypto.randomUUID(), newVm = crypto.randomUUID();
					let legacyResource = keys.resource(legacyName);
					let fence = (slot: typeof a) =>
						send(slot, "POST", "/api/pool/attestations/fence", {
							token: controller,
							body: { resourceId: legacyResource },
						});
					let linuxFence = await fence(a);
					expect(linuxFence.status).toBe(409);
					expect(await linuxFence.json()).toMatchObject({
						error: "snapshot-uuid-required",
						message: expect.stringContaining("UUID"),
					});
					expect((await fence(legacy)).status).toBe(204);
					expect((await pairChallenge(a, legacyResource)).status).toBe(503);
					expect((await vmMapping(b, controller, legacyResource, newVm)).status).toBe(409);
					let earlier = new Date(Date.now() - 60_000).toISOString();
					expect((await vmMapping(b, controller, legacyResource, newVm, "PUT", earlier)).status)
						.toBe(409);
					expect((await pairChallenge(a, legacyResource)).status).toBe(503);
					for (
						let invalid of [
							"yesterday",
							"2026-01-01T00:00:00+01:00",
							new Date(Date.now() + 60_000).toISOString(),
						]
					) {
						expect((await vmMapping(b, controller, legacyResource, newVm, "PUT", invalid)).status)
							.toBe(400);
					}
					// A mapping that doesn't fit says what, as every route does.
					expect(await (await vmMapping(b, controller, legacyResource, "not-a-vm-id")).json())
						.toEqual({
							error: "invalid-request",
							message: "The request doesn't fit this route: `vmId` needs the guid format.",
						});
					expect(
						(await (await vmMapping(b, controller, "/subscriptions/x", newVm)).json()).message,
					).toStartWith("resourceId isn't a virtual machine's Azure resource ID");
					let later = new Date().toISOString().replace("Z", "+00:00");
					expect((await vmMapping(b, controller, legacyResource, newVm, "PUT", later)).status).toBe(
						204,
					);
					let legacyIssue = await (await pairChallenge(a, legacyResource)).json();
					let legacyNonce = verifySigned(
						legacyIssue.challenge,
						trustedKeys([keys.signing.publicKey]),
						"pair",
						Date.now(),
					).fields.nonce as string;
					let withMapping = {
						pool: true,
						attestation: await keys.jwt(legacyName),
						challenge: legacyIssue.challenge,
						document: fixture.document(legacyNonce, new Date(), { vmId: newVm }),
					};
					let join = () =>
						a.request("/api/connector/pairings", withMapping, undefined, undefined, POOL_LINUX);
					expect((await join()).status).toBe(200);
					expect((await vmMapping(b, controller, legacyResource, newVm)).status).toBe(409);

					let fenceWindows = (slot: typeof a, resourceId: string) =>
						send(slot, "POST", "/api/pool/attestations/fence", {
							token: controller,
							body: { resourceId, os: "windows" },
						});
					let pairWindows = async (slot: typeof a, name: string) =>
						slot.request(
							"/api/connector/pairings",
							{ pool: true, attestation: await keys.jwt(name) },
							undefined,
							undefined,
							POOL_WINDOWS,
						);
					expect(await (await fenceWindows(a, keys.resource(nameB))).json()).toMatchObject({
						error: "snapshot-uuid-required",
					});
					expect((await pairWindows(b, nameB)).status).toBe(422);
					let windowsRace = `windows_${crypto.randomUUID().slice(0, 8)}`;
					let [joined, fenced] = await Promise.all([
						pairWindows(a, windowsRace),
						fenceWindows(b, keys.resource(windowsRace)),
					]);
					expect([joined.status, fenced.status]).toEqual(joined.ok ? [200, 409] : [409, 204]);
					let windowsName = `windows_${crypto.randomUUID().slice(0, 8)}`;
					let windowsResource = keys.resource(windowsName), windowsVm = crypto.randomUUID();
					expect((await fenceWindows(a, windowsResource)).status).toBe(204);
					expect((await pairWindows(a, windowsName)).status).toBe(409);
					let createdAt = new Date(Date.now() + 1_000).toISOString();
					expect(
						(await vmMapping(b, controller, windowsResource, windowsVm, "PUT", createdAt)).status,
					).toBe(409);
					expect((await pairWindows(b, windowsName)).status).toBe(409);
					await checkMappedWindowsRefused(b, keys);
				} finally {
					if (scalerId) await aStorage.pool.revokeScalerToken(scalerId, new Date());
					if (lease) await aStorage.leases.release(lease);
				}
			} finally {
				await Promise.all([aStorage.close(), bStorage.close()]);
			}
		}),
);

/** When Azure answers a request for a user delegation key: told it's asked, then held to `gate`. */
type KeyGate = { asked?: () => void; gate?: Promise<void> };

/** `bytes` as a body that arrives a few bytes at a time, as a large blob does. */
function chunked(bytes: Uint8Array) {
	let at = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (at >= bytes.length) return controller.close();
			let size = 1 + (at % 977);
			controller.enqueue(bytes.slice(at, at + size));
			at += size;
		},
	});
}

/**
 * A snapshot store on a fake Azure that holds `written`'s blobs alone, by their names in the
 * container: a managed identity's token, a user delegation key (answered as `keys` says), and reads.
 */
function baseStore(
	written: Map<string, string | Uint8Array>,
	keys: KeyGate = {},
	slow = new Map<string, number>(),
	reads: { started: string[]; stopped: string[] } = { started: [], stopped: [] },
) {
	let container = "https://chopinsnap.blob.core.windows.net/snapshots/";
	return new SnapshotStore({
		url: "https://chopinsnap.blob.core.windows.net/snapshots",
		account: "chopinsnap",
		container: "snapshots",
	}, {
		fetch: async (url: string, init?: RequestInit) => {
			if (url.startsWith("http://169.254.169.254/")) {
				return Response.json({ access_token: "token" });
			}
			if (url.startsWith(container)) {
				let body = written.get(url.slice(container.length));
				if (body === undefined) {
					return new Response(null, {
						status: 404,
						headers: { "x-ms-error-code": "BlobNotFound" },
					});
				}
				if (init?.method === "HEAD") {
					return new Response(null, {
						headers: { "content-length": String(Buffer.byteLength(body)) },
					});
				}
				let name = url.slice(container.length);
				let pause = slow.get(name);
				if (pause) {
					reads.started.push(name);
					let signal = init?.signal ?? undefined;
					await new Promise<void>(done => {
						let timer = setTimeout(done, pause);
						signal?.addEventListener("abort", () => {
							clearTimeout(timer);
							reads.stopped.push(name);
							done();
						}, { once: true });
					});
					signal?.throwIfAborted();
				}
				return new Response(typeof body === "string" ? body : chunked(body));
			}
			let expiry = /<Expiry>([^<]*)</.exec(String(init?.body))![1];
			keys.asked?.();
			await keys.gate;
			return new Response(
				`<?xml version="1.0" encoding="utf-8"?><UserDelegationKey><SignedOid>oid</SignedOid>`
					+ `<SignedTid>tid</SignedTid><SignedStart>2026-01-01T00:00:00Z</SignedStart>`
					+ `<SignedExpiry>${expiry}</SignedExpiry><SignedService>b</SignedService>`
					+ `<SignedVersion>2025-01-05</SignedVersion><Value>AAAA</Value></UserDelegationKey>`,
			);
		},
	});
}

/**
 * A base as the snapshot engine published one: the id it derives from the image's format and raw
 * SHA-256, and its two files' SHA-256 (from an engine's own manifest).
 */
const PUBLISHED = {
	contentId: "base-9bb93a49babf93ddfcdbbac4c393927d",
	rawSha256: "e4caa87b0a7fcd5258724bf5faef1d7615b7bd8e183af58eacf280c2afc39401",
	compactSha256: "134b8eae3827dad6b4389e1b1022dc8c2929bab264730bb2ebd8a3e2e73968a1",
};

/**
 * Write the files the snapshot engine publishes for `PUBLISHED` under `job`'s base prefix in
 * `written`, built by a builder of org/repo (or `repository`) at `job.commit` on Linux: its
 * descriptor, with `changes`, and its compact image, of the 64 bytes the descriptor says.
 */
function publish(
	written: Map<string, string | Uint8Array>,
	job: { baseId: string; commit: string },
	changes: Record<string, unknown> = {},
	repository = "repo",
) {
	let prefix = `${repository}/_bases/${job.baseId}`;
	let descriptor = {
		version: 1,
		baseId: PUBLISHED.contentId,
		os: "linux",
		arch: "x64",
		imageFormat: "xfs-raw",
		imageBytes: 16777216,
		rawSha256: PUBLISHED.rawSha256,
		compactKey: `data/sha256/13/${PUBLISHED.compactSha256}`,
		compactSha256: PUBLISHED.compactSha256,
		compactBytes: 64,
		compactEncoding: "bdiff+zstd",
		compactRawSha256: "a0c1e0840678780252029ffa945c4ec72a2287a783e8ea86b54c26303841fc7d",
		compactRawBytes: 12288,
		envHash: "sha256:fb9f4105536c56929933e2140ecb6ccd9f364ff2d1d5b50f95ebc704f847b219",
		repoUrl: `https://github.com/org/${repository}.git`,
		head: job.commit,
		createdAt: "2026-12-05T20:50:16.414Z",
		...changes,
	};
	written.set(`${prefix}/bases/${PUBLISHED.contentId}.json`, JSON.stringify(descriptor));
	written.set(`${prefix}/data/sha256/13/${PUBLISHED.compactSha256}`, "z".repeat(64));
}

/** The pool image the builder tests' machines report. */
const IMAGE = "2026.1205.1345";

/**
 * A pool of snapshot images, with a store holding `written`'s blobs: an attested machine named
 * `name`, its helper key registered, connected from pool image `IMAGE` (or `image`).
 */
async function builderPool(
	fixture: ReturnType<typeof imdsFixture>,
	options: {
		shared?: { storage: StorageAdapter; lease: unknown };
		notices?: Array<[string, string]>;
		noticeIds?: Array<[string, string, string | undefined]>;
		plannerNotice?: (documentId: string, text: string, id?: string) => unknown;
		keys?: KeyGate;
		snapshotKeyWrapper?: SnapshotKeyWrapper;
	} = {},
) {
	let written = new Map<string, string | Uint8Array>();
	/** How long the store takes to answer a read of a blob, by its name, where it is slow. */
	let slow = new Map<string, number>();
	/** The slow reads begun, and those their reader stopped before they ended. */
	let reads = { started: [] as string[], stopped: [] as string[] };
	let keys = await snapshotPairing(fixture);
	let github = fakeApp();
	let context = await setup(options.shared, {
		...keys.config,
		...(options.snapshotKeyWrapper ? { snapshotKeyWrapper: options.snapshotKeyWrapper } : {}),
		app: github.app,
		snapshotStore: baseStore(written, options.keys, slow, reads),
		plannerNotice: options.plannerNotice ?? ((document, text, id) => {
			options.notices?.push([document, text]);
			options.noticeIds?.push([document, text, id]);
		}),
	});
	/** The scaler's token, which registers each machine's VM, revoked by `close`. */
	let controller: { id: string; token: string } | undefined;
	/**
	 * A machine, connected as made at `cores`, the pool's Linux size unless said, from pool image
	 * `image`, or naming none (`null`).
	 */
	let builder = async (name: string, vmId: string, image: string | null = IMAGE, cores = 8) => {
		controller ??= await scaler(context);
		let { machine, token } = await snapshotMachine(
			context,
			fixture,
			keys,
			name,
			vmId,
			controller.token,
		);
		let helper = snapshotSigningKey();
		let registered = await context.request(
			"/api/connector/register-key",
			await keyRegistration(context, helper, keys.signing, fixture, token, vmId),
			undefined,
			token,
		);
		expect(registered.status).toBe(204);
		let opened = await context.request(
			"/api/connector/connections",
			{ label: name, checkouts: [] },
			undefined,
			token,
			{
				...CURRENT,
				[CONNECTOR_CAPABILITIES_HEADER]: `os:linux,arch:x64,size:${cores}${
					image === null ? "" : `,image:${image}`
				}`,
			},
		);
		expect(opened.status).toBe(200);
		let ask = (path: string, body: unknown = {}) => context.request(path, body, undefined, token);
		return { machine, token, helper, ask };
	};
	let close = async () => {
		if (controller) await context.storage.pool.revokeScalerToken(controller.id, new Date());
	};
	return { context, keys, written, slow, reads, builder, close, github };
}

/**
 * The base attestation a builder's helper signs for what its job names: of its lease's second
 * checkpoint, after setup, unless said.
 */
function attestation(
	helper: ReturnType<typeof snapshotSigningKey>,
	job: { baseId: string; repository: { id: string }; os: string; image: string },
	overrides: Record<string, string | number> = {},
) {
	return helper.sign("base", Date.now() + 400 * 24 * 60 * 60_000, {
		repository: job.repository.id,
		os: job.os,
		environment: job.image,
		baseId: job.baseId,
		digest: "0f".repeat(32),
		position: 2,
		...overrides,
	});
}

test("a builder is handed its repository's snapshot base key while snapshot encryption is on, and no other repository's", () =>
	withImds(async fixture => {
		let wrapper = localWrapper(new Uint8Array(32).fill(4));
		let unwrapped = 0;
		let { context, builder, close } = await builderPool(fixture, {
			snapshotKeyWrapper: {
				...wrapper,
				unwrap: async (wrapped, wrapperId, keyContext) => {
					unwrapped++;
					return await wrapper.unwrap(wrapped, wrapperId, keyContext);
				},
			},
		});
		try {
			let { machine, ask, token } = await builder("vm-builder", crypto.randomUUID());
			await context.runtime.requestBase(machine.id, context.documentId);
			// A builder that doesn't say it keeps keys in memory alone is leased nothing.
			let unfit = await context.request("/api/connector/base-build", {}, undefined, token, {
				...CURRENT,
				[CONNECTOR_SNAPSHOT_KEYS_HEADER]: "",
			});
			expect([unfit.status, (await unfit.json()).error]).toEqual([409, "snapshot-keys-unfit"]);
			expect(unwrapped).toBe(0);
			let job = await (await ask("/api/connector/base-build")).json();
			expect(job.repository.id).toBe("repo");
			expect(job.encryption).toEqual({ base: { version: 1, key: expect.any(String) } });
			let keys = new SnapshotKeys(wrapper, context.storage.machines);
			let lease = context.lease as Parameters<typeof keys.baseKey>[0];
			let handed = Buffer.from(job.encryption.base.key, "base64url");
			expect(handed).toEqual(Buffer.from((await keys.baseKey(lease, "repo")).key));
			expect(handed).not.toEqual(Buffer.from((await keys.baseKey(lease, "other-repo")).key));
		} finally {
			await close();
		}
	}));

test("with snapshot encryption on, a builder whose connector doesn't seal bases is leased nothing, so it uploads no base unsealed", () =>
	withImds(async fixture => {
		let older = { ...CURRENT, [CONNECTOR_PROTOCOL_HEADER]: "9" };
		{
			let { context, builder, close } = await builderPool(fixture, {
				snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(4)),
			});
			try {
				let { machine, token, ask } = await builder("vm-builder", crypto.randomUUID());
				await context.runtime.requestBase(machine.id, context.documentId);
				let asked = await context.request("/api/connector/base-build", {}, undefined, token, older);
				expect(asked.status).toBe(204);
				expect(context.runtime.runnerState(machine.id).builder).toBeUndefined();
				// The same build waits for a builder that seals it.
				let job = await (await ask("/api/connector/base-build")).json();
				expect(job.encryption).toEqual({ base: { version: 1, key: expect.any(String) } });
			} finally {
				await close();
			}
		}
		// Without encryption, a base is built unsealed whatever the builder's connector.
		{
			let { context, builder, close } = await builderPool(fixture);
			try {
				let { machine, token } = await builder("vm-builder", crypto.randomUUID());
				await context.runtime.requestBase(machine.id, context.documentId);
				let asked = await context.request("/api/connector/base-build", {}, undefined, token, older);
				expect(asked.status).toBe(200);
				expect((await asked.json()).encryption).toBeUndefined();
			} finally {
				await close();
			}
		}
	}));

test("with snapshot encryption on, a builder's report waits while its repository's base key can't be opened, and records nothing meanwhile", () =>
	withImds(async fixture => {
		let wrapper = localWrapper(new Uint8Array(32).fill(4));
		let vaultDown = false;
		let { context, written, builder, close } = await builderPool(fixture, {
			snapshotKeyWrapper: {
				...wrapper,
				unwrap: async (wrapped, wrapperId, keyContext) => {
					if (vaultDown) throw new Error("Key Vault answered 503");
					return await wrapper.unwrap(wrapped, wrapperId, keyContext);
				},
			},
		});
		try {
			let { machine, helper, ask } = await builder("vm-builder", crypto.randomUUID());
			await context.runtime.requestBase(machine.id, context.documentId);
			let job = await (await ask("/api/connector/base-build")).json();
			publish(written, job);
			vaultDown = true;
			let answer = await ask("/api/connector/base-build/result", {
				lease: job.leaseId,
				attestation: attestation(helper, job),
				setup: { ok: true },
				...PUBLISHED,
			});
			expect([answer.status, answer.headers.get("retry-after"), (await answer.json()).error])
				.toEqual([503, "30", "snapshot-keys-unavailable"]);
			expect(await context.storage.machines.base(job.baseId)).toBeUndefined();
			// Its builder lets the build go as failed: its lease is closed then, and nothing is recorded.
			expect(
				(await ask("/api/connector/base-build/result", { lease: job.leaseId, failed: true }))
					.status,
			).toBe(204);
			vaultDown = false;
			let again = await ask("/api/connector/base-build/result", {
				lease: job.leaseId,
				attestation: attestation(helper, job),
				setup: { ok: true },
				...PUBLISHED,
			});
			expect([again.status, (await again.json()).error]).toEqual([409, "run-unknown"]);
			expect(await context.storage.machines.base(job.baseId)).toBeUndefined();
		} finally {
			await close();
		}
	}));

test.skipIf(process.platform !== "linux")(
	"with snapshot encryption on, a builder's engine seals its base under its repository's base key, Chopin records it, and a Planner's engine reads it back with that key",
	() =>
		withImds(async fixture => {
			let { context, written, slow, reads, builder, close } = await builderPool(fixture, {
				snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(4)),
			});
			let engines: Array<Awaited<ReturnType<typeof atomicSnapshots>>> = [];
			// Chopin's listener as it serves, its idle timeout cut to a second: a request unanswered for
			// a few seconds is closed, but a builder's report has a limit of its own.
			let now = globalThis.performance.now.bind(globalThis.performance);
			let clock = spyOn(globalThis.performance, "now");
			/** How long a handover holds the next request before its route runs, as this clock sees it. */
			let held = 0;
			/** This process's requests, which a handover's cut abandons; a later process has its own. */
			let requests = new Requests({ holdMs: 0, exempt: () => false });
			let listener = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				idleTimeout: 1,
				fetch: async (request, server) => {
					applyRequestTimeout(request, server);
					if (held) {
						let hold = held;
						clock.mockImplementation(() => now() + hold);
					}
					let path = new URL(request.url).pathname;
					let answer = await requests.handle(
						request,
						async abandoned =>
							(await context.router.handle(routedRequest(request, path, abandoned)))!,
					);
					return answer ?? new Response(null, { status: 404 });
				},
			});
			try {
				let { machine, helper, ask, token } = await builder("vm-builder", crypto.randomUUID());
				await context.runtime.requestBase(machine.id, context.documentId);
				let answer = await (await ask("/api/connector/base-build")).json();
				// The builder reads its job as its connector does, with the key its base is sealed under.
				let job = jobOf(answer, IMAGE)!;
				expect(job.encryption?.base.key).toEqual(
					new Uint8Array(Buffer.from(answer.encryption.base.key, "base64url")),
				);
				let image = new Uint8Array(16 * 1024 * 1024);
				image.set(crypto.getRandomValues(new Uint8Array(8192)), 4096);
				/** The base the snapshot engine publishes of `image` for `built`, and the files it stored. */
				let build = async (built: BuilderJob) => {
					let engine = await atomicSnapshots(image, built.baseId);
					let scratch = () => engine.scratch;
					let checkpoint = await engineCheckpoint({
						host: engine.host,
						imagePath: engine.imagePath,
						job: built,
						scratch,
						runEngine: baseEngine(engine.host, scratch),
						renew: async () => engine.grant(),
						facts: engine.facts,
					}, AbortSignal.timeout(60_000));
					let base = await checkpoint.upload(AbortSignal.timeout(60_000));
					engines.push(engine);
					return { base, stored: await engine.stored(), fetch: engine.fetch };
				};
				let report = async (built: Awaited<ReturnType<typeof build>>) => {
					written.clear();
					for (let [name, bytes] of built.stored) {
						written.set(`repo/_bases/${job.baseId}/${name}`, bytes);
					}
					return await ask("/api/connector/base-build/result", {
						lease: job.leaseId,
						attestation: attestation(helper, answer),
						setup: { ok: true },
						...built.base,
					});
				};
				// A base published plain, or sealed under another key, isn't recorded: no Planner could read it.
				let { encryption: _, ...plain } = job;
				let other = {
					...job,
					encryption: { base: { version: 1, key: new Uint8Array(32).fill(9) } },
				};
				let elsewhere: Array<Awaited<ReturnType<typeof build>>> = [];
				for (let built of [plain, other]) {
					elsewhere.push(await build(built));
					let refused = await report(elsewhere.at(-1)!);
					expect([refused.status, (await refused.json()).error]).toEqual([
						403,
						"attestation-invalid",
					]);
				}
				let sealed = await build(job);
				// Its descriptor and its compact image are the engine's envelopes, the image under its keyed name.
				expect([...sealed.stored.keys()].sort()).toEqual([
					`bases/${sealed.base.contentId}.json`,
					expect.stringMatching(/^data\/keyed\/[0-9a-f]{2}\/[0-9a-f]{64}$/),
				]);
				for (let bytes of sealed.stored.values()) {
					expect(Buffer.from(bytes.subarray(0, 8)).toString("latin1")).toBe("ATENC2\0\0");
				}
				// Its compact image is read whole by its keyed name and opened: anything but that very image,
				// sealed under the base key for its name and content, isn't recorded, whatever its length.
				let compact = [...sealed.stored.keys()].find(name => name.startsWith("data/keyed/"))!;
				let whole = sealed.stored.get(compact)!;
				let changed = new Uint8Array(whole);
				changed[changed.length - 1]! ^= 1;
				let otherKey = [...elsewhere[1]!.stored].find(([name]) =>
					name.startsWith("data/keyed/")
				)![1];
				expect(otherKey.length).toBe(whole.length);
				for (
					let [what, stored, status, error] of [
						["one byte short", whole.subarray(1), 403, "attestation-invalid"],
						["one byte changed", changed, 403, "attestation-invalid"],
						["the same image sealed under another key", otherKey, 403, "attestation-invalid"],
						["missing", undefined, 409, "base-missing"],
					] as const
				) {
					let changed = new Map(sealed.stored);
					if (stored) changed.set(compact, stored);
					else changed.delete(compact);
					let refused = await report({ ...sealed, stored: changed });
					expect([refused.status, (await refused.json()).error], what).toEqual([status, error]);
				}
				// Recorded through Chopin's listener, though the store takes longer to read the image than
				// the listener lets any other request go unanswered.
				written.clear();
				for (let [name, bytes] of sealed.stored) {
					written.set(`repo/_bases/${job.baseId}/${name}`, bytes);
				}
				let stored = `repo/_bases/${job.baseId}/${compact}`;
				slow.set(stored, 7_000);
				let sent = (signal?: AbortSignal) =>
					fetch(`${listener.url}api/connector/base-build/result`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							origin: context.config.origin,
							authorization: `Bearer ${token}`,
							...CURRENT,
						},
						body: JSON.stringify({
							lease: job.leaseId,
							attestation: attestation(helper, answer),
							setup: { ok: true },
							...sealed.base,
						}),
						...(signal ? { signal } : {}),
					});
				// A report a handover held past its time to answer reads no image: its time runs from its
				// arrival, not from when its route runs.
				held = BASE_REPORT_SECONDS * 1_000;
				let overdue = await sent();
				expect([overdue.status, (await overdue.json()).error]).toEqual([
					503,
					"snapshot-store-unavailable",
				]);
				expect(reads.started).toEqual([]);
				held = 0;
				clock.mockRestore();
				// A builder that stops waiting part way through the read stops the read, which records
				// nothing.
				let gone = new AbortController();
				let abandoned = sent(gone.signal).catch(() => undefined);
				for (let tries = 0; tries < 200 && !reads.started.includes(stored); tries++) {await Bun
						.sleep(10);}
				expect(reads.started).toEqual([stored]);
				gone.abort();
				await abandoned;
				for (let tries = 0; tries < 200 && !reads.stopped.includes(stored); tries++) {
					await Bun.sleep(10);
				}
				expect(reads.stopped).toEqual([stored]);
				expect(await context.storage.machines.base(job.baseId)).toBeUndefined();
				// A handover's cut that abandons the report part way through the read stops it too, though
				// its builder's connection is still open; the builder sends it again to the next process.
				let cutOff = sent().catch(() => undefined);
				for (let tries = 0; tries < 200 && reads.started.length < 2; tries++) await Bun.sleep(10);
				expect(reads.started).toEqual([stored, stored]);
				expect(await requests.finish(0)).toEqual(["POST /api/connector/base-build/result"]);
				for (let tries = 0; tries < 200 && reads.stopped.length < 2; tries++) await Bun.sleep(10);
				expect(reads.stopped).toEqual([stored, stored]);
				expect((await cutOff)?.ok).not.toBe(true);
				expect(await context.storage.machines.base(job.baseId)).toBeUndefined();
				requests = new Requests({ holdMs: 0, exempt: () => false });
				let recorded = await sent();
				expect(recorded.status).toBe(200);
				expect((await recorded.json()).base).toMatchObject({
					kind: "blueprint",
					contentId: sealed.base.contentId,
				});
				// A failure its builder sends after, as one that never heard back does, changes nothing.
				let late = await ask("/api/connector/base-build/result", {
					lease: job.leaseId,
					failed: true,
				});
				expect([late.status, (await late.json()).error]).toEqual([409, "run-unknown"]);
				expect(await context.storage.machines.base(job.baseId)).toMatchObject({
					contentId: sealed.base.contentId,
				});
				// A Planner's engine reads it back whole with the repository's base key, as its wake is handed
				// it, and with no other.
				let keys = new SnapshotKeys(
					localWrapper(new Uint8Array(32).fill(4)),
					context.storage.machines,
				);
				let lease = context.lease as Parameters<typeof keys.baseKey>[0];
				let baseKey = await keys.baseKey(lease, "repo");
				expect(await sealed.fetch(sealed.base, baseKey.key)).toEqual({ image });
				expect(await sealed.fetch(sealed.base, new Uint8Array(32).fill(9))).toMatchObject({
					error: { error: { code: "invalid-setting" } },
				});
			} finally {
				clock.mockRestore();
				await listener.stop(true);
				await close();
				for (let engine of engines) await engine[Symbol.asyncDispose]();
			}
		}),
	120_000,
);

test("a pool machine with a helper key is leased as a builder for a waiting base build, and handed its signed lease and its base's prefix alone", () =>
	withImds(async fixture => {
		let { context, keys, builder, github } = await builderPool(fixture);
		// A connector learns that this server builds bases.
		expect(await (await context.request("/api/connector/version")).json()).toMatchObject({
			snapshotImages: true,
			baseBuilds: true,
		});
		let { machine, helper, ask } = await builder("vm-builder", crypto.randomUUID());
		// Nothing waits: nothing is leased.
		expect((await ask("/api/connector/base-build")).status).toBe(204);
		let asked = await context.runtime.requestBase(machine.id, context.documentId);
		expect(asked).toEqual({ building: true });
		let answer = await ask("/api/connector/base-build");
		expect(answer.status).toBe(200);
		let job = await answer.json();
		expect(job).toMatchObject({
			repository: { id: "repo", owner: "org", name: "repo" },
			// The default branch's head as the App read it, the same for as long as the lease lasts.
			commit: "c".repeat(40),
			os: "linux",
			image: IMAGE,
			store: {
				url: `https://chopinsnap.blob.core.windows.net/snapshots/repo/_bases/${job.baseId}`,
			},
		});
		// No base key goes out while snapshot encryption is off.
		expect(job.encryption).toBeUndefined();
		// Its clone's credential reads that one repository, and lasts no longer than its lease.
		expect(job.github.token).toBe(`ghs_${github.minted.length}`);
		expect(github.minted.at(-1)).toEqual({ contents: "read", metadata: "read" });
		expect(Date.parse(job.github.expiresAt)).toBeLessThanOrEqual(Date.parse(job.expiresAt));
		let sas = new URLSearchParams(job.store.credential.sas);
		expect([sas.get("sp"), sas.get("sdd")]).toEqual(["rcw", "3"]);
		let { fields, expiresAt } = verifySigned(
			job.lease,
			trustedKeys([keys.signing.publicKey]),
			"builder-lease",
			Date.now(),
		);
		expect(fields).toEqual({
			helperKeyId: helper.keyId,
			leaseId: job.leaseId,
			baseId: job.baseId,
			repository: "repo",
			os: "linux",
			environment: IMAGE,
		});
		expect(expiresAt).toBe(Date.parse(job.expiresAt));
		// The signed lease ends just as its runner's hour does: one instant for both.
		let state = context.runtime.runnerState(machine.id);
		expect(Date.parse(job.expiresAt)).toBe(state.builder!.at + 60 * 60_000);
		expect((await context.storage.machines.builderLease(job.leaseId))?.expiresAt.getTime()).toBe(
			Date.parse(job.expiresAt),
		);
		// What its lease has left, by Chopin's clock as it answers: what the machine times its build
		// from, whatever its own clock says.
		expect(job.expiresInMs).toBeGreaterThan(59 * 60_000);
		expect(job.expiresInMs).toBeLessThanOrEqual(60 * 60_000);
		// Asked again 20 minutes later by Chopin's clock, the same job and commit, its credentials
		// renewed, and 20 minutes less left.
		context.clock.offset += 20 * 60_000;
		let renewed = await (await ask("/api/connector/base-build")).json();
		context.clock.offset -= 20 * 60_000;
		expect([renewed.leaseId, renewed.commit]).toEqual([job.leaseId, job.commit]);
		expect(renewed.github.token).not.toBe(job.github.token);
		expect(renewed.expiresInMs).toBeGreaterThan(39 * 60_000);
		expect(renewed.expiresInMs).toBeLessThanOrEqual(40 * 60_000);
		// No document's credential, ever.
		for (let purpose of ["planner-credential", "github-token", "mcp-token"] as const) {
			expect(await context.runtime.machineMay(machine.id, purpose, context.documentId, "alice"))
				.toBe(false);
		}
		let demand = await send(context, "GET", "/api/pool/demand", { cookie: context.alice.cookie });
		expect((await demand.json()).machines.find((value: { id: string }) => value.id === machine.id))
			.toMatchObject({ leased: true, builder: true, closing: false, spent: false });
		// A second machine finds nothing to build: one build per repository, OS and image.
		let other = await builder("vm-builder-2", crypto.randomUUID());
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
		// A machine of another pool image builds nothing of this one's.
		expect(await context.runtime.requestBase(machine.id, await context.document("repo-2")))
			.toEqual({ building: true });
		let older = await builder("vm-older", crypto.randomUUID(), "2026.1101.0000");
		expect((await older.ask("/api/connector/base-build")).status).toBe(204);
	}));

/** A push to a repository's default branch, by the commits it moved the branch from and to. */
const PUSH = `${"a".repeat(40)}..${"b".repeat(40)}@1765000000`;

test("the same push delivered to two processes builds one base", () =>
	withImds(async fixture => {
		let first = await builderPool(fixture);
		let second = await builderPool(fixture, {
			shared: { storage: first.context.storage, lease: first.context.lease },
		});
		await first.context.storage.machines.baseAsked(first.context.lease, {
			repositoryId: "repo",
			os: "linux",
			image: IMAGE,
			repositoryOwner: "org",
			repositoryName: "repo",
			askedAt: new Date(),
		});
		// Each process answers GitHub's webhook, as a deployment behind one address does.
		let secret = "a-webhook-secret-of-at-least-32-characters";
		let webhooks = [first, second].map(({ context }) => {
			let router = new Router();
			registerGitHubWebhook(router, {
				secret,
				storage: context.storage,
				sessions: new Sessions(context.storage, true),
				onBaseChanged: (repository, push) => context.runtime.recordBasePush(repository, push),
			});
			return router;
		});
		let body = JSON.stringify({
			ref: "refs/heads/main",
			before: "a".repeat(40),
			after: "b".repeat(40),
			commits: [{ added: [], removed: [], modified: [".atomic/blueprint.yaml"] }],
			repository: {
				node_id: "repo",
				name: "repo",
				owner: { login: "org" },
				default_branch: "main",
				pushed_at: 1_765_000_000,
			},
		});
		let deliver = async (router: Router) =>
			await (await router.handle(
				new Request("https://chopin.test/api/github/webhook", {
					method: "POST",
					headers: {
						"x-github-event": "push",
						"x-github-delivery": crypto.randomUUID(),
						"x-hub-signature-256": `sha256=${
							createHmac("sha256", secret).update(body).digest("hex")
						}`,
					},
					body,
				}),
			))!.json();
		let answers = await Promise.all(webhooks.map(deliver));
		expect(answers.map(answer => answer.result).toSorted()).toEqual(["ignored", "rebuilding"]);
		// One process took the push, and one base build waits there: one builder in all is leased.
		let builders = [
			await first.builder("vm-builder-1", crypto.randomUUID()),
			await second.builder("vm-builder-2", crypto.randomUUID()),
		];
		let statuses = [];
		for (let { ask } of builders) statuses.push((await ask("/api/connector/base-build")).status);
		expect(statuses.toSorted()).toEqual([200, 204]);
	}));

test("a push a writer took is built by the next writer when the first stops before a builder takes it", () =>
	withImds(async fixture => {
		let first = await builderPool(fixture);
		await first.context.storage.machines.baseAsked(first.context.lease, {
			repositoryId: "repo",
			os: "linux",
			image: IMAGE,
			repositoryOwner: "org",
			repositoryName: "repo",
			askedAt: new Date(),
		});
		expect(
			await first.context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH),
		).toBe(1);
		// The first writer stops: what it held in memory is gone. The next one takes over.
		let next = await builderPool(fixture, {
			shared: { storage: first.context.storage, lease: first.context.lease },
		});
		await next.context.runtime.sweep();
		let { ask } = await next.builder("vm-builder", crypto.randomUUID());
		let job = await ask("/api/connector/base-build");
		expect(job.status).toBe(200);
		expect((await job.json()).repository).toMatchObject({ id: "repo" });
		// Taken after the push, the base is no longer wanted: a later writer builds nothing more.
		let later = await builderPool(fixture, {
			shared: { storage: first.context.storage, lease: first.context.lease },
		});
		await later.context.runtime.sweep();
		let idle = await later.builder("vm-builder-2", crypto.randomUUID());
		expect((await idle.ask("/api/connector/base-build")).status).toBe(204);
	}));

test("a push builds again the bases a repository's Planners asked for this week, one build at a time, and none of another repository", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		let { machine, ask } = await builder("vm-builder", crypto.randomUUID());
		// A Planner's ask is remembered, with the repository's name then.
		await context.runtime.requestBase(machine.id, context.documentId);
		let asks = async () =>
			await context.storage.machines.baseAsks(new Date(), 7 * 24 * 60 * 60_000, "repo");
		for (let tries = 0; (await asks()).length === 0 && tries < 100; tries++) await Bun.sleep(5);
		expect(await asks()).toEqual([{
			repositoryId: "repo",
			os: "linux",
			image: IMAGE,
			repositoryOwner: "org",
			repositoryName: "repo",
			askedAt: expect.any(Date),
		}]);
		expect((await ask("/api/connector/base-build")).status).toBe(200);
		// A push while that build runs asks for one more, after it: never a second at once.
		expect(
			await context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH),
		).toBe(1);
		// The same push delivered again is kept once: nothing more is built.
		expect(
			await context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH),
		).toBe(0);
		let other = await builder("vm-builder-2", crypto.randomUUID());
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
		// No Planner asked for this one's bases: a push builds nothing.
		expect(
			await context.runtime.recordBasePush({ id: "repo-2", owner: "org", name: "repo-2" }, PUSH),
		).toBe(0);
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
	}));

test("a push while a builder reads the head it builds is built by one more build after it", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		let { machine, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let asks = async () =>
			await context.storage.machines.baseAsks(new Date(), 7 * 24 * 60 * 60_000, "repo");
		for (let tries = 0; (await asks()).length === 0 && tries < 100; tries++) await Bun.sleep(5);
		// The push lands between the builder's read of the default branch's head and its lease.
		let read = context.auth.github.branchHead!;
		let pushed = false;
		context.auth.github.branchHead = async (...args) => {
			let head = await read(...args);
			if (!pushed) {
				pushed = true;
				await context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH);
			}
			return head;
		};
		let job = await (await ask("/api/connector/base-build")).json();
		expect(job.commit).toBe("c".repeat(40));
		expect(pushed).toBe(true);
		// Its build ends with no base, and the push's build follows it.
		let other = await builder("vm-builder-2", crypto.randomUUID());
		expect(
			(await ask("/api/connector/base-build/result", { lease: job.leaseId, failed: true })).status,
		).toBe(204);
		// No sooner than 15 minutes after the last build started.
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
		context.clock.offset += 15 * 60_000;
		let next = await other.ask("/api/connector/base-build");
		expect([next.status, next.status === 200 ? "" : await next.text()]).toEqual([200, ""]);
	}));

test("a first push while a builder reads the head for a Planner's build is still built after the writer changes", () =>
	withImds(async fixture => {
		let { context, written, builder } = await builderPool(fixture);
		let { machine, helper, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let asks = async () =>
			await context.storage.machines.baseAsks(new Date(), 7 * 24 * 60 * 60_000, "repo");
		for (let tries = 0; (await asks()).length === 0 && tries < 100; tries++) await Bun.sleep(5);
		// The repository's first push lands between the builder's read of the head and its lease.
		let read = context.auth.github.branchHead!;
		let pushed = false;
		context.auth.github.branchHead = async (...args) => {
			let head = await read(...args);
			if (!pushed) {
				pushed = true;
				await context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH);
			}
			return head;
		};
		let job = await (await ask("/api/connector/base-build")).json();
		expect(pushed).toBe(true);
		publish(written, job);
		let answer = await ask("/api/connector/base-build/result", {
			lease: job.leaseId,
			attestation: attestation(helper, job),
			setup: { ok: true },
			...PUBLISHED,
		});
		expect(answer.status).toBe(200);
		await Bun.sleep(1);
		// The writer stops before the build that follows: the next one builds the push.
		let next = await builderPool(fixture, {
			shared: { storage: context.storage, lease: context.lease },
		});
		let other = await next.builder("vm-builder-2", crypto.randomUUID());
		next.context.clock.offset += 15 * 60_000;
		await next.context.runtime.sweep();
		expect((await other.ask("/api/connector/base-build")).status).toBe(200);
	}));

test("a sweep while storage is told a push's build ended asks for no second build", () =>
	withImds(async fixture => {
		let { context, written, builder } = await builderPool(fixture);
		await context.storage.machines.baseAsked(context.lease, {
			repositoryId: "repo",
			os: "linux",
			image: IMAGE,
			repositoryOwner: "org",
			repositoryName: "repo",
			askedAt: new Date(),
		});
		expect(
			await context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH),
		).toBe(1);
		let { helper, ask } = await builder("vm-builder", crypto.randomUUID());
		let job = await (await ask("/api/connector/base-build")).json();
		// Storage stops wanting the base at the push's revision only once this write commits.
		let fulfil = context.storage.machines.fulfilBase.bind(context.storage.machines);
		let writing = Promise.withResolvers<void>();
		let release = Promise.withResolvers<void>();
		let told = Promise.withResolvers<void>();
		context.storage.machines.fulfilBase = async (...args) => {
			writing.resolve();
			await release.promise;
			try {
				return await fulfil(...args);
			} finally {
				told.resolve();
			}
		};
		publish(written, job);
		let answer = await ask("/api/connector/base-build/result", {
			lease: job.leaseId,
			attestation: attestation(helper, job),
			setup: { ok: true },
			...PUBLISHED,
		});
		expect(answer.status).toBe(200);
		await writing.promise;
		let other = await builder("vm-builder-2", crypto.randomUUID());
		context.clock.offset += 15 * 60_000;
		await context.runtime.sweep();
		release.resolve();
		await told.promise;
		await Bun.sleep(1);
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
	}));

test("a sweep whose read of the wanted bases comes back after a push's build was recorded asks for no second build", () =>
	withImds(async fixture => {
		let { context, written, builder } = await builderPool(fixture);
		await context.storage.machines.baseAsked(context.lease, {
			repositoryId: "repo",
			os: "linux",
			image: IMAGE,
			repositoryOwner: "org",
			repositoryName: "repo",
			askedAt: new Date(),
		});
		expect(
			await context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH),
		).toBe(1);
		let { helper, ask } = await builder("vm-builder", crypto.randomUUID());
		let job = await (await ask("/api/connector/base-build")).json();
		let other = await builder("vm-builder-2", crypto.randomUUID());
		// The sweep reads the base as wanted while its build runs; the answer comes back late.
		let read = context.storage.machines.wantedBases.bind(context.storage.machines);
		let reading = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		context.storage.machines.wantedBases = async (...args) => {
			let rows = await read(...args);
			reading.resolve();
			await answer.promise;
			return rows;
		};
		let sweeping = context.runtime.sweep();
		await reading.promise;
		publish(written, job);
		let recorded = await ask("/api/connector/base-build/result", {
			lease: job.leaseId,
			attestation: attestation(helper, job),
			setup: { ok: true },
			...PUBLISHED,
		});
		expect(recorded.status).toBe(200);
		await Bun.sleep(1);
		answer.resolve();
		await sweeping;
		context.clock.offset += 15 * 60_000;
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
	}));

test("a sweep whose read comes back after a later push was taken builds for the later push", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		await context.storage.machines.baseAsked(context.lease, {
			repositoryId: "repo",
			os: "linux",
			image: IMAGE,
			repositoryOwner: "org",
			repositoryName: "repo",
			askedAt: new Date(),
		});
		// The first push's read of the wanted bases comes back after the second push's.
		let read = context.storage.machines.wantedBases.bind(context.storage.machines);
		let held: PromiseWithResolvers<void> | undefined = Promise.withResolvers<void>();
		let reading = Promise.withResolvers<void>();
		context.storage.machines.wantedBases = async (...args) => {
			let rows = await read(...args);
			let late = held;
			held = undefined;
			if (late) {
				reading.resolve();
				await late.promise;
			}
			return rows;
		};
		let late = held;
		let first = context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH);
		await reading.promise;
		expect(
			await context.runtime.recordBasePush(
				{ id: "repo", owner: "org", name: "repo" },
				`${"b".repeat(40)}..${"c".repeat(40)}@1765000100`,
			),
		).toBe(1);
		late.resolve();
		expect(await first).toBe(1);
		let { ask } = await builder("vm-builder", crypto.randomUUID());
		let job = await (await ask("/api/connector/base-build")).json();
		let [latest] = (await context.storage.machines.wantedBases(new Date())).filter(value =>
			value.repositoryId === "repo"
		);
		expect((await context.storage.machines.builderLease(job.leaseId))?.wantedRevision).toBe(
			latest!.revision,
		);
	}));

test("a push's base is no longer wanted once its build is recorded, even when storage can't read the builder's lease then", () =>
	withImds(async fixture => {
		let { context, written, builder } = await builderPool(fixture);
		await context.storage.machines.baseAsked(context.lease, {
			repositoryId: "repo",
			os: "linux",
			image: IMAGE,
			repositoryOwner: "org",
			repositoryName: "repo",
			askedAt: new Date(),
		});
		expect(
			await context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH),
		).toBe(1);
		let { helper, ask } = await builder("vm-builder", crypto.randomUUID());
		let job = await (await ask("/api/connector/base-build")).json();
		// Once the base is recorded, storage doesn't answer a read of a builder lease.
		let record = context.storage.machines.recordBase.bind(context.storage.machines);
		let read = context.storage.machines.builderLease.bind(context.storage.machines);
		let failing = false;
		context.storage.machines.recordBase = async (...args) => {
			let recorded = await record(...args);
			failing = true;
			return recorded;
		};
		context.storage.machines.builderLease = async id => {
			if (failing) throw new Error("storage didn't answer");
			return await read(id);
		};
		publish(written, job);
		let answer = await ask("/api/connector/base-build/result", {
			lease: job.leaseId,
			attestation: attestation(helper, job),
			setup: { ok: true },
			...PUBLISHED,
		});
		expect(answer.status).toBe(200);
		await Bun.sleep(1);
		failing = false;
		// The writer stops: the next one finds nothing more to build.
		let next = await builderPool(fixture, {
			shared: { storage: context.storage, lease: context.lease },
		});
		let other = await next.builder("vm-builder-2", crypto.randomUUID());
		next.context.clock.offset += 15 * 60_000;
		await next.context.runtime.sweep();
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
	}));

test("a push's build waits its 15 minutes when this process's wall clock steps forward", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		await context.storage.machines.baseAsked(context.lease, {
			repositoryId: "repo",
			os: "linux",
			image: IMAGE,
			repositoryOwner: "org",
			repositoryName: "repo",
			askedAt: new Date(),
		});
		let repository = { id: "repo", owner: "org", name: "repo" };
		expect(await context.runtime.recordBasePush(repository, PUSH)).toBe(1);
		let { ask } = await builder("vm-builder", crypto.randomUUID());
		let job = await (await ask("/api/connector/base-build")).json();
		expect(
			(await ask("/api/connector/base-build/result", { lease: job.leaseId, failed: true })).status,
		).toBe(204);
		expect(
			await context.runtime.recordBasePush(
				repository,
				`${"b".repeat(40)}..${"c".repeat(40)}@1765000100`,
			),
		).toBe(1);
		let other = await builder("vm-builder-2", crypto.randomUUID());
		// The wall clock jumps an hour on: no time passed.
		context.clock.stepped += 60 * 60_000;
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
		context.clock.offset += 15 * 60_000;
		expect((await other.ask("/api/connector/base-build")).status).toBe(200);
	}));

test("a push's build that leaves no base stops wanting its revision, and one whose builder is lost doesn't", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		await context.storage.machines.baseAsked(context.lease, {
			repositoryId: "repo",
			os: "linux",
			image: IMAGE,
			repositoryOwner: "org",
			repositoryName: "repo",
			askedAt: new Date(),
		});
		let repository = { id: "repo", owner: "org", name: "repo" };
		let wanted = async () =>
			(await context.storage.machines.wantedBases(new Date())).filter(value =>
				value.repositoryId === "repo"
			);
		let settled = async (count: number) => {
			for (let tries = 0; (await wanted()).length !== count && tries < 100; tries++) {
				await Bun.sleep(5);
			}
			return await wanted();
		};
		// Lost: still wanted at its revision.
		expect(await context.runtime.recordBasePush(repository, PUSH)).toBe(1);
		let [first] = await wanted();
		let lost = await builder("vm-builder", crypto.randomUUID());
		expect((await lost.ask("/api/connector/base-build")).status).toBe(200);
		let revoked = await send(context, "POST", `/api/pool/machines/${lost.machine.id}/revoke`, {
			body: {},
			cookie: context.alice.cookie,
		});
		expect(revoked.status).toBe(200);
		for (
			let tries = 0;
			context.runtime.runnerState(lost.machine.id)?.closeWhy !== "gone" && tries < 100;
			tries++
		) await Bun.sleep(5);
		await Bun.sleep(5);
		expect((await wanted()).map(value => value.revision)).toEqual([first!.revision]);
		// Built again after its 15 minutes, with no base: no longer wanted.
		let other = await builder("vm-builder-2", crypto.randomUUID());
		context.clock.offset += 15 * 60_000;
		let job = await (await other.ask("/api/connector/base-build")).json();
		expect(
			(await other.ask("/api/connector/base-build/result", { lease: job.leaseId, failed: true }))
				.status,
		).toBe(204);
		expect(await settled(0)).toEqual([]);
	}));

test("a push's build whose builder is lost is built again only after its 15 minutes", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		await context.storage.machines.baseAsked(context.lease, {
			repositoryId: "repo",
			os: "linux",
			image: IMAGE,
			repositoryOwner: "org",
			repositoryName: "repo",
			askedAt: new Date(),
		});
		expect(
			await context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH),
		).toBe(1);
		let { machine, ask } = await builder("vm-builder", crypto.randomUUID());
		expect((await ask("/api/connector/base-build")).status).toBe(200);
		let other = await builder("vm-builder-2", crypto.randomUUID());
		// Its machine is revoked: the build is lost, and waits again.
		let revoked = await send(context, "POST", `/api/pool/machines/${machine.id}/revoke`, {
			body: {},
			cookie: context.alice.cookie,
		});
		expect(revoked.status).toBe(200);
		for (
			let tries = 0;
			context.runtime.runnerState(machine.id)?.closeWhy !== "gone" && tries < 100;
			tries++
		) await Bun.sleep(5);
		expect(context.runtime.runnerState(machine.id)).toMatchObject({ closeWhy: "gone" });
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
		context.clock.offset += 15 * 60_000;
		expect((await other.ask("/api/connector/base-build")).status).toBe(200);
	}));

test("the daily pass runs at most once an hour by this process's monotonic clock, however its wall clock steps", () =>
	withImds(async fixture => {
		let { context } = await builderPool(fixture);
		let read = context.storage.machines.baseAsks.bind(context.storage.machines);
		let passes = 0;
		context.storage.machines.baseAsks = async (...args) => {
			passes++;
			return await read(...args);
		};
		await context.runtime.sweep();
		expect(passes).toBe(1);
		context.clock.stepped += 2 * 60 * 60_000;
		await context.runtime.sweep();
		expect(passes).toBe(1);
		context.clock.offset += 60 * 60_000 - 1_000;
		await context.runtime.sweep();
		expect(passes).toBe(1);
		context.clock.offset += 1_000;
		await context.runtime.sweep();
		expect(passes).toBe(2);
	}));

test("a Planner's ask for its base is written at most once an hour by this process's monotonic clock", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		let { machine } = await builder("vm-builder", crypto.randomUUID());
		let write = context.storage.machines.baseAsked.bind(context.storage.machines);
		let writes = 0;
		context.storage.machines.baseAsked = async (...args) => {
			writes++;
			return await write(...args);
		};
		let ask = async () => {
			await context.runtime.requestBase(machine.id, context.documentId);
			await Bun.sleep(5);
		};
		await ask();
		expect(writes).toBe(1);
		context.clock.stepped += 2 * 60 * 60_000;
		await ask();
		expect(writes).toBe(1);
		context.clock.offset += 60 * 60_000;
		await ask();
		expect(writes).toBe(2);
	}));

/**
 * A build of org/repo's base that left no base, on a first writer, then a second writer that takes
 * over a minute later, with a builder connected to it: the second writer's pool and that builder.
 */
async function afterNoBaseBuild(fixture: ReturnType<typeof imdsFixture>) {
	let storage = new MemoryStorage();
	let firstLease = (await storage.leases.acquire("writer", "first", 10 ** 9))!;
	let first = await builderPool(fixture, { shared: { storage, lease: firstLease } });
	await storage.machines.baseAsked(firstLease, {
		repositoryId: "repo",
		os: "linux",
		image: IMAGE,
		repositoryOwner: "org",
		repositoryName: "repo",
		askedAt: new Date(),
	});
	let { machine, ask } = await first.builder("vm-builder", crypto.randomUUID());
	await first.context.runtime.requestBase(machine.id, first.context.documentId);
	let job = await (await ask("/api/connector/base-build")).json();
	expect(
		(await ask("/api/connector/base-build/result", { lease: job.leaseId, failed: true })).status,
	)
		.toBe(204);
	// On its own writer, nothing is built again within the hour.
	let spare = await first.builder("vm-spare", crypto.randomUUID());
	expect(await first.context.runtime.requestBase(spare.machine.id, first.context.documentId))
		.toEqual({
			building: false,
		});
	expect((await spare.ask("/api/connector/base-build")).status).toBe(204);
	// The writer changes a minute later.
	await storage.leases.release(firstLease);
	let nextLease = (await storage.leases.acquire("writer", "next", 10 ** 9))!;
	let next = await builderPool(fixture, { shared: { storage, lease: nextLease } });
	next.context.clock.offset = 60_000;
	let other = await next.builder("vm-next", crypto.randomUUID());
	return { next, other };
}

for (let path of ["the daily pass", "a Planner's ask"] as const) {
	test(`a build that left no base isn't built again within the hour after the writer changes (${path})`, () =>
		withImds(async fixture => {
			let { next, other } = await afterNoBaseBuild(fixture);
			let ask = async () => {
				if (path === "the daily pass") await next.context.runtime.sweep();
				else await next.context.runtime.requestBase(other.machine.id, next.context.documentId);
			};
			await ask();
			expect((await other.ask("/api/connector/base-build")).status).toBe(204);
			// The hour after it ended, it is built again.
			next.context.clock.offset += 60 * 60_000;
			await ask();
			expect((await other.ask("/api/connector/base-build")).status).toBe(200);
		}));
}

test("a push after the writer changes is built 15 minutes after a build that left no base started, not at once", () =>
	withImds(async fixture => {
		let { next, other } = await afterNoBaseBuild(fixture);
		await next.context.runtime.requestBase(other.machine.id, next.context.documentId);
		expect(
			await next.context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH),
		).toBe(1);
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
		next.context.clock.offset += 15 * 60_000;
		expect((await other.ask("/api/connector/base-build")).status).toBe(200);
	}));

for (let loss of ["revoked", "spent, not revoked"] as const) {
	test(`a build whose builder was lost (${loss}) is asked for again at once after the writer changes, even once its lease's time has passed`, () =>
		withImds(async fixture => {
			let storage = new MemoryStorage();
			let firstLease = (await storage.leases.acquire("writer", "first", 10 ** 9))!;
			let first = await builderPool(fixture, { shared: { storage, lease: firstLease } });
			let { machine, ask } = await first.builder("vm-builder", crypto.randomUUID());
			await first.context.runtime.requestBase(machine.id, first.context.documentId);
			expect((await ask("/api/connector/base-build")).status).toBe(200);
			if (loss === "revoked") {
				let revoked = await send(first.context, "POST", `/api/pool/machines/${machine.id}/revoke`, {
					body: {},
					cookie: first.context.alice.cookie,
				});
				expect(revoked.status).toBe(200);
				for (
					let tries = 0;
					first.context.runtime.runnerState(machine.id)?.closeWhy !== "gone" && tries < 100;
					tries++
				) await Bun.sleep(5);
				await Bun.sleep(5);
			} else {
				// Its machine went away and was spent while its lease was open.
				expect(await storage.machines.spend(firstLease, machine.id, new Date())).toBe(true);
			}
			// The writer changes after the lost build's lease would have run out.
			await storage.leases.release(firstLease);
			let nextLease = (await storage.leases.acquire("writer", "next", 10 ** 9))!;
			let next = await builderPool(fixture, { shared: { storage, lease: nextLease } });
			let other = await next.builder("vm-next", crypto.randomUUID());
			next.context.clock.offset = 61 * 60_000;
			await next.context.runtime.requestBase(other.machine.id, next.context.documentId);
			expect((await other.ask("/api/connector/base-build")).status).toBe(200);
		}));
}

test("a push's build that left no base, whose writer stopped before storage stopped wanting it, waits out the hour on the next writer", () =>
	withImds(async fixture => {
		let storage = new MemoryStorage();
		let firstLease = (await storage.leases.acquire("writer", "first", 10 ** 9))!;
		let first = await builderPool(fixture, { shared: { storage, lease: firstLease } });
		await storage.machines.baseAsked(firstLease, {
			repositoryId: "repo",
			os: "linux",
			image: IMAGE,
			repositoryOwner: "org",
			repositoryName: "repo",
			askedAt: new Date(),
		});
		expect(
			await first.context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH),
		).toBe(1);
		let { ask } = await first.builder("vm-builder", crypto.randomUUID());
		let job = await (await ask("/api/connector/base-build")).json();
		// The writer stops before storage is told the push's revision was built.
		storage.machines.fulfilBase = async () => {
			throw new Error("the writer stopped");
		};
		expect(
			(await ask("/api/connector/base-build/result", { lease: job.leaseId, failed: true })).status,
		)
			.toBe(204);
		await Bun.sleep(5);
		await storage.leases.release(firstLease);
		let nextLease = (await storage.leases.acquire("writer", "next", 10 ** 9))!;
		let next = await builderPool(fixture, { shared: { storage, lease: nextLease } });
		let other = await next.builder("vm-next", crypto.randomUUID());
		// Its revision is still wanted, but it isn't a new push: not again within the hour.
		next.context.clock.offset = 15 * 60_000;
		await next.context.runtime.sweep();
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
		next.context.clock.offset = 61 * 60_000;
		await next.context.runtime.sweep();
		expect((await other.ask("/api/connector/base-build")).status).toBe(200);
	}));

test("a push and a sweep for the same revision hand it to one build, whichever reads storage last", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		await context.storage.machines.baseAsked(context.lease, {
			repositoryId: "repo",
			os: "linux",
			image: IMAGE,
			repositoryOwner: "org",
			repositoryName: "repo",
			askedAt: new Date(),
		});
		// The push's read of the base's last build comes back after the sweep's.
		let read = context.storage.machines.baseRetryLeft.bind(context.storage.machines);
		let held: PromiseWithResolvers<void> | undefined = Promise.withResolvers<void>();
		let reading = Promise.withResolvers<void>();
		context.storage.machines.baseRetryLeft = async (...args) => {
			let late = held;
			held = undefined;
			if (late) {
				reading.resolve();
				await late.promise;
			}
			return await read(...args);
		};
		let late = held;
		let pushed = context.runtime.recordBasePush({ id: "repo", owner: "org", name: "repo" }, PUSH);
		await reading.promise;
		await context.runtime.sweep();
		let { ask } = await builder("vm-builder", crypto.randomUUID());
		let job = await (await ask("/api/connector/base-build")).json();
		late.resolve();
		expect(await pushed).toBe(1);
		// The build leaves no base: nothing follows it as though another push came.
		expect(
			(await ask("/api/connector/base-build/result", { lease: job.leaseId, failed: true })).status,
		)
			.toBe(204);
		let other = await builder("vm-builder-2", crypto.randomUUID());
		context.clock.offset += 15 * 60_000;
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
	}));

test("the daily pass builds a base a Planner asked for this week, and none asked for only before then", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		let { ask } = await builder("vm-builder", crypto.randomUUID());
		let day = 24 * 60 * 60_000;
		let asked = (repositoryId: string, daysAgo: number) =>
			context.storage.machines.baseAsked(context.lease, {
				repositoryId,
				os: "linux",
				image: IMAGE,
				repositoryOwner: "org",
				repositoryName: repositoryId,
				askedAt: new Date(Date.now() - daysAgo * day),
			});
		await asked("repo", 6);
		await asked("repo-2", 8);
		await context.runtime.sweep();
		let job = await (await ask("/api/connector/base-build")).json();
		expect(job.repository).toMatchObject({ id: "repo", owner: "org", name: "repo" });
		let other = await builder("vm-builder-2", crypto.randomUUID());
		expect((await other.ask("/api/connector/base-build")).status).toBe(204);
	}));

test("a builder's base is recorded once, as its own helper key signed it for what its lease builds, and the builder is spent", () =>
	withImds(async fixture => {
		let { context, written, builder, github } = await builderPool(fixture);
		let { machine, helper, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let job = await (await ask("/api/connector/base-build")).json();
		let report = (body: unknown) => ask("/api/connector/base-build/result", body);
		let ok = { setup: { ok: true }, ...PUBLISHED };
		// Another key's, another repository's or another base's attestation is refused.
		for (
			let refused of [
				attestation(snapshotSigningKey(), job),
				attestation(helper, job, { repository: "repo-2" }),
				attestation(helper, job, { baseId: crypto.randomUUID() }),
				attestation(helper, job, { environment: "2026.1101.0000" }),
				// The clean clone, said to have its setup done.
				attestation(helper, job, { position: 1 }),
				attestation(helper, job, { position: 3 }),
			]
		) {
			expect((await report({ lease: job.leaseId, attestation: refused, ...ok })).status).toBe(403);
		}
		// The prepared copy, said to have failed its setup.
		expect(
			(await report({
				lease: job.leaseId,
				attestation: attestation(helper, job),
				setup: { ok: false, step: 1, exitCode: 1 },
				...PUBLISHED,
			})).status,
		).toBe(403);
		// A content id that isn't the engine's, or more than it, before or after: refused for its form
		// alone, though a descriptor under that id, naming it, is in the store.
		let bases = `repo/_bases/${job.baseId}/bases`;
		for (
			let contentId of ["base-1", `${PUBLISHED.contentId}0`, `x${PUBLISHED.contentId}`]
		) {
			written.clear();
			publish(written, job, { baseId: contentId });
			written.set(
				`${bases}/${contentId}.json`,
				written.get(`${bases}/${PUBLISHED.contentId}.json`)!,
			);
			expect(
				(await report({
					lease: job.leaseId,
					attestation: attestation(helper, job),
					...ok,
					contentId,
				})).status,
				contentId,
			).toBe(400);
		}
		// Nor raw or compact SHA-256 with anything more than its 64 hex characters, though the
		// descriptor says the same.
		for (
			let wrong of [
				{ rawSha256: `${PUBLISHED.rawSha256}0` },
				{ compactSha256: `0${PUBLISHED.compactSha256}` },
			]
		) {
			written.clear();
			publish(written, job, wrong);
			expect(
				(await report({
					lease: job.leaseId,
					attestation: attestation(helper, job),
					...ok,
					...wrong,
				})).status,
				JSON.stringify(wrong),
			).toBe(400);
		}
		// Not before its files are in the store.
		written.clear();
		let signed = attestation(helper, job);
		expect((await report({ lease: job.leaseId, attestation: signed, ...ok })).status).toBe(409);
		publish(written, job);
		let recorded = await report({ lease: job.leaseId, attestation: signed, ...ok });
		expect(recorded.status).toBe(200);
		expect(await recorded.json()).toEqual({
			base: { id: job.baseId, kind: "blueprint", ...PUBLISHED },
		});
		expect(await context.storage.machines.currentBase("repo", "linux", IMAGE)).toMatchObject({
			id: job.baseId,
			builderLease: job.leaseId,
			kind: "blueprint",
			digest: "0f".repeat(32),
			...PUBLISHED,
			machineId: machine.id,
			keyId: helper.keyId,
		});
		// Its clone's credential is revoked with its builder.
		await Bun.sleep(10);
		expect(github.revoked).toContain(job.github.token);
		// Its builder is spent, and holds its lease no more.
		expect(context.runtime.runnerState(machine.id)).toMatchObject({
			vm: "spent",
			closeWhy: "built",
		});
		// The same report again is answered with what was recorded; another isn't.
		let again = await report({ lease: job.leaseId, attestation: signed, ...ok });
		expect([again.status, await again.json()]).toEqual([200, {
			base: { id: job.baseId, kind: "blueprint", ...PUBLISHED },
		}]);
		expect(
			(await report({
				lease: job.leaseId,
				attestation: signed,
				...ok,
				contentId: `base-${"f".repeat(32)}`,
			}))
				.status,
		).toBe(409);
		expect((await ask("/api/connector/base-build")).status).toBe(204);
		// A base current and fresh needs no build.
		expect(await context.runtime.requestBase(machine.id, context.documentId)).toMatchObject({
			base: { id: job.baseId },
			building: false,
		});
	}));

test("a builder's base keeps the guest base its helper signed, and the same report again must name the same one", () =>
	withImds(async fixture => {
		let { context, written, builder } = await builderPool(fixture);
		let { machine, helper, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let job = await (await ask("/api/connector/base-build")).json();
		let report = (attested: unknown) =>
			ask("/api/connector/base-build/result", {
				lease: job.leaseId,
				attestation: attested,
				setup: { ok: true },
				...PUBLISHED,
			});
		let guestBase = "ab".repeat(32);
		publish(written, job);
		let recorded = await report(attestation(helper, job, { guestBase }));
		expect(recorded.status).toBe(200);
		expect((await context.storage.machines.base(job.baseId))?.guestBase).toBe(guestBase);
		// Answered with what was recorded only when it names the same guest base; another, or none, isn't.
		let again = await report(attestation(helper, job, { guestBase }));
		expect([again.status, await again.json()]).toEqual([200, {
			base: { id: job.baseId, kind: "blueprint", ...PUBLISHED },
		}]);
		expect((await report(attestation(helper, job, { guestBase: "cd".repeat(32) }))).status).toBe(
			409,
		);
		expect((await report(attestation(helper, job))).status).toBe(409);
		expect((await context.storage.machines.base(job.baseId))?.guestBase).toBe(guestBase);
	}));

test("a report that another server slot's report of the same base beat, naming another guest base, isn't answered with it", () =>
	withImds(async fixture => {
		let { context, written, builder } = await builderPool(fixture);
		let { machine, helper, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let job = await (await ask("/api/connector/base-build")).json();
		publish(written, job);
		let machines = context.storage.machines;
		let record = machines.recordBase.bind(machines);
		// Another server slot's report records the lease's base, with its guest base, just before this one's.
		let raced = spyOn(machines, "recordBase").mockImplementationOnce(
			async (lease, base, now, token) => {
				expect(await record(lease, { ...base, guestBase: "ab".repeat(32) }, now, token)).toBe(
					"recorded",
				);
				return record(lease, base, now, token);
			},
		);
		let answer = await ask("/api/connector/base-build/result", {
			lease: job.leaseId,
			attestation: attestation(helper, job, { guestBase: "cd".repeat(32) }),
			setup: { ok: true },
			...PUBLISHED,
		});
		expect(raced).toHaveBeenCalledTimes(1);
		raced.mockRestore();
		// Storage found the other's base: it isn't this report's answer.
		expect(answer.status).toBe(409);
		expect((await machines.base(job.baseId))?.guestBase).toBe("ab".repeat(32));
	}));

test("a base is recorded only as the snapshot engine's descriptor in its prefix says: the reported id, from its image, the reported files, and what its lease builds", () =>
	withImds(async fixture => {
		let { context, written, builder } = await builderPool(fixture);
		let { machine, helper, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let job = await (await ask("/api/connector/base-build")).json();
		let body = {
			lease: job.leaseId,
			attestation: attestation(helper, job),
			setup: { ok: true },
			...PUBLISHED,
		};
		let report = (changes: Record<string, string> = {}) =>
			ask("/api/connector/base-build/result", { ...body, ...changes });
		let descriptor = `repo/_bases/${job.baseId}/bases/${PUBLISHED.contentId}.json`;
		for (
			let changes of [
				// Another image's raw SHA-256, of which the reported id isn't the engine's.
				{ rawSha256: "f".repeat(64) },
				{ imageFormat: "vhdx-ntfs" },
				{ baseId: `base-${"0".repeat(32)}` },
				{ compactSha256: "f".repeat(64) },
				{ compactKey: `data/sha256/14/${PUBLISHED.compactSha256}` },
				// Its compact image isn't the size it says.
				{ compactBytes: 65 },
				{ os: "win32" },
				{ repoUrl: "https://github.com/org/repo-2.git" },
				{ head: "d".repeat(40) },
				{ version: 2 },
			]
		) {
			written.clear();
			publish(written, job, changes);
			expect((await report()).status, JSON.stringify(changes)).toBe(403);
		}
		written.set(descriptor, "not the engine's");
		expect((await report()).status).toBe(403);
		// A report that isn't what was published.
		written.clear();
		publish(written, job);
		expect((await report({ rawSha256: "f".repeat(64) })).status).toBe(403);
		expect((await report({ compactSha256: "f".repeat(64) })).status).toBe(403);
		// Its compact image isn't there yet.
		written.delete(`repo/_bases/${job.baseId}/data/sha256/13/${PUBLISHED.compactSha256}`);
		expect((await report()).status).toBe(409);
		expect(await context.storage.machines.base(job.baseId)).toBeUndefined();
		expect(context.runtime.runnerState(machine.id)).toMatchObject({ vm: "open" });
		publish(written, job);
		expect((await report()).status).toBe(200);
		expect(await context.storage.machines.base(job.baseId)).toMatchObject({
			digest: "0f".repeat(32),
			...PUBLISHED,
		});
	}));

test("a builder's clone token is minted for the repository its lease recorded, by GitHub's number for it, and none once its name belongs to another repository", () =>
	withImds(async fixture => {
		let { context, builder, github } = await builderPool(fixture);
		let writes: unknown[] = [];
		let write = github.app.writeToken;
		github.app.writeToken = async (installation, repository, permissions) => {
			writes.push({ installation, repository, permissions });
			return await write(installation, repository, permissions);
		};
		let numbered: string[] = [];
		github.app.repositoryNumber = async (_installation, owner, name, nodeId) => {
			numbered.push(`${owner}/${name} ${nodeId}`);
			return 4321;
		};
		let { machine, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let job = await (await ask("/api/connector/base-build")).json();
		expect(numbered).toEqual(["org/repo repo"]);
		expect(writes).toEqual([{
			installation: "7",
			repository: 4321,
			permissions: { contents: "read", metadata: "read" },
		}]);
		expect(job.github.token).toBe(`ghs_${github.minted.length}`);

		// Another pool, whose GitHub now gives org/repo's name to another repository.
		let other = await builderPool(fixture);
		let minted: unknown[] = [];
		other.github.app.writeToken = async (...args) => {
			minted.push(args);
			throw new Error("not minted");
		};
		other.github.app.repositoryNumber = async () => undefined;
		let moved = await other.builder("vm-builder-2", crypto.randomUUID());
		await other.context.runtime.requestBase(moved.machine.id, other.context.documentId);
		let refused = await moved.ask("/api/connector/base-build");
		expect((await refused.json()).error).toBe("repository-forbidden");
		expect(minted).toEqual([]);
	}));

test("a builder's failure report ends nothing once its machine's token is replaced as Chopin accepts it", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		let { machine, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let job = await (await ask("/api/connector/base-build")).json();
		let end = context.storage.machines.endBuilder.bind(context.storage.machines);
		context.storage.machines.endBuilder = async (...args) => {
			// Another process replaces the machine's token just as the report is accepted.
			let replacement = new Uint8Array(32).fill(9);
			await context.storage.machines.issueToken(machine.id, { tokenHash: machine.tokenHash }, {
				hash: replacement,
				issuedAt: new Date(),
			});
			expect(
				await context.storage.machines.replaceToken(machine.id, {
					tokenHash: machine.tokenHash,
					pendingHash: replacement,
					issuedAfter: new Date(0),
				}),
			).toBe(true);
			return await end(...args);
		};
		let answer = await ask("/api/connector/base-build/result", {
			lease: job.leaseId,
			failed: true,
		});
		expect(answer.status).not.toBe(204);
		expect(context.runtime.runnerState(machine.id)).toMatchObject({ vm: "open" });
		expect((await context.storage.machines.get(machine.id))?.spentAt).toBeUndefined();
	}));

test("a builder's job isn't handed out if its lease ends as Chopin reads it a last time", () =>
	withImds(async fixture => {
		let { context, builder, github } = await builderPool(fixture);
		let { machine, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let holds = context.storage.machines.builderHolds.bind(context.storage.machines);
		context.storage.machines.builderHolds = async (id, tokenHash, now) => {
			let open = await holds(id, tokenHash, now);
			// Its lease's end comes as storage answers: it says 2 ms are left, and the answer is late.
			await Bun.sleep(10);
			return open === undefined ? undefined : 2;
		};
		let answer = await ask("/api/connector/base-build");
		expect(answer.status).toBe(409);
		expect(await answer.json()).not.toHaveProperty("store");
		// The clone token it was minted is given back.
		await Bun.sleep(10);
		expect(github.revoked).toContain(`ghs_${github.minted.length}`);
	}));

test("a base built without its setup is a plain clone, and each document that waited is told once", () =>
	withImds(async fixture => {
		let notices: Array<[string, string]> = [];
		let { context, written, builder } = await builderPool(fixture, { notices });
		let { machine, helper, ask } = await builder("vm-builder", crypto.randomUUID());
		let second = await context.document();
		await context.runtime.requestBase(machine.id, context.documentId);
		await context.runtime.requestBase(machine.id, second);
		let job = await (await ask("/api/connector/base-build")).json();
		publish(written, job);
		let failedSetup = { ok: false, step: 2, exitCode: 1 };
		let clean = attestation(helper, job, { position: 1 });
		// A step is a number: never words from the machine, which would reach people's Chat.
		for (let step of ["npm ci", 0, 101, 1.5]) {
			expect(
				(await ask("/api/connector/base-build/result", {
					lease: job.leaseId,
					attestation: clean,
					setup: { ...failedSetup, step },
					...PUBLISHED,
				})).status,
				String(step),
			).toBe(400);
		}
		let answer = await ask("/api/connector/base-build/result", {
			lease: job.leaseId,
			attestation: clean,
			setup: failedSetup,
			...PUBLISHED,
		});
		expect(await answer.json()).toEqual({
			base: { id: job.baseId, kind: "clone-only", ...PUBLISHED },
		});
		let line = "Chopin couldn't prepare this repository: step 2 of its setup failed (exit 1). "
			+ "New sessions start from a plain clone of the repository until its setup is fixed.";
		expect(notices).toEqual([[context.documentId, line], [second, line]]);
	}));

test("a setup that doesn't finish in time leaves a plain clone, and its documents are told so", () =>
	withImds(async fixture => {
		let notices: Array<[string, string]> = [];
		let { context, written, builder } = await builderPool(fixture, { notices });
		let { machine, helper, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let job = await (await ask("/api/connector/base-build")).json();
		publish(written, job);
		let answer = await ask("/api/connector/base-build/result", {
			lease: job.leaseId,
			attestation: attestation(helper, job, { position: 1 }),
			setup: { ok: false, timedOut: true },
			...PUBLISHED,
		});
		expect((await answer.json()).base.kind).toBe("clone-only");
		expect(notices).toEqual([[
			context.documentId,
			"Chopin couldn't prepare this repository: its setup didn't finish in time. New sessions "
			+ "start from a plain clone of the repository until its setup is fixed.",
		]]);
	}));

test("a setup that couldn't be used, as a blueprint that isn't valid, leaves a plain clone, and its documents are told why in Chopin's words", () =>
	withImds(async fixture => {
		let notices: Array<[string, string]> = [];
		let { context, written, builder } = await builderPool(fixture, { notices });
		let { machine, helper, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let job = await (await ask("/api/connector/base-build")).json();
		publish(written, job);
		let clean = attestation(helper, job, { position: 1 });
		// Why is one of Chopin's own: never words from the machine.
		for (let unusable of ["blueprint.yaml line 169", true, ""]) {
			expect(
				(await ask("/api/connector/base-build/result", {
					lease: job.leaseId,
					attestation: clean,
					setup: { ok: false, unusable },
					...PUBLISHED,
				})).status,
				String(unusable),
			).toBe(400);
		}
		let answer = await ask("/api/connector/base-build/result", {
			lease: job.leaseId,
			attestation: clean,
			setup: { ok: false, unusable: "invalid" },
			...PUBLISHED,
		});
		let answered = await answer.json();
		expect(answered, JSON.stringify(answered)).toHaveProperty("base");
		expect(answered.base.kind).toBe("clone-only");
		expect(notices).toEqual([[
			context.documentId,
			"Chopin couldn't prepare this repository: its setup file, .atomic/blueprint.yaml, isn't "
			+ "valid. New sessions start from a plain clone of the repository until its setup is fixed.",
		]]);
	}));

test("a base builders on two pool VMs found too large to check isn't built again at that commit and image, and each document that waited is told why", () =>
	withImds(async fixture => {
		let notices: Array<[string, string]> = [];
		let { context, builder } = await builderPool(fixture, { notices });
		let line = "Chopin couldn't build this repository's base at commit ccccccc: the machine "
			+ "image's helper found it too large to check. New sessions start from a plain clone of the "
			+ "repository until its default branch moves to another commit or the machine image changes. "
			+ "The log of the machine that built it has the size and the limit.";
		// Each builder is a pool VM of its own, used once.
		let first = await builder("vm-builder", crypto.randomUUID());
		let second = await builder("vm-builder-2", crypto.randomUUID());
		let third = await builder("vm-builder-3", crypto.randomUUID());
		let fourth = await builder("vm-builder-4", crypto.randomUUID());
		let fifth = await builder("vm-builder-5", crypto.randomUUID());
		let other = await builder("vm-builder-6", crypto.randomUUID(), "2026.1206.0900");
		await context.runtime.requestBase(first.machine.id, context.documentId);
		let job = await (await first.ask("/api/connector/base-build")).json();
		expect(job.commit).toBe("c".repeat(40));
		// A reason is one of Chopin's own: never words from the machine.
		expect(
			(await first.ask("/api/connector/base-build/result", {
				lease: job.leaseId,
				failed: true,
				reason: "the image is 9 GiB",
			})).status,
		).toBe(400);
		let tooLarge = { failed: true, reason: "too-large" };
		expect(
			(await first.ask("/api/connector/base-build/result", { lease: job.leaseId, ...tooLarge }))
				.status,
		).toBe(204);
		// One VM's word is retried, as any build that left no base is, an hour on, and tells no one.
		expect(notices).toEqual([]);
		context.clock.offset += 60 * 60_000;
		let waiting = await context.document();
		await context.runtime.requestBase(second.machine.id, waiting);
		let retried = await (await second.ask("/api/connector/base-build")).json();
		expect(retried.commit).toBe("c".repeat(40));
		// A second VM's says so too: it is final, and the document that waited is told why.
		expect(
			(await second.ask("/api/connector/base-build/result", {
				lease: retried.leaseId,
				...tooLarge,
			}))
				.status,
		).toBe(204);
		expect(notices).toEqual([[waiting, line]]);
		// An hour on, the first document's Planner asks again: the head is the same commit, so no
		// builder is leased for it, and that document is told.
		context.clock.offset += 60 * 60_000;
		await context.runtime.requestBase(third.machine.id, context.documentId);
		expect((await third.ask("/api/connector/base-build")).status).toBe(204);
		expect(context.runtime.runnerState(third.machine.id)).toMatchObject({ vm: "spare" });
		expect(notices).toEqual([[waiting, line], [context.documentId, line]]);
		// A push back to that commit is built as far as it can be: no builder, and it is wanted no more.
		let repository = { id: "repo", owner: "org", name: "repo" };
		expect(await context.runtime.recordBasePush(repository, PUSH)).toBe(1);
		let wanted = async () =>
			(await context.storage.machines.wantedBases(new Date())).filter(value =>
				value.repositoryId === "repo" && value.image === IMAGE
			);
		expect(await wanted()).toHaveLength(1);
		context.clock.offset += 15 * 60_000;
		expect((await fourth.ask("/api/connector/base-build")).status).toBe(204);
		for (let tries = 0; (await wanted()).length && tries < 100; tries++) await Bun.sleep(5);
		expect(await wanted()).toEqual([]);
		// Another pool image builds that commit again.
		await context.runtime.requestBase(other.machine.id, waiting);
		let rebuilt = await other.ask("/api/connector/base-build");
		expect(rebuilt.status).toBe(200);
		expect((await rebuilt.json()).commit).toBe("c".repeat(40));
		// Once the default branch moves on, the first image builds the new commit.
		context.clock.offset += 60 * 60_000;
		context.auth.github.branchHead = async () => "d".repeat(40);
		await context.runtime.requestBase(fifth.machine.id, waiting);
		let moved = await fifth.ask("/api/connector/base-build");
		expect(moved.status).toBe(200);
		expect((await moved.json()).commit).toBe("d".repeat(40));
	}));

test("a base too large to check tells each document at most once per commit and pool image, retries a failed notice, and keeps one notice id across restarts", () =>
	withImds(async fixture => {
		let notices: Array<[string, string]> = [];
		let noticeIds: Array<[string, string, string | undefined]> = [];
		let storage = new MemoryStorage();
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		let { context, builder } = await builderPool(fixture, {
			shared: { storage, lease },
			notices,
			noticeIds,
		});
		let tooLarge = { failed: true, reason: "too-large" };
		let lineC = "Chopin couldn't build this repository's base at commit ccccccc: the machine "
			+ "image's helper found it too large to check. New sessions start from a plain clone of the "
			+ "repository until its default branch moves to another commit or the machine image changes. "
			+ "The log of the machine that built it has the size and the limit.";
		let lineD = "Chopin couldn't build this repository's base at commit ddddddd: the machine "
			+ "image's helper found it too large to check. New sessions start from a plain clone of the "
			+ "repository until its default branch moves to another commit or the machine image changes. "
			+ "The log of the machine that built it has the size and the limit.";
		let otherImage = "2026.1206.0900";
		let first = await builder("vm-once-1", crypto.randomUUID());
		let second = await builder("vm-once-2", crypto.randomUUID());
		let third = await builder("vm-once-3", crypto.randomUUID());
		let fourth = await builder("vm-once-4", crypto.randomUUID());
		let fifth = await builder("vm-once-5", crypto.randomUUID());
		let sixth = await builder("vm-once-6", crypto.randomUUID());
		let otherA = await builder("vm-once-other-1", crypto.randomUUID(), otherImage);
		let otherB = await builder("vm-once-other-2", crypto.randomUUID(), otherImage);
		let otherC = await builder("vm-once-other-3", crypto.randomUUID(), otherImage);
		let docA = context.documentId;
		let docB = await context.document();

		// Two distinct VMs refuse commit c on IMAGE; docA waits on VM 2 and is told once.
		await context.runtime.requestBase(first.machine.id, docA);
		let job1 = await (await first.ask("/api/connector/base-build")).json();
		expect(
			(await first.ask("/api/connector/base-build/result", { lease: job1.leaseId, ...tooLarge }))
				.status,
		).toBe(204);
		expect(notices).toEqual([]);
		context.clock.offset += 60 * 60_000;
		await context.runtime.requestBase(second.machine.id, docA);
		let job2 = await (await second.ask("/api/connector/base-build")).json();
		expect(
			(await second.ask("/api/connector/base-build/result", { lease: job2.leaseId, ...tooLarge }))
				.status,
		).toBe(204);
		expect(notices).toEqual([[docA, lineC]]);
		let idDocAImage1C = noticeIds[0]![2];
		expect(idDocAImage1C).toStartWith(`base-too-large:${docA}:`);

		// An hour on, docA asks again: still refused, no builder leased, and docA is NOT told again.
		context.clock.offset += 60 * 60_000;
		await context.runtime.requestBase(third.machine.id, docA);
		expect((await third.ask("/api/connector/base-build")).status).toBe(204);
		expect(notices).toEqual([[docA, lineC]]);

		// An hour on, docB asks for the first time: docB IS told once, then not a second time an hour later.
		context.clock.offset += 60 * 60_000;
		await context.runtime.requestBase(third.machine.id, docB);
		expect((await third.ask("/api/connector/base-build")).status).toBe(204);
		expect(notices).toEqual([[docA, lineC], [docB, lineC]]);
		context.clock.offset += 60 * 60_000;
		await context.runtime.requestBase(third.machine.id, docB);
		expect((await third.ask("/api/connector/base-build")).status).toBe(204);
		expect(notices).toEqual([[docA, lineC], [docB, lineC]]);

		// A new pool image refusing the same commit tells docA once (different notice id), then not again.
		await context.runtime.requestBase(otherA.machine.id, docA);
		let oj1 = await (await otherA.ask("/api/connector/base-build")).json();
		expect(
			(await otherA.ask("/api/connector/base-build/result", { lease: oj1.leaseId, ...tooLarge }))
				.status,
		).toBe(204);
		context.clock.offset += 60 * 60_000;
		await context.runtime.requestBase(otherB.machine.id, docA);
		let oj2 = await (await otherB.ask("/api/connector/base-build")).json();
		expect(
			(await otherB.ask("/api/connector/base-build/result", { lease: oj2.leaseId, ...tooLarge }))
				.status,
		).toBe(204);
		expect(notices).toEqual([[docA, lineC], [docB, lineC], [docA, lineC]]);
		let idDocAImage2C = noticeIds[2]![2];
		expect(idDocAImage2C).toStartWith(`base-too-large:${docA}:`);
		expect(idDocAImage2C).not.toBe(idDocAImage1C);
		context.clock.offset += 60 * 60_000;
		await context.runtime.requestBase(otherC.machine.id, docA);
		expect((await otherC.ask("/api/connector/base-build")).status).toBe(204);
		expect(notices).toHaveLength(3);

		// Once the default branch moves to commit d and two VMs refuse d, docA is told once for d.
		context.clock.offset += 60 * 60_000;
		context.auth.github.branchHead = async () => "d".repeat(40);
		await context.runtime.requestBase(fourth.machine.id, docA);
		let dj1 = await (await fourth.ask("/api/connector/base-build")).json();
		expect(
			(await fourth.ask("/api/connector/base-build/result", { lease: dj1.leaseId, ...tooLarge }))
				.status,
		).toBe(204);
		context.clock.offset += 60 * 60_000;
		await context.runtime.requestBase(fifth.machine.id, docA);
		let dj2 = await (await fifth.ask("/api/connector/base-build")).json();
		expect(
			(await fifth.ask("/api/connector/base-build/result", { lease: dj2.leaseId, ...tooLarge }))
				.status,
		).toBe(204);
		expect(notices).toEqual([[docA, lineC], [docB, lineC], [docA, lineC], [docA, lineD]]);
		expect(noticeIds[3]![2]).not.toBe(idDocAImage1C);
		context.clock.offset += 60 * 60_000;
		await context.runtime.requestBase(sixth.machine.id, docA);
		expect((await sixth.ask("/api/connector/base-build")).status).toBe(204);
		expect(notices).toHaveLength(4);

		// Across a server restart on the same storage, the notice id for (docA, IMAGE, commit c) matches
		// so persisted Chat.noticeOnce posts no duplicate, and a failed notice post is retried next hour.
		let postAttempts = 0;
		let restartedNotices: Array<[string, string, string | undefined]> = [];
		let restarted = await builderPool(fixture, {
			shared: { storage, lease },
			plannerNotice: async (document, text, id) => {
				postAttempts++;
				if (postAttempts === 1) return false;
				if (postAttempts === 2) throw new Error("temporary chat store failure");
				restartedNotices.push([document, text, id]);
				return true;
			},
		});
		let afterRestart = await restarted.builder("vm-once-restart", crypto.randomUUID());
		// The restarted process's clock reads what the first's did: the memory store keeps no clock of
		// its own, so its times are those its one process gives it.
		restarted.context.clock.offset = context.clock.offset;
		await restarted.context.runtime.requestBase(afterRestart.machine.id, docA);
		expect((await afterRestart.ask("/api/connector/base-build")).status).toBe(204);
		expect(postAttempts).toBe(1);
		expect(restartedNotices).toEqual([]);
		// Because the first post failed (returned false), the next hour retries; a rejection also retries.
		restarted.context.clock.offset += 60 * 60_000;
		await restarted.context.runtime.requestBase(afterRestart.machine.id, docA);
		expect((await afterRestart.ask("/api/connector/base-build")).status).toBe(204);
		expect(postAttempts).toBe(2);
		expect(restartedNotices).toEqual([]);
		restarted.context.clock.offset += 60 * 60_000;
		await restarted.context.runtime.requestBase(afterRestart.machine.id, docA);
		expect((await afterRestart.ask("/api/connector/base-build")).status).toBe(204);
		expect(postAttempts).toBe(3);
		expect(restartedNotices).toEqual([[docA, lineC, idDocAImage1C]]);
		// Once posted, asking again an hour later doesn't even invoke plannerNotice.
		restarted.context.clock.offset += 60 * 60_000;
		await restarted.context.runtime.requestBase(afterRestart.machine.id, docA);
		expect((await afterRestart.ask("/api/connector/base-build")).status).toBe(204);
		expect(postAttempts).toBe(3);
	}));

test("a base build of a repository the App can't read takes no builder, and isn't asked for again within the hour", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		let { machine, ask } = await builder("vm-builder", crypto.randomUUID());
		// The App is installed on org/repo alone.
		let unread = await context.document("elsewhere");
		expect(await context.runtime.requestBase(machine.id, unread)).toEqual({ building: true });
		expect((await ask("/api/connector/base-build")).status).toBe(204);
		expect(context.runtime.runnerState(machine.id)).toMatchObject({ vm: "spare" });
		expect(await context.runtime.requestBase(machine.id, unread)).toEqual({ building: false });
	}));

test("a builder whose lease ends before it reports is let go, its build left no base, and its late report is refused", () =>
	withImds(async fixture => {
		let { context, written, builder } = await builderPool(fixture);
		let { machine, helper, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let job = await (await ask("/api/connector/base-build")).json();
		publish(written, job);
		let report = {
			lease: job.leaseId,
			attestation: attestation(helper, job),
			setup: { ok: true },
			...PUBLISHED,
		};
		// Past its lease's end, before anything ticks: no credential and no base.
		context.clock.offset = Date.parse(job.expiresAt) - Date.now() + 1;
		expect((await ask("/api/connector/base-build")).status).toBe(204);
		expect((await ask("/api/connector/base-build/result", report)).status).toBe(409);
		// The next settle lets the builder go.
		await send(context, "GET", "/api/pool/demand", { cookie: context.alice.cookie });
		expect(context.runtime.runnerState(machine.id)).toMatchObject({
			vm: "spent",
			closeWhy: "max-life",
		});
		expect((await ask("/api/connector/base-build/result", report)).status).toBe(409);
		expect(await context.storage.machines.currentBase("repo", "linux", IMAGE)).toBeUndefined();
		// Its build left no base: another isn't asked for within the hour.
		expect(await context.runtime.requestBase(machine.id, context.documentId)).toEqual({
			building: false,
		});
	}));

test("a builder's first credential isn't handed out if its base was recorded while Azure answered", () =>
	withImds(async fixture => {
		let asked = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		let { context, written, builder } = await builderPool(fixture, {
			keys: { asked: () => asked.resolve(), gate: gate.promise },
		});
		let { machine, helper, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		// Leased, its job waits on Azure for its credential; meanwhile its base is reported.
		let claim = ask("/api/connector/base-build");
		await asked.promise;
		let leased = (await context.storage.machines.get(machine.id))!.builder!;
		let lease = (await context.storage.machines.builderLease(leased.id))!;
		publish(written, lease);
		let job = {
			baseId: lease.baseId,
			repository: { id: lease.repositoryId },
			os: lease.os,
			image: lease.image,
		};
		let reported = ask("/api/connector/base-build/result", {
			lease: lease.id,
			attestation: attestation(helper, job),
			setup: { ok: true },
			...PUBLISHED,
		});
		expect((await reported).status).toBe(200);
		gate.resolve();
		let answer = await claim;
		expect(answer.status).toBe(409);
		expect(await answer.json()).not.toHaveProperty("store");
	}));

test("a builder's credential isn't handed out again once another server recorded its base", () =>
	withImds(async fixture => {
		let storage = new MemoryStorage();
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		let a = await builderPool(fixture, { shared: { storage, lease } });
		let { machine, token, helper, ask } = await a.builder("vm-builder", crypto.randomUUID());
		await a.context.runtime.requestBase(machine.id, a.context.documentId);
		let job = await (await ask("/api/connector/base-build")).json();
		// Another server reads the builder back before the base is recorded.
		let b = await builderPool(fixture, { shared: { storage, lease } });
		await b.context.runtime.runnersRead();
		publish(a.written, job);
		expect(
			(await ask("/api/connector/base-build/result", {
				lease: job.leaseId,
				attestation: attestation(helper, job),
				setup: { ok: true },
				...PUBLISHED,
			})).status,
		).toBe(200);
		// That server still counts the builder as building, but hands it nothing more.
		expect(b.context.runtime.runnerState(machine.id)).toMatchObject({ vm: "open" });
		let again = await b.context.request("/api/connector/base-build", {}, undefined, token);
		expect(again.status).toBe(204);
		expect(await again.text()).toBe("");
	}));

test("a builder whose build couldn't start leaves no base, closes as a start that failed, and its build waits an hour", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		let { machine, ask } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let job = await (await ask("/api/connector/base-build")).json();
		expect(
			(await ask("/api/connector/base-build/result", { lease: job.leaseId, failed: true })).status,
		)
			.toBe(204);
		expect(context.runtime.runnerState(machine.id)).toMatchObject({
			vm: "spent",
			closeWhy: "start-deadline",
		});
		expect(await context.storage.machines.currentBase("repo", "linux", IMAGE)).toBeUndefined();
		expect(await context.runtime.requestBase(machine.id, context.documentId)).toEqual({
			building: false,
		});
	}));

test("base builds are off without snapshot images, and for a pool machine with no helper key", async () => {
	let context = await setup(undefined, { snapshotStore: fakeSnapshotStore() });
	expect(await (await context.request("/api/connector/version")).json()).not.toHaveProperty(
		"baseBuilds",
	);
	let { machineToken } = await context.pairPool();
	let ask = (path: string, body: unknown) => context.request(path, body, undefined, machineToken);
	expect((await ask("/api/connector/base-build", {})).status).toBe(404);
	expect(
		(await ask("/api/connector/base-build/result", { lease: crypto.randomUUID(), failed: true }))
			.status,
	).toBe(404);
	expect(await context.runtime.requestBase("machine", context.documentId)).toBeUndefined();
	await withImds(async () => {
		let keys = await snapshotPairing();
		let keyed = await setup(undefined, { ...keys.config, snapshotStore: fakeSnapshotStore() });
		let { machineToken: keyless } = await keyed.pairPool();
		let connectWithImage = await keyed.request(
			"/api/connector/connections",
			{ label: "linux-no-helper", checkouts: [] },
			undefined,
			keyless,
			{ ...CURRENT, [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,image:v1,size:8" },
		);
		expect(connectWithImage.status).toBe(200);
		expect((await keyed.request("/api/connector/base-build", {}, undefined, keyless)).status)
			.toBe(403);
		let snapshotStatus = await keyed.request(
			"/api/connector/snapshot-store/status",
			{ planner: crypto.randomUUID(), state: "ready" },
			undefined,
			keyless,
		);
		expect(snapshotStatus.status).toBe(409);
		expect(await snapshotStatus.json()).toMatchObject({ error: "run-unknown" });
		expect(
			(await keyed.request(
				"/api/connector/register-key-challenges",
				{ publicKey: snapshotSigningKey().publicKey },
				undefined,
				keyless,
			)).status,
		).toBe(403);
	});
});

test("a pool machine that names no pool image while bases are built is logged once, with the label it needs and where to add it", () =>
	withImds(async fixture => {
		let { context, builder, close } = await builderPool(fixture);
		let logged = spyOn(console, "error").mockImplementation(() => {});
		try {
			let { machine, token } = await builder("vm-plain", crypto.randomUUID(), null);
			await builder("vm-imaged", crypto.randomUUID());
			// It connects again, and its Planner asks for a base: nothing more is logged.
			let again = await context.request(
				"/api/connector/connections",
				{ label: "vm-plain", checkouts: [] },
				undefined,
				token,
				{ ...CURRENT, [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
			);
			expect(again.status).toBe(200);
			expect(await context.runtime.requestBase(machine.id, context.documentId)).toBeUndefined();
			let said = logged.mock.calls.map(call => String(call[0])).filter(line =>
				line.includes("image:")
			);
			expect(said).toEqual([
				`chopin: pool machine vm-plain (${machine.id}) reports no \`image:\` label, so it builds no `
				+ "repository base and its Planners start from a plain clone. Add "
				+ "`--capability image:VERSION` to the `chopin init` that builds its pool image, where "
				+ "VERSION is the image's version.",
			]);
			// One that names two images is told to keep its own and drop the other.
			let { machine: twice } = await builder("vm-twice", crypto.randomUUID(), `${IMAGE},image:old`);
			expect(logged.mock.calls.map(call => String(call[0])).at(-1)).toBe(
				`chopin: pool machine vm-twice (${twice.id}) reports 2 \`image:\` labels, so it builds no `
					+ "repository base and its Planners start from a plain clone. Keep only its pool "
					+ "image's own label, `--capability image:VERSION` in the `chopin init` that builds the "
					+ "image, where VERSION is the image's version, and remove the others.",
			);
		} finally {
			logged.mockRestore();
			await close();
		}
	}));

test("a base build waiting for a builder asks the scaler for one only while a machine of its image is in the pool", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		// A machine of the image, but made at another size: it can't build, though it asks for a base.
		let odd = await builder("vm-odd", crypto.randomUUID(), IMAGE, 4);
		expect(await context.runtime.requestBase(odd.machine.id, context.documentId)).toEqual({
			building: true,
		});
		let demand = async () =>
			(await (await send(context, "GET", "/api/pool/demand", { cookie: context.alice.cookie }))
				.json()).unplaceable;
		expect(await demand()).toEqual([
			expect.objectContaining({ count: 1, needs: expect.arrayContaining(["os:linux"]) }),
		]);
		// Once no machine of that image is left in the pool, it asks the scaler for none.
		expect(
			(await send(context, "POST", `/api/pool/machines/${odd.machine.id}/revoke`, {
				cookie: context.alice.cookie,
				body: {},
			})).status,
		).toBe(200);
		expect(await demand()).toEqual([]);
	}));

test("a builder whose machine is lost leaves its build to the next builder at once", () =>
	withImds(async fixture => {
		let { context, builder } = await builderPool(fixture);
		let first = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(first.machine.id, context.documentId);
		let job = await (await first.ask("/api/connector/base-build")).json();
		let revoked = await send(context, "POST", `/api/pool/machines/${first.machine.id}/revoke`, {
			cookie: context.alice.cookie,
			body: {},
		});
		expect(revoked.status).toBe(200);
		await send(context, "GET", "/api/pool/demand", { cookie: context.alice.cookie });
		expect(context.runtime.runnerState(first.machine.id)).toMatchObject({ closeWhy: "gone" });
		// Lost, not failed: the build isn't held back an hour, and the next spare takes it.
		let second = await builder("vm-builder-2", crypto.randomUUID());
		let again = await second.ask("/api/connector/base-build");
		expect(again.status).toBe(200);
		expect((await again.json()).leaseId).not.toBe(job.leaseId);
	}));

test("a builder read back after a restart is still a builder, holding its lease", () =>
	withImds(async fixture => {
		let storage = new MemoryStorage();
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		let { context, builder } = await builderPool(fixture, { shared: { storage, lease } });
		let { machine, token } = await builder("vm-builder", crypto.randomUUID());
		await context.runtime.requestBase(machine.id, context.documentId);
		let job = await (await context.request("/api/connector/base-build", {}, undefined, token))
			.json();
		let restarted = await builderPool(fixture, { shared: { storage, lease } });
		await restarted.context.runtime.runnersRead();
		expect(restarted.context.runtime.runnerState(machine.id)).toMatchObject({
			vm: "open",
			builder: { id: job.leaseId },
			planner: "none",
		});
		// It isn't a spare, so nothing else is built there, and the build it holds isn't asked again:
		// another spare of the same image finds nothing to build.
		expect(await restarted.context.runtime.requestBase(machine.id, context.documentId)).toEqual({
			building: true,
		});
		let spare = await restarted.builder("vm-spare", crypto.randomUUID());
		expect((await spare.ask("/api/connector/base-build")).status).toBe(204);
		expect(
			await restarted.context.runtime.machineMay(
				machine.id,
				"planner-credential",
				context.documentId,
			),
		)
			.toBe(false);
	}));

/**
 * Two servers on one PostgreSQL database: the first leases a builder for a fresh pool image's base
 * and hands it its job, then `between` runs, and the second, whose clock runs `offsetMs` from the
 * first's, reads the runners back.
 */
async function builderRestart(
	fixture: ReturnType<typeof imdsFixture>,
	offsetMs: number,
	between: (sql: SQL, job: { leaseId: string }) => Promise<void>,
	then: (world: {
		b: Awaited<ReturnType<typeof builderPool>>;
		first: Awaited<ReturnType<Awaited<ReturnType<typeof builderPool>>["builder"]>>;
		job: Record<string, unknown> & { leaseId: string };
		document: string;
		image: string;
		cores: number;
		sql: SQL;
	}) => Promise<void>,
	before?: (storage: PostgresStorage) => void,
) {
	let aStorage = new PostgresStorage(process.env.TEST_DATABASE_URL!);
	let bStorage = new PostgresStorage(process.env.TEST_DATABASE_URL!);
	let sql = new SQL(process.env.TEST_DATABASE_URL!);
	try {
		await aStorage.migrate();
		let lease = await aStorage.leases.acquire("writer", crypto.randomUUID(), 60_000);
		expect(lease).toBeDefined();
		let cores = (await aStorage.pool.sizes()).linux.cores;
		let pools: Array<Awaited<ReturnType<typeof builderPool>>> = [];
		try {
			let a = await builderPool(fixture, { shared: { storage: aStorage, lease } });
			pools.push(a);
			// A pool image of its own, so no base or build other tests stored is its.
			let image = `image-${crypto.randomUUID()}`;
			let first = await a.builder(crypto.randomUUID(), crypto.randomUUID(), image, cores);
			let document = await a.context.document("repo");
			await a.context.runtime.requestBase(first.machine.id, document);
			before?.(aStorage);
			let job = await (await first.ask("/api/connector/base-build")).json();
			await between(sql, job);
			let b = await builderPool(fixture, { shared: { storage: bStorage, lease } });
			pools.push(b);
			b.context.clock.offset = offsetMs;
			await b.context.runtime.runnersRead();
			await then({ b, first, job, document, image, cores, sql });
		} finally {
			for (let pool of pools) await pool.close();
			if (lease) await aStorage.leases.release(lease);
		}
	} finally {
		await sql.close();
		await Promise.all([aStorage.close(), bStorage.close()]);
	}
}

test.skipIf(!process.env.TEST_DATABASE_URL)(
	"a builder read back by a server whose clock runs two hours ahead keeps its lease's time left, and finishes its build",
	() =>
		withImds(fixture =>
			builderRestart(fixture, 2 * 60 * 60_000, async () => {}, async ({ b, first, job }) => {
				await send(b.context, "GET", "/api/pool/demand", { cookie: b.context.alice.cookie });
				expect(b.context.runtime.runnerState(first.machine.id)).toMatchObject({
					vm: "open",
					builder: { id: job.leaseId },
				});
				let ask = (path: string, body: unknown = {}) =>
					b.context.request(path, body, undefined, first.token);
				// Its job, asked again of the new server, keeps nearly its whole hour.
				let again = await (await ask("/api/connector/base-build")).json();
				expect(again.expiresInMs).toBeGreaterThan(59 * 60_000);
				publish(b.written, job as never, {}, "repo");
				let reported = await ask("/api/connector/base-build/result", {
					lease: job.leaseId,
					attestation: attestation(first.helper, job as never),
					setup: { ok: true },
					...PUBLISHED,
				});
				expect(reported.status).toBe(200);
				await send(b.context, "GET", "/api/pool/demand", { cookie: b.context.alice.cookie });
				expect(b.context.runtime.runnerState(first.machine.id)).toMatchObject({
					closeWhy: "built",
				});
			})
		),
);

test.skipIf(!process.env.TEST_DATABASE_URL)(
	"a server whose clock jumps two hours while a builder runs asks the database before letting it go, and keeps it",
	() =>
		withImds(fixture =>
			builderRestart(fixture, 0, async () => {}, async ({ b, first, job, image, cores, sql }) => {
				// Its machine connects to the new server, as its connector does after a restart.
				let connected = await b.context.request(
					"/api/connector/connections",
					{ label: "vm-builder", checkouts: [] },
					undefined,
					first.token,
					{
						...CURRENT,
						[CONNECTOR_CAPABILITIES_HEADER]: `os:linux,arch:x64,size:${cores},image:${image}`,
					},
				);
				expect(connected.status).toBe(200);
				await send(b.context, "GET", "/api/pool/demand", { cookie: b.context.alice.cookie });
				expect(b.context.runtime.runnerState(first.machine.id)).toMatchObject({ vm: "open" });
				// This server's clock steps two hours on; the database's doesn't.
				b.context.clock.offset = 2 * 60 * 60_000;
				await send(b.context, "GET", "/api/pool/demand", { cookie: b.context.alice.cookie });
				await send(b.context, "GET", "/api/pool/demand", { cookie: b.context.alice.cookie });
				expect(b.context.runtime.runnerState(first.machine.id)).toMatchObject({
					vm: "open",
					builder: { id: job.leaseId },
				});
				// Once the database says its lease ended, the next settle lets it go.
				await sql`
					UPDATE builder_leases
					SET leased_at = clock_timestamp() - interval '1 hour',
						expires_at = clock_timestamp() - interval '1 second'
					WHERE id = ${job.leaseId}
				`;
				b.context.clock.offset += 61 * 60_000;
				await send(b.context, "GET", "/api/pool/demand", { cookie: b.context.alice.cookie });
				expect(b.context.runtime.runnerState(first.machine.id)).toMatchObject({
					closeWhy: "max-life",
				});
			})
		),
);

test.skipIf(!process.env.TEST_DATABASE_URL)(
	"a builder whose lease ends while the server's clock has stepped back is still let go when the database says so",
	() =>
		withImds(fixture =>
			builderRestart(
				fixture,
				0,
				async (sql, job) => {
					// Its lease has two seconds left by the database's clock.
					await sql`
						UPDATE builder_leases SET expires_at = clock_timestamp() + interval '2 seconds'
						WHERE id = ${job.leaseId}
					`;
				},
				async ({ b, first, job }) => {
					expect(b.context.runtime.runnerState(first.machine.id)).toMatchObject({
						vm: "open",
						builder: { id: job.leaseId },
					});
					// This server's clock steps two hours back; the database's runs on.
					b.context.clock.offset = -2 * 60 * 60_000;
					await Bun.sleep(2_500);
					await send(b.context, "GET", "/api/pool/demand", { cookie: b.context.alice.cookie });
					expect(b.context.runtime.runnerState(first.machine.id)).toMatchObject({
						closeWhy: "max-life",
					});
				},
			)
		),
);

test.skipIf(!process.env.TEST_DATABASE_URL)(
	"a builder whose base was recorded before a restart spent its machine comes back built",
	() =>
		withImds(fixture =>
			builderRestart(
				fixture,
				0,
				async (sql, job) => {
					// The first server recorded the base and went away before it spent the machine.
					let [row] = await sql<
						{
							id: string;
							base_id: string;
							machine_id: string;
							repository_id: string;
							image: string;
							key_id: string;
						}[]
					>`
						SELECT id, base_id, machine_id, repository_id, image, key_id FROM builder_leases
						WHERE id = ${job.leaseId}
					`;
					await sql`
						INSERT INTO snapshot_bases (
							id, builder_lease_id, repository_id, os, image, kind, digest, content_id, raw_sha256,
							compact_sha256, machine_id, key_id, recorded_at
						) VALUES (
							${row!.base_id}, ${row!.id}, ${row!.repository_id}, 'linux', ${row!.image},
							'blueprint', ${"d".repeat(64)}, ${`base-${"c".repeat(32)}`}, ${"1".repeat(64)},
							${"2".repeat(64)}, ${row!.machine_id}, ${row!.key_id}, clock_timestamp()
						)
					`;
				},
				async ({ b, first }) => {
					await send(b.context, "GET", "/api/pool/demand", { cookie: b.context.alice.cookie });
					expect(b.context.runtime.runnerState(first.machine.id)).toMatchObject({
						vm: "closing",
						closeWhy: "built",
					});
				},
			)
		),
);

test.skipIf(!process.env.TEST_DATABASE_URL)(
	"a builder whose lease the database's clock says has ended comes back ending after a restart, and its build is asked for again",
	() =>
		withImds(async fixture => {
			let aStorage = new PostgresStorage(process.env.TEST_DATABASE_URL!);
			let bStorage = new PostgresStorage(process.env.TEST_DATABASE_URL!);
			let sql = new SQL(process.env.TEST_DATABASE_URL!);
			try {
				await aStorage.migrate();
				let lease = await aStorage.leases.acquire("writer", crypto.randomUUID(), 60_000);
				expect(lease).toBeDefined();
				let cores = (await aStorage.pool.sizes()).linux.cores;
				let pools: Array<Awaited<ReturnType<typeof builderPool>>> = [];
				try {
					let a = await builderPool(fixture, { shared: { storage: aStorage, lease } });
					pools.push(a);
					// A pool image of its own, so no base or build other tests stored is its.
					let image = `image-${crypto.randomUUID()}`;
					let repository = "repo";
					let first = await a.builder(crypto.randomUUID(), crypto.randomUUID(), image, cores);
					let document = await a.context.document(repository);
					await a.context.runtime.requestBase(first.machine.id, document);
					let job = await (await first.ask("/api/connector/base-build")).json();
					// Half an hour into its hour as its machine's lease says, which a restarted process
					// reads, but past its end by the database's clock, and past the hour's wait after it.
					await sql`
						UPDATE builder_leases
						SET leased_at = clock_timestamp() - interval '2 hours',
							expires_at = clock_timestamp() - interval '61 minutes'
						WHERE id = ${job.leaseId}
					`;
					let b = await builderPool(fixture, { shared: { storage: bStorage, lease } });
					pools.push(b);
					await b.context.runtime.runnersRead();
					await send(b.context, "GET", "/api/pool/demand", { cookie: b.context.alice.cookie });
					expect(b.context.runtime.runnerState(first.machine.id)).toMatchObject({
						vm: "closing",
						closeWhy: "max-life",
					});
					// Its build isn't held as building: asked again, another builder takes it.
					let second = await b.builder(crypto.randomUUID(), crypto.randomUUID(), image, cores);
					await b.context.runtime.requestBase(second.machine.id, document);
					let again = await second.ask("/api/connector/base-build");
					expect(again.status).toBe(200);
					expect((await again.json()).leaseId).not.toBe(job.leaseId);
				} finally {
					for (let pool of pools) await pool.close();
					if (lease) await aStorage.leases.release(lease);
				}
			} finally {
				await sql.close();
				await Promise.all([aStorage.close(), bStorage.close()]);
			}
		}),
);

test.skipIf(!process.env.TEST_DATABASE_URL)(
	"two servers sharing PostgreSQL record one base for a builder lease that reports to both",
	() =>
		withImds(async fixture => {
			let aStorage = new PostgresStorage(process.env.TEST_DATABASE_URL!);
			let bStorage = new PostgresStorage(process.env.TEST_DATABASE_URL!);
			try {
				await aStorage.migrate();
				let lease = await aStorage.leases.acquire("writer", crypto.randomUUID(), 60_000);
				expect(lease).toBeDefined();
				// Made at the pool's Linux size, which other tests of this database may have set.
				let cores = (await aStorage.pool.sizes()).linux.cores;
				let pools: Array<Awaited<ReturnType<typeof builderPool>>> = [];
				try {
					let a = await builderPool(fixture, { shared: { storage: aStorage, lease } });
					pools.push(a);
					// A pool image of its own, so no base this database already holds is current for it.
					let image = `image-${crypto.randomUUID()}`;
					let { machine, token, helper, ask } = await a.builder(
						crypto.randomUUID(),
						crypto.randomUUID(),
						image,
						cores,
					);
					let repository = "repo";
					let document = await a.context.document(repository);
					await a.context.runtime.requestBase(machine.id, document);
					let job = await (await ask("/api/connector/base-build")).json();
					let b = await builderPool(fixture, { shared: { storage: bStorage, lease } });
					pools.push(b);
					await b.context.runtime.runnersRead();
					for (let pool of [a, b]) publish(pool.written, job, {}, repository);
					let body = {
						lease: job.leaseId,
						attestation: attestation(helper, job),
						setup: { ok: true },
						...PUBLISHED,
					};
					// The two say different things of its setup: only one is recorded, and every answer says
					// what was.
					let answers = await Promise.all([
						ask("/api/connector/base-build/result", body),
						b.context.request(
							"/api/connector/base-build/result",
							{
								...body,
								attestation: attestation(helper, job, { position: 1 }),
								setup: { ok: false, step: 1, exitCode: 2 },
							},
							undefined,
							token,
						),
					]);
					expect(answers.some(answer => answer.status === 200)).toBe(true);
					expect(answers.every(answer => [200, 409].includes(answer.status))).toBe(true);
					let stored = await bStorage.machines.base(job.baseId);
					for (let answer of answers.filter(value => value.status === 200)) {
						expect((await answer.json()).base.kind).toBe(stored!.kind);
					}
					let sql = new SQL(process.env.TEST_DATABASE_URL!);
					try {
						expect(
							await sql`SELECT id FROM snapshot_bases WHERE builder_lease_id = ${job.leaseId}`,
						).toHaveLength(1);
					} finally {
						await sql.close();
					}
					expect((await bStorage.machines.currentBase(repository, "linux", image))?.id).toBe(
						job.baseId,
					);
				} finally {
					for (let pool of pools) await pool.close();
					if (lease) await aStorage.leases.release(lease);
				}
			} finally {
				await Promise.all([aStorage.close(), bStorage.close()]);
			}
		}),
	30_000,
);

test("a pool machine pairs with its Azure VM's attestation once, ever, even after it was revoked", async () => {
	let tenant = "11111111-2222-3333-4444-555555555555";
	let audience = "https://management.azure.com/";
	let rg = "/subscriptions/sub-1/resourcegroups/pool-rg";
	let signer = generateKeyPairSync("rsa", { modulusLength: 2048 });
	let oid = "aaaaaaaa-0000-0000-0000-000000000001";
	let identity = `${rg}/providers/microsoft.managedidentity/userassignedidentities/pool-id`;
	let attestation = {
		tenant,
		audience,
		resources: [rg],
		principals: new Set([oid]),
		identities: new Set([identity]),
	};
	let tenantKeys = createLocalJWKSet({
		keys: [{ ...signer.publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256" }],
	});
	let context = await setup(undefined, { operators: ["alice"], attestation, tenantKeys });
	let now = Math.floor(Date.now() / 1000);
	let vm = `${rg}/providers/microsoft.compute/virtualmachines/pool-vm-1`;
	// A user-assigned identity's token for Azure Resource Manager, as the metadata service gives it.
	let token = (claims: Record<string, unknown> = {}) =>
		new SignJWT({
			ver: "1.0",
			iss: `https://sts.windows.net/${tenant}/`,
			aud: audience,
			tid: tenant,
			oid,
			iat: now - 60,
			nbf: now - 60,
			exp: now + 3600,
			xms_mirid: identity,
			xms_az_rid: vm,
			...claims,
		}).setProtectedHeader({ alg: "RS256", kid: "k" }).sign(signer.privateKey);
	let pair = (attestation: string) =>
		context.request(
			"/api/connector/pairings",
			{ pool: true, attestation },
			undefined,
			undefined,
			POOL_LINUX,
		);
	let scaler = (await (await send(context, "POST", "/api/pool/scaler-tokens", {
		body: { name: "scaler" },
		cookie: context.alice.cookie,
	})).json()).token as string;
	let fence = (resourceId: string) =>
		send(context, "POST", "/api/pool/attestations/fence", { body: { resourceId }, token: scaler });
	// What a read of the pool finds the moment the machine is stored: the labels it paired with.
	let machines = context.storage.machines;
	let create = machines.create.bind(machines);
	let stored: (string[] | undefined)[] = [];
	machines.create = async (...args: Parameters<typeof create>) => {
		let made = await create(...args);
		stored.push((await machines.get(args[0].id))?.capabilities);
		return made;
	};
	// Two at once: one pairs.
	let raced = await Promise.all([pair(await token()), pair(await token())]);
	expect(raced.map(response => response.status).sort()).toEqual([200, 409]);
	expect(stored).toEqual([["os:linux", "arch:x64", "size:8"]]);
	machines.create = create;
	let first = raced.find(response => response.status === 200)!;
	let machine = await context.auth.machines.authenticate((await first.json()).token);
	expect(machine).toMatchObject({ owner: { kind: "pool" }, label: "pool-vm-1", resourceId: vm });
	// The scaler's demand names the VM each machine is, so it knows which to retire and delete.
	let demand = await send(context, "GET", "/api/pool/demand", { cookie: context.alice.cookie });
	expect((await demand.json()).machines).toEqual([
		expect.objectContaining({ id: machine.id, label: "pool-vm-1", resourceId: vm }),
	]);
	expect(await raced.find(response => response.status === 409)!.json()).toEqual({
		error: "attestation-in-use",
	});
	// A VM a live machine paired as is the scaler's to retire, never to fence.
	let inUse = await fence(vm);
	expect(inUse.status).toBe(409);
	expect(await inUse.json()).toEqual({ error: "attestation-in-use", machine: machine.id });
	// Once it is revoked, even a token issued since pairs nothing: a VM pairs so once.
	let revoked = await send(context, "POST", `/api/pool/machines/${machine.id}/revoke`, {
		body: {},
		cookie: context.alice.cookie,
	});
	expect(revoked.status).toBe(200);
	let fresh = await pair(await token({ iat: now + 1, nbf: now + 1 }));
	expect(fresh.status).toBe(409);
	expect(await fresh.json()).toEqual({ error: "attestation-in-use" });
	// Nothing live has it now, so a scaler that finds the VM still there fences it, and it still
	// pairs nothing.
	expect((await fence(vm)).status).toBe(204);
	expect((await pair(await token({ iat: now + 2, nbf: now + 2 }))).status).toBe(409);
	// Something not a virtual machine, or not signed by the tenant, pairs nothing.
	let scaleSet = await pair(
		await token({ xms_az_rid: `${rg}/providers/microsoft.compute/virtualmachinescalesets/pool` }),
	);
	expect(scaleSet.status).toBe(403);
	expect(await scaleSet.json()).toEqual({ error: "attestation-not-a-vm" });
	let elsewhere = await pair(await token({ aud: "api://elsewhere" }));
	expect(elsewhere.status).toBe(403);
	// Which check failed stays in the server's log.
	expect(await elsewhere.json()).toEqual({ error: "attestation-invalid" });
	// The scaler fences a VM that never paired before deleting it: it pairs nothing from then on,
	// and of a fence and a pairing at once, one wins.
	let unpaired = `${rg}/providers/microsoft.compute/virtualmachines/pool-vm-2`;
	// Only a virtual machine's ID, as pairing reads it, fences one: anything else fences nothing.
	let odds = ["pool-vm-2", `${unpaired} `, `${rg}/providers/microsoft.compute/virtualmachines/a b`];
	for (let odd of odds) {
		let refused = await fence(odd);
		expect(refused.status, odd).toBe(400);
		let said = await refused.json() as { error: string; message: string };
		expect(said.error, odd).toBe("invalid-request");
		expect(said.message, odd).toStartWith("resourceId isn't a virtual machine's Azure resource ID");
	}
	expect((await fence(unpaired.toUpperCase())).status).toBe(204);
	expect((await fence(unpaired)).status).toBe(204);
	let fencedPairing = await pair(await token({ xms_az_rid: unpaired }));
	expect(fencedPairing.status).toBe(409);
	let racing = `${rg}/providers/microsoft.compute/virtualmachines/pool-vm-3`;
	let [paired, fenced] = await Promise.all([
		pair(await token({ xms_az_rid: racing })),
		fence(racing),
	]);
	expect([paired.status, fenced.status].sort()).toEqual(
		paired.status === 200 ? [200, 409] : [204, 409],
	);
	// A VM whose machine the scaler retired, and whose deletion then failed, is fenced when the
	// scaler finds it again, never stuck in use.
	let retiring = `${rg}/providers/microsoft.compute/virtualmachines/pool-vm-5`;
	let pairedRetiring = await pair(await token({ xms_az_rid: retiring }));
	expect(pairedRetiring.status).toBe(200);
	let retired = await context.auth.machines.authenticate((await pairedRetiring.json()).token);
	expect((await fence(retiring)).status).toBe(409);
	let manage = (action: string) =>
		send(context, "POST", `/api/pool/machines/${retired.id}/${action}`, {
			body: {},
			token: scaler,
		});
	expect((await manage("drain")).status).toBe(204);
	expect((await manage("retire")).status).toBe(204);
	expect((await fence(retiring)).status).toBe(204);
	let afterRetire = await pair(await token({ xms_az_rid: retiring, iat: now + 1, nbf: now + 1 }));
	expect(afterRetire.status).toBe(409);
	expect(await afterRetire.json()).toEqual({ error: "attestation-in-use" });
	// A Flexible scale set's VMs share one user-assigned identity: each pairs as the VM its token
	// names.
	let members = ["pool-vm-6", "pool-vm-7"].map(name =>
		`${rg}/providers/microsoft.compute/virtualmachines/${name}`
	);
	let pairedMembers = [];
	for (let member of members) {
		let answer = await pair(await token({ xms_az_rid: member }));
		expect(answer.status, member).toBe(200);
		pairedMembers.push(
			(await context.auth.machines.authenticate((await answer.json()).token)).resourceId,
		);
	}
	expect(pairedMembers).toEqual(members);
	// The tenant's keys out of reach: a retryable answer, never a refusal of the machine.
	let unreachable = await setup(undefined, {
		operators: ["alice"],
		attestation,
		tenantKeys: async () => {
			throw new Error("the tenant's keys answered 503");
		},
	});
	let later = await unreachable.request(
		"/api/connector/pairings",
		{
			pool: true,
			attestation: await token({
				xms_az_rid: `${rg}/providers/microsoft.compute/virtualmachines/pool-vm-4`,
			}),
		},
		undefined,
		undefined,
		POOL_LINUX,
	);
	expect(later.status).toBe(503);
	expect((await later.json()).error).toBe("unavailable");
	// A Chopin not set up for it pairs no machine so.
	let none = await setup(undefined, { operators: ["alice"] });
	let disabled = await none.request("/api/connector/pairings", {
		pool: true,
		attestation: await token(),
	});
	expect(disabled.status).toBe(404);
	expect(await disabled.json()).toEqual({ error: "attestation-disabled" });
});

test("a pool machine is told its size's limits as it connects, the same whatever host it landed on", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let connect = async (label: string, memoryMib: number) => {
		let { token } = await context.auth.machines.pairPool(label);
		let host = { processors: 8, memoryMib, multiVcpu: true };
		return (await context.request(
			"/api/connector/connections",
			{ label, checkouts: [] },
			undefined,
			token,
			{
				...POOL_LINUX,
				...resourcesHeaders({ host }),
			},
		)).json();
	};
	// size:8 on a D8 VM of 32 GB, and on an E8 of 64 GB the instance mix made instead.
	let d8 = await connect("pool-linux-1", 32_093);
	let e8 = await connect("pool-linux-2", 64_301);
	expect(d8.resources).toEqual({ cpus: 8, memoryMib: 28_672 });
	expect(e8.resources).toEqual(d8.resources);
});

test("a pool machine past its own connections is told when to connect again, never refused for good", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let { token } = await context.auth.machines.pairPool("pool-linux-1");
	let connect = () =>
		context.request(
			"/api/connector/connections",
			{ label: "pool-linux-1", checkouts: [] },
			undefined,
			token,
			POOL_LINUX,
		);
	for (let index = 0; index < 4; index++) expect((await connect()).status, `${index}`).toBe(200);
	let refused = await connect();
	expect(refused.status).toBe(429);
	expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
	expect(await refused.json()).toMatchObject({ error: "connection-limit" });
});

test("a pool machine that finds the server's pool full is told to connect again in 30 s", async () => {
	let context = await setup(undefined, { poolConnectionsMax: 2 });
	for (let label of ["pool-linux-1", "pool-linux-2"]) {
		let { token } = await context.auth.machines.pairPool(label);
		expect((await context.openPool(token)).status, label).toBe(200);
	}
	let { token } = await context.auth.machines.pairPool("pool-linux-3");
	let refused = await context.openPool(token);
	expect(refused.status).toBe(503);
	expect(refused.headers.get("retry-after")).toBe("30");
	expect(await refused.json()).toEqual({
		error: "pool-connections-full",
		message:
			"This server already has its most live pool connections (POOL_CONNECTIONS_MAX, 2). Connect again after the time in Retry-After.",
	});
});

test("the pool scaler alone says a retired pool machine's VM is gone, once, and never of one still in service", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let { machine } = await context.auth.machines.pairPool("pool-linux-1");
	let { token } = await scaler(context);
	let deleted = (by: { token?: string; cookie?: string }, id = machine.id) =>
		send(context, "POST", `/api/pool/machines/${id}/deleted`, { body: {}, ...by });
	let answer = async (response: Response) => [
		response.status,
		response.status === 204 ? undefined : (await response.json()).error,
	];
	expect(await answer(await deleted({ token }))).toEqual([409, "machine-not-retired"]);
	expect((await context.storage.machines.get(machine.id))?.deletedAt).toBeUndefined();
	let drain = `/api/pool/machines/${machine.id}/drain`;
	expect((await send(context, "POST", drain, { body: {}, token })).status).toBe(204);
	expect(
		(await send(context, "POST", `/api/pool/machines/${machine.id}/retire`, { body: {}, token }))
			.status,
	).toBe(204);
	// Only the scaler, which deleted it, says so: not an operator.
	expect(await answer(await deleted({ cookie: context.alice.cookie }))).toEqual([
		403,
		"scaler-required",
	]);
	// A scaler revoked after its token was read, before the write: nothing is kept.
	let read = context.storage.pool.scalerToken.bind(context.storage.pool);
	context.storage.pool.scalerToken = async digest => {
		context.storage.pool.scalerToken = read;
		let found = await read(digest);
		await context.storage.pool.revokeScalerToken(found!.id, new Date());
		return found;
	};
	expect(await answer(await deleted({ token }))).toEqual([401, "authentication-required"]);
	expect((await context.storage.machines.get(machine.id))?.deletedAt).toBeUndefined();
	({ token } = await scaler(context));
	expect(await answer(await deleted({ token }))).toEqual([204, undefined]);
	let at = (await context.storage.machines.get(machine.id))?.deletedAt;
	expect(at).toBeInstanceOf(Date);
	// Said again, as a scaler retrying does: the same answer, the first time kept.
	expect(await answer(await deleted({ token }))).toEqual([204, undefined]);
	expect((await context.storage.machines.get(machine.id))?.deletedAt).toEqual(at);
	// No such pool machine has a code of its own, which a Chopin without the route never answers; the
	// route is said in the connector's version answer.
	expect(await answer(await deleted({ token }, crypto.randomUUID()))).toEqual([
		404,
		"pool-machine-not-found",
	]);
	expect(await (await context.request("/api/connector/version")).json()).toMatchObject({
		poolMachineDeleted: true,
	});
});

test("only an operator mints a pool scaler token, which reads demand and drains, undrains and retires pool machines until revoked", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let { machine } = await context.auth.machines.pairPool("pool-linux-1");
	let minted = await send(context, "POST", "/api/pool/scaler-tokens", {
		body: { name: "scaler" },
		cookie: context.alice.cookie,
	});
	expect(minted.status).toBe(201);
	let { token, id } = await minted.json();
	expect(token).toMatch(/^chopin_sc_[A-Za-z0-9_-]{43}$/);
	expect(id).toEqual(expect.any(String));
	let demand = await send(context, "GET", "/api/pool/demand", { token });
	expect(demand.status).toBe(200);
	expect((await demand.json()).machines).toEqual([
		expect.objectContaining({ id: machine.id, draining: false }),
	]);
	let drain = `/api/pool/machines/${machine.id}/drain`;
	expect((await send(context, "POST", drain, { body: {}, token })).status).toBe(204);
	expect((await send(context, "DELETE", drain, { token })).status).toBe(204);
	expect((await send(context, "POST", drain, { body: {}, token })).status).toBe(204);
	expect(
		(await send(context, "POST", `/api/pool/machines/${machine.id}/retire`, { body: {}, token }))
			.status,
	).toBe(204);
	expect(await context.storage.machines.pool()).toEqual([]);
	// It is good for nothing else, and says so: no status token, no operator, and nobody else mints one.
	expect((await send(context, "GET", "/api/pool/machines", { token })).status).toBe(403);
	expect(
		(await send(context, "POST", "/api/pool/pairing-keys", { body: { label: "x" }, token }))
			.status,
	).toBe(403);
	expect(
		(await send(context, "POST", "/api/pool/scaler-tokens", {
			body: { name: "mine" },
			cookie: context.bob.cookie,
		})).status,
	).toBe(403);
	expect(
		(await send(context, "DELETE", `/api/pool/scaler-tokens/${id}`, {
			cookie: context.alice.cookie,
		})).status,
	).toBe(200);
	let revoked = await send(context, "GET", "/api/pool/demand", { token });
	expect(revoked.status).toBe(401);
	expect((await revoked.json()).error).toBe("authentication-required");
});

test("a pool status token reads the pool's machines and nothing else, until revoked", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let { machine } = await context.auth.machines.pairPool("pool-linux-1");
	// A name of blanks is none.
	for (let path of ["/api/pool/status-tokens", "/api/pool/scaler-tokens"]) {
		let blank = await send(context, "POST", path, {
			body: { name: "   " },
			cookie: context.alice.cookie,
		});
		expect([blank.status, (await blank.json()).message], path).toEqual([
			400,
			"The request doesn't fit this route: `name` needs at least 1 character.",
		]);
	}
	let created = await send(context, "POST", "/api/pool/status-tokens", {
		body: { name: "verify" },
		cookie: context.alice.cookie,
	});
	expect(created.status).toBe(201);
	let { token, id } = await created.json();
	expect(token).toMatch(/^chopin_ps_[A-Za-z0-9_-]{43}$/);
	let listed = await send(context, "GET", "/api/pool/machines", { token });
	expect(listed.status).toBe(200);
	expect(await listed.json()).toEqual([expect.objectContaining({
		id: machine.id,
		label: "pool-linux-1",
		connected: false,
		draining: false,
		running: { planners: 0, runs: 0 },
		queued: 0,
	})]);
	// It reads status alone: minting a pairing key with it is refused, saying an operator must.
	let minting = await send(context, "POST", "/api/pool/pairing-keys", {
		body: { label: "x" },
		token,
	});
	expect([minting.status, await minting.json()]).toEqual([403, {
		error: "operator-required",
		message:
			"A pool status or scaler token can't do this: use an operator's GitHub token, or sign in as one.",
	}]);
	expect(
		(await send(context, "DELETE", `/api/pool/status-tokens/${id}`, {
			cookie: context.alice.cookie,
		})).status,
	).toBe(200);
	expect((await send(context, "GET", "/api/pool/machines", { token })).status).toBe(401);
});

test("an operator or a pool status token reads what each document's saved files take, the largest first, and nobody else does", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let lease = await context.storage.leases.acquire("chopin:writer", "test", 60_000);
	let channels = await Promise.all(["big", "small"].map(async title => {
		let channel = { id: crypto.randomUUID(), repositoryId: "R_score" };
		await context.storage.channels.create({
			...channel,
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title,
			createdBy: "alice",
			now: new Date(),
		});
		return channel;
	}));
	await context.storage.machines.recordSnapshotUsage(lease!, 1, {
		document: channels[1]!.id,
		repositoryId: channels[1]!.repositoryId,
		bytes: 2_048,
		objects: 3,
	});
	await context.storage.machines.recordSnapshotUsage(lease!, 2, {
		document: channels[0]!.id,
		repositoryId: channels[0]!.repositoryId,
		bytes: 5_000_000,
		objects: 40,
	});
	let created = await send(context, "POST", "/api/pool/status-tokens", {
		body: { name: "storage" },
		cookie: context.alice.cookie,
	});
	let { token } = await created.json();
	for (let asked of [{ token }, { cookie: context.alice.cookie }]) {
		let read = await send(context, "GET", "/api/pool/snapshot-storage", asked);
		expect([read.status, await read.json()]).toEqual([200, {
			store: "off",
			bytes: 5_002_048,
			documents: [
				{
					document: channels[0]!.id,
					repository: channels[0]!.repositoryId,
					bytes: 5_000_000,
					objects: 40,
					measuredAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
				},
				{
					document: channels[1]!.id,
					repository: channels[1]!.repositoryId,
					bytes: 2_048,
					objects: 3,
					measuredAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
				},
			],
		}]);
	}
	let writer = await send(context, "GET", "/api/pool/snapshot-storage", {
		cookie: context.bob.cookie,
	});
	expect([writer.status, await writer.json()]).toEqual([403, {
		error: "operator-required",
		message: "Only the pool's operators can do this: the people CHOPIN_OPERATORS names.",
	}]);
	let scaler = await send(context, "POST", "/api/pool/scaler-tokens", {
		body: { name: "scaler" },
		cookie: context.alice.cookie,
	});
	let refused = await send(context, "GET", "/api/pool/snapshot-storage", {
		token: (await scaler.json()).token,
	});
	expect([refused.status, (await refused.json()).message]).toEqual([
		403,
		"A pool scaler token can't read this: use a pool status token, or an operator's GitHub token or sign-in.",
	]);
});

test("a pool machine's probe credential reaches only its own scratch prefix, and a person's machine gets none", async () => {
	let context = await setup(undefined, { snapshotStore: fakeSnapshotStore() });
	let paired = await context.pairPool();
	let answer = await context.request(
		"/api/connector/snapshot-probe",
		{},
		undefined,
		paired.machineToken,
		POOL_LINUX,
	);
	expect(answer.status).toBe(200);
	let grant = await answer.json() as { url: string; credential: { type: string; sas: string } };
	expect(grant.url).toBe(
		`https://chopinsnap.blob.core.windows.net/snapshots/_probe/${paired.machine}`,
	);
	let sas = new URLSearchParams(grant.credential.sas);
	expect([grant.credential.type, sas.get("sp"), sas.get("sr"), sas.get("sdd")]).toEqual([
		"azure-sas",
		"rcw",
		"d",
		"2",
	]);
	let laptop = await context.personal();
	expect(
		(await context.request("/api/connector/snapshot-probe", {}, undefined, laptop.machineToken))
			.status,
	).not.toBe(200);
	let without = await setup();
	let pool = await without.pairPool();
	expect(
		(await without.request("/api/connector/snapshot-probe", {}, undefined, pool.machineToken))
			.status,
	).toBe(404);
});

test("an operator's probe takes no body or {}, names the protocol header it lacks, and says why snapshots are off", async () => {
	let context = await setup(undefined, { snapshotStore: fakeSnapshotStore() });
	let paired = await context.pairPool();
	/** The probe as an operator sends it with curl: `headers`, and `body` if any. */
	let probe = (on: typeof context, token: string, headers: Record<string, string>, body?: string) =>
		on.router.handle(
			new Request("https://chopin.test/api/connector/snapshot-probe", {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, ...headers },
				...body === undefined ? {} : { body },
			}),
		) as Promise<Response>;
	let protocol = { [CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max) };
	for (let body of [undefined, "", "{}"]) {
		// One machine each, as a machine is probed once every 10 seconds at most.
		let machine = await context.pairPool();
		expect((await probe(context, machine.machineToken, protocol, body)).status, body).toBe(200);
	}
	let fields = await probe(context, paired.machineToken, protocol, '{"machine":"other"}');
	expect([fields.status, await fields.json()]).toEqual([400, {
		error: "invalid-request",
		message: "This route takes no fields: send no body, or {}.",
	}]);
	let headerless = await probe(context, paired.machineToken, {}, "{}");
	expect(headerless.status).toBe(409);
	let refused = await headerless.json() as { error: string; message: string };
	expect(refused.error).toBe(CONNECTOR_UPDATE_REQUIRED);
	expect(refused.message).toBe(
		`This connector sent no chopin-connector-protocol header, so it speaks connector protocol 1, but https://chopin.test needs protocol ${CONNECTOR_PROTOCOLS.min} to ${CONNECTOR_PROTOCOLS.max}. `
			+ "To call https://chopin.test yourself, send the chopin-connector-protocol header with a protocol from GET /api/connector/version. "
			+ "To update a connector, download it again: mkdir -p ~/.chopin && curl -fsSL https://chopin.test/connector.js -o ~/.chopin/connector.js",
	);
	let off = await setup();
	let pool = await off.pairPool();
	let answer = await probe(off, pool.machineToken, protocol);
	expect([answer.status, await answer.json()]).toEqual([404, {
		error: "not-found",
		message:
			"This Chopin has no snapshot store: SNAPSHOT_STORE_URL is unset, or its server's log says why it couldn't use it.",
	}]);
	let laptop = await context.personal();
	let personal = await probe(context, laptop.machineToken, protocol);
	expect([personal.status, await personal.json()]).toEqual([404, {
		error: "not-found",
		message: "Only a pool machine has a probe prefix in the snapshot store.",
	}]);
});

test("a probe whose store Chopin can't reach, or can't write to, answers snapshot-store-unavailable and logs one line naming the host and no credential", async () => {
	let azure = fakeAzure();
	let failure: "unresolved" | "no data role" = "unresolved";
	let context = await setup(undefined, {
		snapshotStore: fakeSnapshotStore(async (url, init) => {
			if (failure === "unresolved" && url.startsWith("https://")) {
				throw Object.assign(new TypeError("getaddrinfo ENOTFOUND"), {
					code: "ENOTFOUND",
					path: url,
				});
			}
			if (failure === "no data role" && init?.method === "PUT") {
				return new Response("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", {
					status: 403,
				});
			}
			return azure.fetch(url, init);
		}),
	});
	for (
		let [kind, reason] of [
			[
				"unresolved",
				"Chopin couldn't reach chopinsnap.blob.core.windows.net (its name doesn't resolve: ENOTFOUND).",
			],
			[
				"no data role",
				"Give this VM's managed identity the Storage Blob Data Contributor role on the container snapshots, and check that the container exists in the storage account chopinsnap.",
			],
		] as const
	) {
		failure = kind;
		let paired = await context.pairPool();
		let logged = spyOn(console, "error").mockImplementation(() => {});
		try {
			let answer = await context.request(
				"/api/connector/snapshot-probe",
				{},
				undefined,
				paired.machineToken,
				POOL_LINUX,
			);
			expect([answer.status, await answer.json()], kind).toEqual([503, {
				error: "snapshot-store-unavailable",
				message: "Chopin can't reach its snapshot store just now. Its server's log says why.",
			}]);
			expect(logged.mock.calls, kind).toHaveLength(1);
			expect(logged.mock.calls[0], kind).toHaveLength(1);
			let line = String(logged.mock.calls[0]![0]);
			expect(line, kind).toStartWith("chopin: could not hand out a snapshot probe credential: ");
			expect(line, kind).toContain(reason);
			expect(line, kind).not.toContain("sig=");
			expect(line, kind).not.toContain("\n");
		} finally {
			logged.mockRestore();
		}
	}
});

test("a machine probed moments ago is told when to try again, and Azure isn't asked", async () => {
	let azure = fakeAzure();
	let context = await setup(undefined, { snapshotStore: fakeSnapshotStore(azure.fetch) });
	let paired = await context.pairPool();
	let probe = () =>
		context.request(
			"/api/connector/snapshot-probe",
			{},
			undefined,
			paired.machineToken,
			POOL_LINUX,
		);
	expect((await probe()).status).toBe(200);
	let asked = azure.asked.length;
	let again = await probe();
	expect(again.status).toBe(429);
	expect(Number(again.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
	expect(Number(again.headers.get("retry-after"))).toBeLessThanOrEqual(10);
	expect((await again.json()).error).toBe("snapshot-probe-busy");
	expect(azure.asked).toHaveLength(asked);
});

test("an operator's notice is posted once in each listed document that is still there, and nobody else may post one", async () => {
	let posted: Array<[string, { id: string; text: string }]> = [];
	let seen = new Set<string>();
	let context = await setup(undefined, {
		operators: ["alice"],
		operatorNotice: async (documentId, notice) => {
			if (seen.has(notice.id)) return;
			seen.add(notice.id);
			posted.push([documentId, notice]);
		},
	});
	let kept = await context.document();
	let archived = await context.document();
	await context.storage.channels.archive({
		id: archived,
		now: new Date(),
		lease: await testLease(context.storage),
	});
	let body = {
		id: "machines-2026-12",
		text: "Chopin updates its machines on 12 December 2026, 06:00 UTC.",
		documents: [kept, archived, "gone"],
	};
	let notice = () =>
		send(context, "POST", "/api/pool/notices", { body, cookie: context.alice.cookie });
	let first = await notice();
	expect(first.status).toBe(200);
	expect(await first.json()).toEqual({
		documents: { [kept]: "posted", [archived]: "skipped", gone: "skipped" },
	});
	expect((await notice()).status).toBe(200);
	expect(posted).toEqual([[kept, { id: `operator:machines-2026-12:${kept}`, text: body.text }]]);
	let refused = await send(context, "POST", "/api/pool/notices", {
		body,
		cookie: context.bob.cookie,
	});
	expect(refused.status).toBe(403);
	expect(posted).toHaveLength(1);
	// Its id is a plain name, start to end, and its text more than blanks.
	for (
		let [asked, said] of [
			[{ ...body, id: "_machines" }, "`id` isn't in the form it takes"],
			[{ ...body, id: "machines_" }, "`id` isn't in the form it takes"],
			[{ ...body, text: "   " }, "`text` needs at least 1 character"],
		] as const
	) {
		let answer = await send(context, "POST", "/api/pool/notices", {
			body: asked,
			cookie: context.alice.cookie,
		});
		expect([answer.status, (await answer.json()).message]).toEqual([
			400,
			`The request doesn't fit this route: ${said}.`,
		]);
	}
	expect(posted).toHaveLength(1);
});

test("an operator revokes a pool machine and sets a person's caps; its token is refused after", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let { machine, token } = await context.auth.machines.pairPool("pool-linux-1");
	// It takes no field but the work it expects: another sent is refused, and the machine stays.
	let fielded = await send(context, "POST", `/api/pool/machines/${machine.id}/revoke`, {
		body: { reason: "old image" },
		cookie: context.alice.cookie,
	});
	expect([fielded.status, (await fielded.json()).message]).toEqual([
		400,
		"The request doesn't fit this route: it has a field this route doesn't take (it takes only `expectWorkHash`).",
	]);
	expect(await context.storage.machines.pool()).toHaveLength(1);
	let revoked = await send(context, "POST", `/api/pool/machines/${machine.id}/revoke`, {
		body: {},
		cookie: context.alice.cookie,
	});
	expect(revoked.status).toBe(200);
	expect(await context.storage.machines.pool()).toEqual([]);
	await expect(context.auth.machines.authenticate(token)).rejects.toThrow("machine-revoked");
	// Nobody's own machine is the pool's to revoke.
	let theirs = await context.personal("bob");
	expect(
		(await send(context, "POST", `/api/pool/machines/${theirs.machine}/revoke`, {
			body: {},
			cookie: context.alice.cookie,
		})).status,
	).toBe(404);
	let caps = await send(context, "PUT", "/api/pool/caps/bob", {
		body: { planners: 2, runs: 3 },
		cookie: context.alice.cookie,
	});
	expect(caps.status).toBe(200);
	expect(await context.storage.pool.caps()).toEqual([{ userId: "bob", planners: 2, runs: 3 }]);
});

test("an operator revokes a pool machine only while its work is what they read, and hears what that ended", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let { machine, token } = await context.auth.machines.pairPool("pool-linux-1");
	let read = () =>
		send(context, "GET", `/api/pool/machines/${machine.id}/work`, { cookie: context.alice.cookie });
	let revoke = (body: unknown) =>
		send(context, "POST", `/api/pool/machines/${machine.id}/revoke`, {
			body,
			cookie: context.alice.cookie,
		});
	// Only an operator reads it.
	expect(
		(await send(context, "GET", `/api/pool/machines/${machine.id}/work`, {
			cookie: context.bob.cookie,
		})).status,
	).toBe(403);
	let seen = await (await read()).json();
	expect(seen).toEqual({
		work: [],
		workHash: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
	});
	// A Planner credential lands on it after the operator read its work: the revoke they checked is
	// refused, and the machine stays, its token too.
	let digest = crypto.getRandomValues(new Uint8Array(32));
	await context.storage.plannerCredentials.put({
		digest,
		machineId: machine.id,
		channelId: context.documentId,
		expiresAt: new Date(Date.now() + 900_000),
	});
	let landed = `credential:${context.documentId}:${
		createHash("sha256").update(digest).digest("hex").slice(0, 16)
	}`;
	let refused = await revoke({ expectWorkHash: seen.workHash });
	expect(refused.status).toBe(409);
	expect(await refused.json()).toEqual({
		error: "work-changed",
		message:
			"This pool machine's work isn't what you checked, so nothing was revoked. Read its work again (GET /api/pool/machines/:id/work), check it, and revoke it with the new workHash.",
		work: [landed],
		workHash: createHash("sha256").update(JSON.stringify([landed])).digest("hex"),
	});
	expect(await context.storage.machines.pool()).toHaveLength(1);
	expect((await context.auth.machines.authenticate(token)).id).toBe(machine.id);
	// Read again and revoked with that: what the revoke ended is answered.
	let again = await (await read()).json();
	expect(again.work).toEqual([landed]);
	let revoked = await revoke({ expectWorkHash: again.workHash });
	expect(revoked.status).toBe(200);
	expect(await revoked.json()).toEqual({ revoked: true, work: [landed], ended: [landed] });
	expect(await context.storage.machines.pool()).toEqual([]);
	await expect(context.auth.machines.authenticate(token)).rejects.toThrow("machine-revoked");
	// A revoked machine has no work to read; revoked again, as one is without a hash, it ended nothing.
	expect((await read()).status).toBe(404);
	let repeated = await revoke({ expectWorkHash: again.workHash });
	expect(repeated.status).toBe(200);
	expect(await repeated.json()).toEqual({ revoked: true });
	// A hash that isn't one is refused before anything is read.
	expect((await revoke({ expectWorkHash: "not-a-hash" })).status).toBe(400);
});

test("a person's own machine, revoked as every one is now, is refused when it connects, and nothing it says is written", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let laptop = await context.personal();
	// As the migration that revoked every person's own machine still paired leaves it.
	expect(await context.storage.machines.revoke(context.lease, laptop.machine, "alice", new Date()))
		.toBe(true);
	let before = await context.storage.machines.get(laptop.machine);
	let answer = await context.openPool(laptop.machineToken, {
		[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8,tool:cuda",
	});
	expect(answer.status).toBe(401);
	expect(await answer.json()).toEqual({ error: "machine-revoked" });
	// Its capabilities, resources and problems are as they were, and no connection of it is open.
	expect(await context.storage.machines.get(laptop.machine)).toEqual(before);
	expect(context.runtime.connections.machine(laptop.machine)).toEqual([]);
});

test("an operator sets each OS's runner size from its ladder; everyone reads them and the counts", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let sizes = (body: unknown, cookie = context.alice.cookie) =>
		send(context, "PUT", "/api/pool/sizes", { body, cookie });
	let set = await sizes({ windows: 16 });
	expect(set.status).toBe(200);
	expect(await set.json()).toEqual({ linux: 8, windows: 16 });
	expect(await (await sizes({ linux: 2 })).json()).toEqual({ linux: 2, windows: 16 });
	expect((await context.storage.pool.sizes()).windows.cores).toBe(16);
	// Only each OS's ladder: Linux 2 to 32, Windows 4 to 32; and only an operator.
	for (let body of [{ windows: 2 }, { linux: 12 }, { linux: 64 }, { windows: "8" }, { macos: 8 }]) {
		expect(await (await sizes(body)).json()).toMatchObject({ error: "invalid-request" });
	}
	expect((await sizes({ linux: 8 }, context.bob.cookie)).status).toBe(403);
	expect(await context.storage.pool.sizes()).toMatchObject({
		linux: { cores: 2 },
		windows: { cores: 16 },
	});
	// The Runners page: the sizes, who may change them, and what runs now per OS, with the sizes its
	// connected VMs were made at.
	let { token: machineToken } = await context.auth.machines.pairPool("pool-linux-1");
	let listed = async (cookie: string) =>
		(await (await send(context, "GET", "/api/connector/machines", { cookie })).json()).pool;
	expect(await listed(context.alice.cookie)).toEqual({
		sizes: { linux: 2, windows: 16 },
		operator: true,
		counts: [
			{ os: "linux", runners: 0, spares: 0, waiting: 0, made: [] },
			{ os: "windows", runners: 0, spares: 0, waiting: 0, made: [] },
		],
		// Planners start on the pool: its start breaker is closed.
		startBreaker: { state: "closed" },
		startBreakers: { linux: { state: "closed" }, windows: { state: "closed" } },
	});
	expect((await listed(context.bob.cookie)).operator).toBeUndefined();
	// A VM made at 8 cores before the size was set to 2 keeps its size until the next deploy.
	expect(
		(await context.request(
			"/api/connector/connections",
			{ label: "pool-linux-1", checkouts: [] },
			undefined,
			machineToken,
			{ ...CURRENT, [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		)).status,
	).toBe(200);
	expect((await listed(context.alice.cookie)).counts[0]).toMatchObject({
		os: "linux",
		made: [{ cores: 8, machines: 1 }],
	});
	// The scaler reads them with the demand.
	let minted = await send(context, "POST", "/api/pool/scaler-tokens", {
		body: { name: "scaler" },
		cookie: context.alice.cookie,
	});
	let { token } = await minted.json();
	let demand = await (await send(context, "GET", "/api/pool/demand", { token })).json();
	expect(demand.sizes).toEqual({ linux: 2, windows: 16 });
	// A scaler token sets nothing, and is told an operator must.
	expect(
		(await send(context, "PUT", "/api/pool/sizes", { body: { linux: 8 }, token })).status,
	).toBe(403);
});

test("the composer's OS menu sets only a document's OS, keeping its other needs, and the room hears it", async () => {
	let told: string[] = [];
	let context = await setup(undefined, {
		operators: ["alice"],
		runnerChanged: id => told.push(id),
	});
	let path = `/api/documents/${context.documentId}/needs`;
	let set = async (body: unknown) =>
		(await send(context, "PUT", path, { body, cookie: context.alice.cookie })).json();
	expect(await context.runtime.runnerStatus(context.documentId)).toEqual({ os: "linux" });
	expect(await set({ needs: ["tool:cuda"] })).toEqual({ needs: ["tool:cuda"] });
	expect(await set({ os: "windows" })).toEqual({ needs: ["tool:cuda", "os:windows"] });
	expect(await context.runtime.runnerStatus(context.documentId)).toEqual({ os: "windows" });
	expect(await set({ os: "linux" })).toEqual({ needs: ["tool:cuda", "os:linux"] });
	expect(await context.runtime.runnerStatus(context.documentId)).toEqual({ os: "linux" });
	expect(told).toEqual(Array(3).fill(context.documentId));
	// Unchanged, nothing is said.
	await set({ os: "linux" });
	expect(told).toHaveLength(3);
	expect(await set({ os: "macos" })).toMatchObject({ error: "invalid-request" });
	// A server without a pool says nothing of runners.
	let solo = await setup();
	expect(await solo.runtime.runnerStatus(solo.documentId)).toBeUndefined();
});

test("a document's OS is fixed once its Planner starts: another is refused with 409 os-fixed, and its other needs stay editable", async () => {
	let told: string[] = [];
	let context = await setup(undefined, {
		operators: ["alice"],
		runnerChanged: id => told.push(id),
	});
	let id = context.documentId;
	let put = (body: unknown) =>
		send(context, "PUT", `/api/documents/${id}/needs`, { body, cookie: context.alice.cookie });
	// Until its Planner starts, either OS may be chosen.
	expect(await (await put({ os: "windows" })).json()).toEqual({ needs: ["os:windows"] });
	expect(await (await put({ needs: [] })).json()).toEqual({ needs: [] });
	told.length = 0;
	// Its Planner starts: its OS, the pool's default, is fixed and named, and its people hear it.
	await context.runtime.fixOs(id);
	expect((await context.storage.channels.get(id))?.needs).toEqual(["os:linux"]);
	expect(await context.runtime.runnerStatus(id)).toEqual({ os: "linux", fixed: true });
	expect(told).toEqual([id]);
	await context.runtime.fixOs(id);
	expect(told).toEqual([id]);
	let message = "This Planner runs on Linux. To use Windows, start a new Planner.";
	for (
		let body of [{ os: "windows" }, { needs: ["os:windows"] }, {
			needs: ["os:linux", "os:windows"],
		}]
	) {
		let refused = await put(body);
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ error: message, code: "os-fixed" });
	}
	expect((await context.storage.channels.get(id))?.needs).toEqual(["os:linux"]);
	// Other needs change; a list naming no OS keeps it, and naming its own changes nothing.
	expect(await (await put({ needs: ["tool:cuda"] })).json()).toEqual({
		needs: ["tool:cuda", "os:linux"],
	});
	expect(await (await put({ needs: [] })).json()).toEqual({ needs: ["os:linux"] });
	expect(await (await put({ os: "linux" })).json()).toEqual({ needs: ["os:linux"] });
	expect(await context.runtime.runnerStatus(id)).toEqual({ os: "linux", fixed: true });
});

test("an investigation runs on a pool machine for whoever asked for it; scoped claims publish", async () => {
	let { bob, documentId, request, lock, pairPool } = await setup(undefined, {
		app: fakeApp(new Set(["alice", "bob"])).app,
	});
	let paired = await pairPool();
	let id = crypto.randomUUID();
	await request(
		`/api/documents/${documentId}/experiments`,
		{ id, brief: "Measure startup" },
		bob.cookie,
	);
	let runPath = `/api/documents/${documentId}/experiments/${id}/run`;
	expect((await request(runPath, {}, bob.cookie)).status).toBe(200);
	async function tool(name: string, args: unknown, token = paired.token) {
		return (await request(
			"/connector/mcp",
			{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
			undefined,
			token,
		)).json();
	}
	expect(text(await tool("wait_for_experiment", {}))).toEqual({ id });
	let claim = JSON.parse((await tool("claim_experiment", { id })).result.content[0].text);
	expect(claim.input.requester).toBe("bob");
	expect(claim.input.authorizer).toBe("bob");
	expect(claim.title).toBe(`Investigate ${documentId}`);
	expect((await tool("claim_experiment", { id }, claim.runToken)).result.isError).toBe(true);
	let smuggled = await tool("submit_investigation_result", {
		result: { ...performance, report: `# Report\n\n<Investigation id="${id}" />\n` },
	}, claim.runToken);
	expect(error(smuggled)).toStartWith("protected-report");
	expect(
		(await tool("submit_experiment_result", { result: performance }, claim.runToken)).result
			.isError,
	).not.toBe(true);
	expect(
		(await request(`/api/documents/${documentId}/experiments/${id}`, undefined, bob.cookie)).status,
	).toBe(200);
	let completion = await tool("complete_experiment", { id, generation: claim.generation });
	expect(completion.result.isError).not.toBe(true);
	let value =
		await (await request(`/api/documents/${documentId}/experiments/${id}`, undefined, bob.cookie))
			.json();
	expect(value.state).toBe("completed");
	expect(value.result.datasets[0].key).toBe("startup");
	expect(value.candidate).toBeUndefined();
	expect(value.child).toMatchObject({
		title: "Startup comparison",
		summary: "Caching reduced median startup time in the captured workload.",
	});
	let child = value.child.id;
	let reached = await request(`/api/documents/${child}/experiments/${id}`, undefined, bob.cookie);
	expect((await reached.json()).id).toBe(id);
	let listed = await (await request(`/api/documents/${child}/experiments`, undefined, bob.cookie))
		.json();
	expect(listed.experiments.map((item: { id: string }) => item.id)).toEqual([id]);
	expect(
		await (await request(`/api/documents/${child}/investigation-provenance`, undefined, bob.cookie))
			.json(),
	).toEqual({
		investigationId: id,
		parentChannelId: documentId,
		brief: "Measure startup",
		viewCount: 1,
		startedBy: "bob",
	});
	expect(
		(await request(`/api/documents/${documentId}/investigation-provenance`, undefined, bob.cookie))
			.status,
	).toBe(404);
	// The child's evidence belongs to the parent's record, so the parent's build lock applies.
	lock.documents.add(documentId);
	for (
		let [action, input] of [
			["decision", {
				id: crypto.randomUUID(),
				view: "comparison",
				revision: 0,
				conclusion: "Use cached startup",
				rationale: "",
			}],
			["placement", { view: "comparison" }],
		] as const
	) {
		let refused = await request(
			`/api/documents/${child}/experiments/${id}/${action}`,
			input,
			bob.cookie,
		);
		expect(refused.status).toBe(409);
		expect((await refused.json()).error).toBe("document-locked");
	}
	expect(
		(await (await request(`/api/documents/${child}/experiments/${id}`, undefined, bob.cookie))
			.json()).locked,
	).toBe(true);
	lock.documents.delete(documentId);
	expect((await tool("complete_experiment", { id, generation: claim.generation })).result.isError)
		.not.toBe(true);
	expect(
		(await (await request(`/api/documents/${documentId}/experiments/${id}`, undefined, bob.cookie))
			.json()).child.id,
	).toBe(child);
});

test("a pool machine runs work in any repository the App is installed on, from its default branch", async () => {
	let { app } = fakeApp();
	let installation = app.installation;
	app.installation = async (_owner, name) => installation("org", name === "other" ? "repo" : name);
	let { alice, document, request, tool, pairPool } = await setup(undefined, { app });
	let elsewhere = await document("other");
	let machine = await pairPool();
	let id = crypto.randomUUID();
	await request(`/api/documents/${elsewhere}/experiments`, { id, brief: "Measure" }, alice.cookie);
	let run = await request(`/api/documents/${elsewhere}/experiments/${id}/run`, {}, alice.cookie);
	expect(run.status).toBe(200);
	expect(text(await tool(machine.token, "wait_for_experiment", {}))).toEqual({ id });
	let claim = text(await tool(machine.token, "claim_experiment", { id }));
	// The head of org/other's default branch on GitHub, which the connector clones or fetches.
	expect(claim.input.source).toEqual({
		repositoryId: "other",
		repository: "org/other",
		commit: "c".repeat(40),
		branch: "main",
	});
});

async function startedInvestigation() {
	let app = fakeApp(new Set(["alice", "bob"])).app;
	let original = await setup(undefined, { app });
	let machine = await original.pairPool();
	let id = crypto.randomUUID();
	let path = `/api/documents/${original.documentId}/experiments`;
	await original.request(path, { id, brief: "Measure" }, original.alice.cookie);
	await original.request(`${path}/${id}/run`, {}, original.alice.cookie);
	expect(text(await original.tool(machine.token, "wait_for_experiment", {}))).toEqual({ id });
	let claim = text(await original.tool(machine.token, "claim_experiment", { id }));
	expect(claim.generation).toBe(1);
	return { app, original, machine, id, path, claim };
}

test("the current pool machine's report resumes that investigation after a server restart", async () => {
	let { app, original, machine, id, path, claim } = await startedInvestigation();
	expect(await original.storage.leases.release(original.lease)).toBe(true);
	let next = await setup({ storage: original.storage, lease: undefined }, { app });
	await next.runtime.restoreInvestigations();
	let { token, connection } = await (await next.openPool(machine.machineToken)).json();
	let active = await next.storage.experiments.get(id);
	expect(active).toMatchObject({
		state: "running",
		connectionId: machine.connection.id,
		generation: 1,
	});
	let publicRow = await (await next.request(`${path}/${id}`, undefined, next.alice.cookie)).json();
	expect(publicRow.claim).toBeUndefined();
	let another = await next.pairPool("another-pool-machine");
	let report = { id, generation: 1 };
	expect(error(await next.tool(another.token, "renew_experiment", report))).toStartWith(
		"connection-forbidden",
	);
	expect(error(await next.tool(token, "renew_experiment", { id, generation: 2 }))).toStartWith(
		"connection-forbidden",
	);
	expect(await next.storage.experiments.get(id)).toEqual(active);
	expect(text(await next.tool(token, "renew_experiment", report))).toMatchObject({
		accepted: true,
		state: "running",
	});
	expect(await next.storage.experiments.get(id)).toMatchObject({
		connectionId: connection.id,
		generation: 1,
	});
	expect(
		error(await next.tool(claim.runToken, "submit_investigation_result", { result: performance })),
	).toBe("");
	expect(text(await next.tool(token, "complete_experiment", report))).toMatchObject({
		accepted: true,
		state: "completed",
	});
});

test("an investigation's agent keeps using its credential after a restart, before its machine reports again", async () => {
	let { app, original, machine, id, claim } = await startedInvestigation();
	expect(await original.storage.leases.release(original.lease)).toBe(true);
	let next = await setup({ storage: original.storage, lease: undefined }, { app });
	await next.runtime.restoreInvestigations();
	let { connection } = await (await next.openPool(machine.machineToken)).json();
	// Another machine holding the credential moves nothing, and gets nothing.
	let another = await next.pairPool("another-pool-machine");
	let stolen = await next.request(
		"/api/connector/mcp-token",
		{ run: claim.runToken },
		undefined,
		another.machineToken,
	);
	expect(stolen.status).not.toBe(200);
	expect((await next.storage.experiments.get(id))?.connectionId).toBe(machine.connection.id);
	// No report from the machine yet: the agent's own call moves the run to the machine's connection.
	expect(
		error(await next.tool(claim.runToken, "submit_investigation_result", { result: performance })),
	).toBe("");
	expect(await next.storage.experiments.get(id)).toMatchObject({
		connectionId: connection.id,
		generation: 1,
	});
});

test("a claim gives run authority after a restart only under its machine's token and within its recovery window", async () => {
	for (let ended of ["token replaced", "window passed"] as const) {
		let { app, original, machine, id, claim } = await startedInvestigation();
		expect(await original.storage.leases.release(original.lease)).toBe(true);
		let next = await setup({ storage: original.storage, lease: undefined }, { app });
		await next.runtime.restoreInvestigations();
		let runToken = (machineToken: string) =>
			next.request(
				"/api/connector/github-token",
				{ repository: "org/repo", purpose: "run", run: id },
				undefined,
				machineToken,
			);
		// Under the token it claimed with, within the window, the machine still gets its run's token.
		expect((await runToken(machine.machineToken)).status).toBe(200);
		let asking = machine.machineToken;
		if (ended === "token replaced") {
			// A machine may ask for a new token once 30 seconds have passed since its last.
			next.clock.offset = 30_000;
			let { token } = await (await next.request(
				"/api/connector/machine/token",
				{},
				undefined,
				machine.machineToken,
			)).json();
			asking = token;
		} else {
			next.clock.offset = 10 * 60_000;
		}
		let refused = await runToken(asking);
		expect(refused.status).not.toBe(200);
		expect((await refused.json()).error).toBe("run-unknown");
		// The agent's credential isn't taken back either.
		let read = await next.tool(claim.runToken, "read_investigation", {}) as {
			result?: { isError?: boolean };
			error?: string;
		};
		expect(read.result === undefined || read.result.isError === true).toBe(true);
		// The run stays with the connection that claimed it: nothing moved it.
		expect((await next.storage.experiments.get(id))?.connectionId).toBe(machine.connection.id);
	}
});

test("a departing server cannot move an investigation after another writer takes the lease", async () => {
	let { original, machine, id } = await startedInvestigation();
	let { token } = await (await original.openPool(machine.machineToken)).json();
	let before = await original.storage.experiments.get(id);
	expect(await original.storage.leases.release(original.lease)).toBe(true);
	expect(await original.storage.leases.acquire("writer", "next", 60_000)).toBeDefined();
	expect(error(await original.tool(token, "renew_experiment", { id, generation: 1 }))).not.toBe("");
	expect(await original.storage.experiments.get(id)).toEqual(before);
});

test("a pool investigation that doesn't report within the recovery window is interrupted, not reassigned", async () => {
	let { app, original, machine, id } = await startedInvestigation();
	expect(await original.storage.leases.release(original.lease)).toBe(true);
	let next = await setup({ storage: original.storage, lease: undefined }, { app });
	await next.runtime.restoreInvestigations();
	let { token } = await (await next.openPool(machine.machineToken)).json();
	next.clock.offset += 2 * 60_000;
	await next.runtime.sweep();
	expect(error(await next.tool(token, "renew_experiment", { id, generation: 1 }))).toStartWith(
		"connection-forbidden",
	);
	expect(await next.storage.experiments.get(id)).toMatchObject({
		state: "interrupted",
		connectionId: machine.connection.id,
		generation: 1,
	});
});

test("a failure report retried after its answer was lost lands once, and another is still refused", async () => {
	let { alice, documentId, request, tool, pairPool } = await setup(undefined, {
		app: fakeApp(new Set(["alice", "bob"])).app,
	});
	let connection = await pairPool();
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
	let claim = text(await tool(connection.token, "claim_experiment", { id }));
	let report = { id, generation: claim.generation, error: "Stopped from the connector terminal." };
	expect(error(await tool(connection.token, "fail_experiment", report))).toBe("");
	// The connector never saw that answer, so it sends the same report again.
	expect(error(await tool(connection.token, "fail_experiment", report))).toBe("");
	let other = { ...report, error: "Local work failed. Inspect the connector terminal." };
	expect(error(await tool(connection.token, "fail_experiment", other))).toStartWith("stale-claim");
	expect(
		error(
			await tool(connection.token, "complete_experiment", { id, generation: claim.generation }),
		),
	).toStartWith("stale-claim");
	let stored = await request(
		`/api/documents/${documentId}/experiments/${id}`,
		undefined,
		alice.cookie,
	);
	expect(await stored.json()).toMatchObject({
		state: "failed",
		progress: "Stopped from the connector terminal.",
	});
});

test("an investigation whose agent never started may say what it last printed, logged once by the report that fails it, and stored nowhere", async () => {
	let warned = spyOn(console, "warn").mockImplementation(() => {});
	try {
		let { alice, documentId, request, tool, pairPool } = await setup(undefined, {
			app: fakeApp(new Set(["alice", "bob"])).app,
		});
		let connection = await pairPool();
		let id = crypto.randomUUID();
		let path = `/api/documents/${documentId}/experiments`;
		await request(path, { id, brief: "Measure" }, alice.cookie);
		await request(`${path}/${id}/run`, {}, alice.cookie);
		expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
		let claim = text(await tool(connection.token, "claim_experiment", { id }));
		// The claim says this Chopin takes them; an older one refuses a report with lines.
		expect(claim.takesLines).toBe(true);
		let report = {
			id,
			generation: claim.generation,
			error: "Local work failed. Inspect the connector terminal.",
		};
		// Only in their shape and bounds: no more than 5, each one plain line.
		let six = Array.from({ length: 6 }, (_, index) => ({ source: "backend", text: `${index}` }));
		let broken = [{ source: "backend", text: "one\nchopin: FORGED" }];
		for (let lines of [six, broken]) {
			expect(error(await tool(connection.token, "fail_experiment", { ...report, lines })))
				.not.toBe("");
		}
		let lines = [{ source: "launcher", text: "nsenter: cannot open /proc/7/ns/net: No such file" }];
		expect(error(await tool(connection.token, "fail_experiment", { ...report, lines }))).toBe("");
		// The same report again, after a lost answer, and a stale one: neither logs.
		expect(error(await tool(connection.token, "fail_experiment", { ...report, lines }))).toBe("");
		let stale = { ...report, error: "Stopped from the connector terminal.", lines };
		expect(error(await tool(connection.token, "fail_experiment", stale))).toStartWith(
			"stale-claim",
		);
		let stored = await (await request(`${path}/${id}`, undefined, alice.cookie)).json();
		expect(stored).toMatchObject({ state: "failed", progress: report.error });
		expect(JSON.stringify(stored)).not.toContain("nsenter");
		let logged = warned.mock.calls.map(call => call.join(" "))
			.filter(said => said.includes("what it last printed"));
		expect(logged).toEqual([
			`chopin: investigation ${id} of document ${documentId} on machine ${connection.machine} `
			+ "failed to start; what it last printed:\n"
			+ "  launcher: nsenter: cannot open /proc/7/ns/net: No such file",
		]);
	} finally {
		warned.mockRestore();
	}
});

test("a connector that reports its agent's words for a failed investigation, as one before 0.0.63 does, leaves Chopin only their kind", async () => {
	let warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		for (let [shape, words] of Object.entries(providerWordsWithSecrets())) {
			let { alice, documentId, request, tool, pairPool, storage } = await setup(undefined, {
				app: fakeApp(new Set(["alice", "bob"])).app,
			});
			// What is written, as a store keeps it before anything reads it back.
			let written: string[] = [];
			let save = storage.experiments.save.bind(storage.experiments);
			storage.experiments.save = async (value, revision, lease) => {
				written.push(JSON.stringify(value));
				return save(value, revision, lease);
			};
			let connection = await pairPool();
			let id = crypto.randomUUID();
			let path = `/api/documents/${documentId}/experiments`;
			await request(path, { id, brief: "Measure" }, alice.cookie);
			await request(`${path}/${id}/run`, {}, alice.cookie);
			expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
			let claim = text(await tool(connection.token, "claim_experiment", { id }));
			expect(
				error(
					await tool(connection.token, "fail_experiment", {
						id,
						generation: claim.generation,
						error: words,
					}),
				),
			).toBe("");
			let stored = await (await request(`${path}/${id}`, undefined, alice.cookie)).json();
			expect({ shape, progress: stored.progress }).toEqual({
				shape,
				progress: "Its AI provider refused the sign-in or key it was given.",
			});
			let listed = JSON.stringify(await (await request(path, undefined, alice.cookie)).json());
			let told = JSON.stringify(stored) + listed + written.join("\n");
			for (let secret of PROVIDER_SECRETS) {
				expect({ shape, leaked: told.includes(secret) }).toEqual({ shape, leaked: false });
			}
		}
	} finally {
		warn.mockRestore();
	}
});

test("an investigation saved before Chopin checked a failure's words is read back with only their kind", async () => {
	let warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		let { alice, documentId, request, storage, lease } = await setup();
		let id = crypto.randomUUID();
		let path = `/api/documents/${documentId}/experiments`;
		await request(path, { id, brief: "Measure" }, alice.cookie);
		let saved = (await storage.experiments.get(id))!;
		let words = providerWordsWithSecrets().all.slice(0, 2000);
		expect(
			await storage.experiments.save(
				{ ...saved, state: "failed", progress: words, revision: saved.revision + 1 },
				saved.revision,
				lease,
			),
		).toBe(true);
		let stored = await (await request(`${path}/${id}`, undefined, alice.cookie)).json();
		expect(stored.progress).toBe("Its AI provider refused the sign-in or key it was given.");
		for (let secret of PROVIDER_SECRETS) expect(JSON.stringify(stored)).not.toContain(secret);
	} finally {
		warn.mockRestore();
	}
});

test("an investigation's run, retry and view state take only their own fields, and say which didn't fit", async () => {
	let { alice, documentId, request } = await setup(undefined, {
		app: fakeApp(new Set(["alice", "bob"])).app,
	});
	let id = crypto.randomUUID();
	let base = `/api/documents/${documentId}/experiments/${id}`;
	await request(
		`/api/documents/${documentId}/experiments`,
		{ id, brief: "Measure startup" },
		alice.cookie,
	);
	let refusal = async (path: string, body: unknown) => {
		let answer = await request(path, body, alice.cookie);
		return [answer.status, await answer.json()];
	};
	let refused = (said: string) => [400, {
		error: "invalid-request",
		message: `The request doesn't fit this route: ${said}.`,
	}];
	// Run and retry take no fields.
	for (let path of [`${base}/run`, `${base}/retry`]) {
		expect(await refusal(path, { now: true }), path).toEqual(
			refused("it has a field this route doesn't take (it takes no fields)"),
		);
	}
	// A view's state is its view, at most 64 characters, and its patch, read as a selection's.
	let patch = { mutationId: crypto.randomUUID(), expected: {}, set: {} };
	expect(await refusal(`${base}/state`, { view: "v".repeat(65), patch })).toEqual(
		refused("`view` needs at most 64 characters"),
	);
	expect(await refusal(`${base}/state`, { patch })).toEqual(refused("`view` needs a string"));
	expect(await refusal(`${base}/state`, { view: "main", patch, extra: 1 })).toEqual(
		refused("it has a field this route doesn't take (it takes only `view` and `patch`)"),
	);
	expect(await refusal(`${base}/state`, { view: "main", patch: {} })).toEqual(
		refused(
			"`patch.mutationId` needs a string; `patch.expected` needs an object; `patch.set` needs an object",
		),
	);
	// One that fits gets past the refusal to the investigation, which has no views yet.
	let fits = await request(`${base}/state`, { view: "v".repeat(64), patch }, alice.cookie);
	expect([fits.status, (await fits.json()).error]).toEqual([409, "not-ready"]);
});

test("new investigations start from the default branch's head while retries retain their own source", async () => {
	let { alice, documentId, request, tool, pairPool, auth } = await setup(undefined, {
		app: fakeApp(new Set(["alice", "bob"])).app,
	});
	let connection = await pairPool();
	let firstId = crypto.randomUUID();
	let base = `/api/documents/${documentId}/experiments`;
	await request(base, { id: firstId, brief: "First investigation" }, alice.cookie);
	await request(`${base}/${firstId}/run`, {}, alice.cookie);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id: firstId });
	let first = text(await tool(connection.token, "claim_experiment", { id: firstId }));
	expect(first.input.source.commit).toBe("c".repeat(40));
	await tool(connection.token, "fail_experiment", {
		id: firstId,
		generation: first.generation,
		error: "Stopped before finishing.",
	});
	// The repository's default branch moves on.
	auth.github.branchHead = async () => "b".repeat(40);
	let secondId = crypto.randomUUID();
	await request(base, { id: secondId, brief: "New investigation" }, alice.cookie);
	await request(`${base}/${secondId}/run`, {}, alice.cookie);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id: secondId });
	let second = text(await tool(connection.token, "claim_experiment", { id: secondId }));
	expect(second.input.source.commit).toBe("b".repeat(40));
	await tool(connection.token, "fail_experiment", {
		id: secondId,
		generation: second.generation,
		error: "Stopped before finishing.",
	});
	await request(`${base}/${firstId}/retry`, {}, alice.cookie);
	await request(`${base}/${firstId}/run`, {}, alice.cookie);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id: firstId });
	let retried = text(await tool(connection.token, "claim_experiment", { id: firstId }));
	expect(retried.input.source.commit).toBe("c".repeat(40));
	expect(retried.generation).toBe(first.generation + 1);
});

test("a failure report delayed past a retry leaves the next attempt running", async () => {
	let { alice, documentId, request, tool, pairPool, storage } = await setup(undefined, {
		app: fakeApp(new Set(["alice", "bob"])).app,
	});
	let connection = await pairPool();
	let id = crypto.randomUUID();
	let path = `/api/documents/${documentId}/experiments/${id}`;
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`${path}/run`, {}, alice.cookie);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
	let first = text(await tool(connection.token, "claim_experiment", { id }));
	// Hold the first failure's write until the run has been retried and claimed again.
	let save = storage.experiments.save.bind(storage.experiments);
	let held = Promise.withResolvers<void>();
	let release = Promise.withResolvers<void>();
	let holding = true;
	storage.experiments.save = async (value, revision, lease) => {
		if (holding && value.id === id && value.state === "failed") {
			holding = false;
			held.resolve();
			await release.promise;
		}
		return save(value, revision, lease);
	};
	let report = { id, generation: first.generation, error: "The first attempt failed." };
	let delayed = tool(connection.token, "fail_experiment", report);
	await held.promise;
	// The same report, sent again, lands while the first copy is still in flight.
	expect(error(await tool(connection.token, "fail_experiment", report))).toBe("");
	await request(`${path}/retry`, {}, alice.cookie);
	await request(`${path}/run`, {}, alice.cookie);
	let second = text(await tool(connection.token, "claim_experiment", { id }));
	expect(second.generation).toBe(first.generation + 1);
	release.resolve();
	expect(error(await delayed)).toStartWith("stale-claim");
	expect(await storage.experiments.get(id)).toMatchObject({
		state: "running",
		generation: second.generation,
		progress: "",
	});
});

test("a claim interrupts the work of an archived or locked document", async () => {
	let { alice, document, documentId, request, tool, pairPool, lock, runtime, storage } =
		await setup(undefined, { app: fakeApp(new Set(["alice", "bob"])).app });
	let connection = await pairPool();
	async function queued(target: string) {
		let id = crypto.randomUUID();
		await request(`/api/documents/${target}/experiments`, { id, brief: "Measure" }, alice.cookie);
		expect(
			(await request(`/api/documents/${target}/experiments/${id}/run`, {}, alice.cookie))
				.status,
		).toBe(200);
		return id;
	}

	let locked = await queued(documentId);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id: locked });
	lock.locked = true;
	expect(error(await tool(connection.token, "claim_experiment", { id: locked })))
		.toStartWith("invalid-state");
	expect((await runtime.service.store.get(locked))?.state).toBe("interrupted");
	lock.locked = false;

	// Another document's work runs on a pool machine of its own.
	let other = await pairPool("pool-linux-2");
	let second = await document();
	let archived = await queued(second);
	expect(text(await tool(other.token, "wait_for_experiment", {}))).toEqual({ id: archived });
	await storage.channels.archive({ id: second, now: new Date(), lease: await testLease(storage) });
	expect(error(await tool(other.token, "claim_experiment", { id: archived })))
		.toStartWith("invalid-state");
	expect((await runtime.service.store.get(archived))?.state).toBe("interrupted");
});

test("signing out of the browser leaves a pool machine and its run connected", async () => {
	let { alice, documentId, request, tool, pairPool, sessions, config } = await setup(
		undefined,
		{ app: fakeApp(new Set(["alice", "bob"])).app },
	);
	let connection = await pairPool();
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
	let claim = text(await tool(connection.token, "claim_experiment", { id }));
	await sessions.revoke(
		new Request(config.origin, { headers: { cookie: alice.cookie.split(";")[0] } }),
	);
	expect(text(await tool(claim.runToken, "read_experiment", {})).input.id).toBe(id);
	let ping = await request(
		"/connector/mcp",
		{ jsonrpc: "2.0", id: 2, method: "ping" },
		undefined,
		connection.token,
	);
	expect(ping.status).toBe(200);
});

test(
	"a waiting pool machine registers again with its machine token after a server restart and runs the next work",
	async () => {
		// The routes' long poll asks the implementation connector first; this server has no builds. The
		// pool takes someone's run only from what the App read for them.
		let builds = {
			implementations: noBuilds,
			app: fakeApp().app,
		};
		let first = await setup(undefined, builds);
		let paired = await first.auth.machines.pairPool("pool-linux-1");
		let scratch = await mkdtemp(join(tmpdir(), "chopin-restart-"));
		// Where its launches clone org/repo from, as tests reach no GitHub.
		let repositories = join(scratch, "repositories");
		let root = join(repositories, "org", "repo");
		let git = (...args: string[]) => {
			let result = Bun.spawnSync(["git", "-C", root, ...args]);
			if (result.exitCode) throw new Error(result.stderr.toString());
		};
		await mkdir(root, { recursive: true });
		git("init");
		git("config", "user.name", "Fixture");
		git("config", "user.email", "fixture@example.test");
		git("config", "commit.gpgsign", "false");
		git("remote", "add", "origin", "https://github.com/org/repo.git");
		await writeFile(join(root, "README.md"), "fixture");
		git("add", ".");
		git("commit", "-m", "fixture");
		/** The paths the connector asked for, so a second pairing would show. */
		let paths: string[] = [];
		let handler = first.router;
		let serve = (port = 0) =>
			Bun.serve({
				hostname: "127.0.0.1",
				port,
				idleTimeout: 0,
				async fetch(request) {
					paths.push(new URL(request.url).pathname);
					return await handler.handle(request) ?? new Response(null, { status: 404 });
				},
			});
		let server = serve();
		let url = `http://127.0.0.1:${server.port}`;
		// The pool machine was paired once and its token stored, as its pool key leaves it.
		let home = join(scratch, "home");
		await mkdir(home);
		await writeFile(
			join(home, "machine.json"),
			JSON.stringify({
				servers: { [url]: { token: paired.token, label: "pool-linux-1", pool: true } },
			}),
		);
		let connector = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "../../../connector/src/testing/chopin-on-host.ts"),
			"connect",
			"--name",
			"pool-linux-1",
			"--capability",
			"size:8",
			"--",
			"false",
		], {
			env: {
				...process.env,
				CHOPIN_URL: url,
				CHOPIN_HOME: home,
				CHOPIN_TEST_REPOSITORIES: repositories,
				NO_COLOR: "1",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		let output = "";
		for (let stream of [connector.stdout, connector.stderr]) {
			void (async () => {
				for await (let chunk of stream) output += new TextDecoder().decode(chunk);
			})();
		}
		let until = async (done: () => boolean | Promise<boolean>, what: string) => {
			for (let start = Date.now(); !await done();) {
				if (Date.now() - start > 15_000) {
					throw new Error(`Timed out waiting for ${what}:\n${output}`);
				}
				await Bun.sleep(25);
			}
		};
		try {
			await until(() => output.includes("Connected."), "the connector to connect");
			await until(() => paths.at(-1) === "/connector/mcp", "the long poll");
			let before = first.runtime.connections.machine(paired.machine.id).map(value => value.id);
			expect(before).toHaveLength(1);
			// A new process: new routes, connections and credential cache over the same storage, on the
			// same address. Stopping the old one drops the connector's long poll.
			let restarted = await setup({ storage: first.storage, lease: first.lease }, builds);
			let port = server.port;
			await server.stop(true);
			handler = restarted.router;
			paths.length = 0;
			server = serve(port);
			await until(() => output.includes("Reconnected."), "the connector to reconnect");
			let id = crypto.randomUUID();
			let { documentId, request, alice, runtime } = restarted;
			await request(
				`/api/documents/${documentId}/experiments`,
				{ id, brief: "Measure" },
				alice.cookie,
			);
			expect(
				(await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie))
					.status,
			)
				.toBe(200);
			// The agent is `false`, so the run fails as soon as it starts; `running` lasts only as long
			// as its start takes, and its failure report is the stable sign the connector ran it.
			let settled = async () => {
				let state = (await runtime.service.store.get(id))?.state;
				return state !== "queued" && state !== "running";
			};
			await until(settled, "the connector to run the work");
			// Claimed and reported through the connection registered after the restart.
			let claimed = await runtime.service.store.get(id);
			expect(claimed).toMatchObject({ state: "failed", generation: 1 });
			expect(claimed?.connectionId).toBeDefined();
			expect(before).not.toContain(claimed?.connectionId);
			expect(paths).toContain("/api/connector/connections");
			expect(paths.filter(path => path.startsWith("/api/connector/pairings"))).toEqual([]);
			expect(output).not.toContain("?pairing=");
		} finally {
			connector.kill("SIGKILL");
			await connector.exited;
			await server.stop(true);
			await rm(scratch, { recursive: true, force: true });
		}
	},
	30_000,
);

test("only a connector's own requests say what its machine has, and a report storage can't keep fails no call", async () => {
	let { request, pairRunner, storage, runtime, documentId } = await setup(undefined, {
		implementations: noBuilds,
	});
	let paired = await pairRunner(documentId);
	let host = { processors: 12, memoryMib: 31_890, multiVcpu: false };
	let applied = {
		cpus: 12,
		memoryMib: 27_648,
		capped: true,
		agentProcessors: 1,
		agentMemoryMib: 16_384,
	};
	let reporting = {
		...CURRENT,
		[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8",
		...resourcesHeaders({ host, applied }),
	};
	let opened = await (await request(
		"/api/connector/connections",
		{ label: "Laptop", checkouts: [] },
		undefined,
		paired.machineToken,
		reporting,
	)).json();
	let stored = async () => (await storage.machines.get(paired.machine))?.resourceReport;
	expect(await stored()).toEqual({ host, applied });
	let call = (token: string, headers: Record<string, string>, method = "tools/list") =>
		request(
			"/connector/mcp",
			method === "tools/list"
				? { jsonrpc: "2.0", id: 1, method }
				: {
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: method, arguments: {} },
				},
			undefined,
			token,
			headers,
		);

	// A run token is the coding agent's, which its guest can read: what it says of the machine is
	// never taken for the connector's word.
	let runToken = runtime.connections.runToken(
		opened.connection.id,
		documentId,
		crypto.randomUUID(),
		1,
	);
	let forged = resourcesHeaders({
		host: { processors: 512, memoryMib: 4_194_304, multiVcpu: true },
	});
	expect((await call(runToken, { ...CURRENT, ...forged })).status).toBe(200);
	expect(await stored()).toEqual({ host, applied });

	// A report storage can't keep is logged and the call goes on; the next request reports it again.
	let lowered = { ...applied, memoryMib: 4096, agentMemoryMib: 3072 };
	let lowering = { ...CURRENT, ...resourcesHeaders({ host, applied: lowered }) };
	let report = storage.machines.reportResources.bind(storage.machines);
	storage.machines.reportResources = async () => {
		throw new Error("storage is down");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect((await call(opened.token, lowering)).status).toBe(200);
		expect(logged).toHaveBeenCalledWith(
			`chopin: could not record the resources of machine ${paired.machine} -`,
			"storage is down",
		);
	} finally {
		logged.mockRestore();
		storage.machines.reportResources = report;
	}
	expect(await stored()).toEqual({ host, applied });
	expect((await call(opened.token, lowering)).status).toBe(200);
	expect(await stored()).toEqual({ host, applied: lowered });

	// That it holds its launches under one budget, or what it still holds, changes the report on its
	// own, both ways; a run token saying either is never heard.
	let shared = { ...lowered, sharedBudget: true as const };
	let sharing = { ...CURRENT, ...resourcesHeaders({ host, applied: shared }) };
	expect((await call(runToken, sharing)).status).toBe(200);
	expect(await stored()).toEqual({ host, applied: lowered });
	expect((await call(opened.token, sharing)).status).toBe(200);
	expect(await stored()).toEqual({ host, applied: shared });
	let holding = { ...lowered, held: { builds: 1, planners: 0, memoryMib: 4096 } };
	expect(
		(await call(opened.token, { ...CURRENT, ...resourcesHeaders({ host, applied: holding }) }))
			.status,
	)
		.toBe(200);
	expect(await stored()).toEqual({ host, applied: holding });
	expect((await call(opened.token, lowering)).status).toBe(200);
	expect(await stored()).toEqual({ host, applied: lowered });
});

test("only a connector whose agents run in microVMs connects, and why one can't is kept with its machine while it is away", async () => {
	let context = await setup();
	let { router, request, pairPool, tool } = context;
	let paired = await pairPool();
	// It is away: what it says as it connects again is all Chopin hears of it.
	await tool(paired.token, "disconnect_workspace", {});
	let kept = async () => (await storageOf(paired.machine))?.vmProblem;
	let connect = async (extra: Record<string, string>) => {
		let opened = new Request("https://chopin.test/api/connector/connections", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${paired.machineToken}`,
				[CONNECTOR_VERSION_HEADER]: "dev",
				[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8",
				...extra,
			},
			body: JSON.stringify({ label: "pool-linux-1", checkouts: [] }),
		});
		return (await router.handle(opened, new URL(opened.url)))!;
	};
	let current = { [CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max) };
	// A connector from before microVMs ran agents in a process sandbox: it is told what its image
	// needs, whatever it says of them.
	for (
		let older of [
			{ [CONNECTOR_PROTOCOL_HEADER]: "7", [CONNECTOR_SANDBOX_HEADER]: "bubblewrap" },
			{ [CONNECTOR_PROTOCOL_HEADER]: "7" },
			{ [CONNECTOR_PROTOCOL_HEADER]: "7", ...MICROVMS },
		] as Array<Record<string, string>>
	) {
		let refused = await connect(older);
		expect(refused.status).toBe(409);
		let body = await refused.json();
		expect(body.error).toBe(CONNECTOR_UPDATE_REQUIRED);
		expect(body.message).toContain("runs agents outside a sandbox of their own");
		expect(body.message).toContain("Make this pool machine's image again with chopin 0.1.3.");
	}
	// Kept on the machine while it is away, with what its image needs.
	expect(await kept()).toEqual({
		reason: "Its chopin runs agents outside a sandbox of their own.",
		fix: "make its image again with chopin 0.1.3",
	});
	// A current one that says it can't run them is refused, and what it said is kept.
	let unable = await connect({
		...current,
		[CONNECTOR_SANDBOX_HEADER]: "none",
		[CONNECTOR_SANDBOX_REASON_HEADER]: "Your user can't read and write /dev/kvm.",
		[CONNECTOR_SANDBOX_FIX_HEADER]: "sudo usermod -aG kvm $USER",
	});
	expect(unable.status).toBe(409);
	expect((await unable.json()).error).toBe("microvm-required");
	expect(await kept()).toEqual({
		reason: "Your user can't read and write /dev/kvm.",
		fix: "sudo usermod -aG kvm $USER",
	});
	// One that says it runs each in a virtual machine of its own takes no work yet: it is refused,
	// and why is kept on the machine to be shown.
	let virtual = await connect({ ...current, [CONNECTOR_SANDBOX_HEADER]: "vm" });
	expect(virtual.status).toBe(409);
	let refusal = await virtual.json();
	expect(refusal.error).toBe("microvm-required");
	expect(refusal.message).toContain(
		"It runs each agent in a virtual machine of its own, which this Chopin doesn't send work to yet.",
	);
	expect(await kept()).toEqual({
		reason:
			"It runs each agent in a virtual machine of its own, which this Chopin doesn't send work to yet.",
	});
	// One that runs them connects, and clears what was kept.
	expect((await connect({ ...current, ...MICROVMS })).status).toBe(200);
	expect(await kept()).toBeUndefined();
	// So does a Windows machine's, which runs each agent in a Windows session of its own.
	expect(
		(await connect({
			...current,
			[CONNECTOR_SANDBOX_HEADER]: "windows",
			[CONNECTOR_CAPABILITIES_HEADER]: "os:windows,arch:x64,size:8",
		})).status,
	).toBe(200);

	// A paired machine whose connector finds it can't run them tells Chopin before it exits.
	let capability = (body: unknown, token = paired.machineToken) =>
		request("/api/connector/capability", body, undefined, token, CURRENT);
	expect((await capability({ reason: "" })).status).toBe(400);
	expect((await capability({ reason: "x", extra: true })).status).toBe(400);
	expect(
		(await capability({ reason: "macOS has no hypervisor NVX can use." }, "chopin_m_nobody"))
			.status,
	)
		.toBe(401);
	let told = await capability({
		reason: "macOS has no hypervisor NVX can use.\u001b[31m",
	});
	expect(await told.json()).toEqual({ reported: true });
	expect(await kept()).toEqual({ reason: "macOS has no hypervisor NVX can use." });

	async function storageOf(id: string) {
		return await context.storage.machines.get(id);
	}
});

test("an older connector is told to make its pool machine's image again with a release that runs each agent apart, never an older one this server recommends", async () => {
	for (
		let [recommended, named] of [
			// What this server recommends speaks only protocol 7: the first that speaks 8 is named.
			["0.0.31", "0.0.32"],
			["0.0.31-rc.1", "0.0.32"],
			// A release that speaks 8, the first or a later one, is named as it is.
			["0.0.32", "0.0.32"],
			["0.1.3", "0.1.3"],
			// None recommended: the newest release.
			[undefined, undefined],
		] as const
	) {
		let context = await setup(undefined, { connectorVersion: recommended });
		let { router, request, pairPool, tool } = context;
		let paired = await pairPool();
		await tool(paired.token, "disconnect_workspace", {});
		let headers = (version: string, protocol: number) => ({
			"content-type": "application/json",
			authorization: `Bearer ${paired.machineToken}`,
			[CONNECTOR_VERSION_HEADER]: version,
			[CONNECTOR_PROTOCOL_HEADER]: String(protocol),
			[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8",
			...MICROVMS,
		});
		let ask = async (path: string, version: string, protocol: number) => {
			let asked = new Request(`https://chopin.test${path}`, {
				method: "POST",
				headers: headers(version, protocol),
				body: JSON.stringify({ label: "pool-linux-1", checkouts: [] }),
			});
			return (await router.handle(asked, new URL(asked.url)))!;
		};
		let fix = `Make this pool machine's image again with ${
			named ? `chopin ${named}` : "the newest chopin"
		}.`;
		// chopin 0.0.31 speaks protocol 7, which this server takes no work from.
		let older = await ask("/api/connector/connections", "0.0.31", 7);
		expect(older.status).toBe(409);
		expect(await older.json()).toEqual({
			error: CONNECTOR_UPDATE_REQUIRED,
			message: "chopin 0.0.31 runs agents outside a sandbox of their own, and https://chopin.test "
				+ `runs each agent in a sandbox of its own. ${fix}`,
			protocol: CONNECTOR_PROTOCOLS,
			version: named ?? null,
		});
		// One older than the protocols this server speaks at all.
		let oldest = await ask("/api/connector/connections", "0.0.1", CONNECTOR_PROTOCOLS.min - 1);
		expect((await oldest.json()).message).toEndWith(fix);
		// It is kept with the machine while it is away.
		expect((await context.storage.machines.get(paired.machine))?.vmProblem).toEqual({
			reason: "Its chopin 0.0.31 runs agents outside a sandbox of their own.",
			fix: `make its image again with ${named ? `chopin ${named}` : "the newest chopin"}`,
		});
		// And the release this server names, which an older connector asks for.
		expect((await (await request("/api/connector/version")).json()).version).toBe(named ?? null);
	}
});

test("a machine may forget the Planner disk of a document archived, gone or reset since, and keeps every other", async () => {
	let { storage, document, documentId, request, pairPool } = await setup();
	let paired = await pairPool();
	let archived = await document();
	await storage.channels.archive({
		id: archived,
		now: new Date(),
		lease: await testLease(storage),
	});
	let gone = crypto.randomUUID();
	let kept = (documents: unknown, token = paired.machineToken) =>
		request("/api/connector/planner/kept", { documents }, undefined, token, CURRENT);
	let disks = (...ids: string[]) => ids.map(id => ({ id }));
	let answer = await kept(disks(documentId, archived, gone, "octo-org_score_plan", archived));
	expect(answer.status).toBe(200);
	expect(await answer.json()).toEqual({ forget: [archived, gone], reset: [] });
	// A writer resets its Planner: a disk made before, after no reset or an earlier one, goes.
	let reset = await document();
	await storage.channels.markPlannerReset(reset, new Date("2026-01-01T00:00:00.000Z"));
	let first = new Date("2026-01-01T00:00:00.000Z").getTime();
	expect(await (await kept([{ id: reset }, { id: documentId }])).json())
		.toEqual({ forget: [], reset: [reset] });
	expect(await (await kept([{ id: reset, reset: first }])).json())
		.toEqual({ forget: [], reset: [] });
	await storage.channels.markPlannerReset(reset, new Date("2026-01-02T00:00:00.000Z"));
	expect(await (await kept([{ id: reset, reset: first }])).json())
		.toEqual({ forget: [], reset: [reset] });
	expect((await kept(disks(documentId), "chopin_m_nobody")).status).toBe(401);
	expect((await kept("all")).status).toBe(400);
	expect((await kept([documentId])).status).toBe(400);
});

test("the pool's list reports the chopin release each connected machine runs", async () => {
	let { alice, request, pairPool, openPool } = await setup(undefined, { operators: ["alice"] });
	// A source run sends no release version, so there is none to report.
	let paired = await pairPool();
	let list = async () =>
		await (await request("/api/pool/machines", undefined, alice.cookie)).json();
	expect(await list()).toEqual([expect.objectContaining({ id: paired.machine, version: null })]);
	await openPool(paired.machineToken, { [CONNECTOR_VERSION_HEADER]: "0.1.2" });
	expect(await list()).toEqual([expect.objectContaining({ id: paired.machine, version: "0.1.2" })]);
});

test("unpairing with the machine's own token revokes it", async () => {
	let { request, pairPool, openPool } = await setup();
	let paired = await pairPool();
	let unpaired = await request("/api/connector/machine/revoke", {}, undefined, paired.machineToken);
	expect(unpaired.status).toBe(200);
	let reopened = await openPool(paired.machineToken);
	expect((await reopened.json()).error).toBe("machine-revoked");
	let again = await request("/api/connector/machine/revoke", {}, undefined, paired.machineToken);
	expect(again.status).toBe(401);
	expect((await again.json()).error).toBe("machine-revoked");
});

test("a machine checks with its own token that Chopin still accepts it", async () => {
	let { request, pairPool, checked } = await setup();
	let paired = await pairPool();
	let before = checked.length;
	let accepted = await request("/api/connector/machine", undefined, undefined, paired.machineToken);
	expect(accepted.status).toBe(200);
	expect(await accepted.json()).toEqual({ id: paired.machine, label: "pool-linux-1", login: null });
	// The check is cheap: it never asks GitHub about a repository.
	expect(checked.length).toBe(before);
	await request("/api/connector/machine/revoke", {}, undefined, paired.machineToken);
	let revoked = await request("/api/connector/machine", undefined, undefined, paired.machineToken);
	expect(revoked.status).toBe(401);
	expect((await revoked.json()).error).toBe("machine-revoked");
});

test("a machine asks with its own token for a new one, which alone works from its first use", async () => {
	let { request, pairPool, clock } = await setup();
	let paired = await pairPool();
	let check = async (token: string) =>
		(await request("/api/connector/machine", undefined, undefined, token)).status;
	let ask = (token: string) => request("/api/connector/machine/token", {}, undefined, token);
	let early = await ask(paired.machineToken);
	expect(early.status).toBe(429);
	expect(early.headers.get("retry-after")).toBe("30");
	expect(await early.json()).toEqual({ error: "token-rate-limited" });
	clock.offset = 30_000;
	let issued = await ask(paired.machineToken);
	expect(issued.status).toBe(200);
	let { token } = await issued.json();
	expect(token).toMatch(/^chopin_m_[A-Za-z0-9_-]{43}$/);
	expect(await check(paired.machineToken)).toBe(200);
	expect(await check(token)).toBe(200);
	expect(await check(paired.machineToken)).toBe(401);
	expect((await ask(paired.machineToken)).status).toBe(401);
	expect((await ask("chopin_m_" + "A".repeat(43))).status).toBe(401);
	clock.offset = 60_000;
	expect((await ask(token)).status).toBe(200);
});

test("a connector request whose connection ends while its machine is saved as seen is refused, and the connection stays ended", async () => {
	let { request, pairPool, auth, runtime } = await setup();
	let pool = await pairPool();
	let ping = async () => {
		let answer = await request(
			"/connector/mcp",
			{ jsonrpc: "2.0", id: 1, method: "ping" },
			undefined,
			pool.token,
		);
		return answer.status === 200 ? "ok" : (await answer.json()).error;
	};
	expect(await ping()).toBe("ok");
	let seen = auth.machines.seen.bind(auth.machines);
	auth.machines.seen = async machine => {
		// The connection ends, as another request revokes it, while the machine is saved.
		runtime.connections.revoke(pool.connection.id);
		return await seen(machine);
	};
	expect(await ping()).toBe("connection-unavailable");
	auth.machines.seen = seen;
	expect(runtime.connections.get(pool.connection.id)).toBeUndefined();
	expect(await ping()).toBe("connection-unavailable");
});

test("a connection a machine's replaced token opened ends, here and where another process replaced it", async () => {
	for (let elsewhere of [false, true]) {
		let { alice, request, pairPool, openPool, clock, storage, config } = await setup(undefined, {
			operators: ["alice"],
		});
		let stolen = await pairPool();
		let ping = async (token: string) => {
			let answer = await request(
				"/connector/mcp",
				{ jsonrpc: "2.0", id: 1, method: "ping" },
				undefined,
				token,
			);
			return answer.status === 200 ? "ok" : (await answer.json()).error;
		};
		expect(await ping(stolen.token)).toBe("ok");
		clock.offset = 30_000;
		let { token } = await (await request(
			"/api/connector/machine/token",
			{},
			undefined,
			stolen.machineToken,
		)).json();
		expect(await ping(stolen.token)).toBe("ok");
		if (elsewhere) {
			let other = new Machines(storage, () => new Date(Date.now() + clock.offset), {
				key: config.encryptionKey,
			});
			await other.authenticate(token);
		} else {
			let versioned = await openPool(stolen.machineToken, { [CONNECTOR_VERSION_HEADER]: "0.1.2" });
			expect(versioned.status).toBe(200);
			let connected = async () =>
				(await (await request("/api/pool/machines", undefined, alice.cookie)).json())[0].version;
			expect(await connected()).toBe("0.1.2");
			expect((await request("/api/connector/machine", undefined, undefined, token)).status)
				.toBe(200);
			// Ended as the token was replaced, before anything used them.
			expect(await connected()).toBeNull();
		}
		expect(await ping(stolen.token)).toBe("connection-unavailable");
		let reopened = await openPool(token);
		expect(reopened.status).toBe(200);
		expect(await ping((await reopened.json()).token)).toBe("ok");
	}
});

test("a poll that read the machine's token before it was replaced is answered with no work", async () => {
	let replace: (() => Promise<void>) | undefined;
	let offered: string | undefined;
	let { request, pairPool, clock, tool, documentId } = await setup(undefined, {
		implementations: () =>
			({
				...noBuilds(),
				poll: async () => {
					await replace?.();
					replace = undefined;
					return {
						offers: offered ? [{ id: "B_1", kind: "implementation", documentId: offered }] : [],
						busy: false,
					};
				},
			}) as unknown as ImplementationConnector,
	});
	let stolen = await pairPool();
	clock.offset = 30_000;
	let { token } = await (await request(
		"/api/connector/machine/token",
		{},
		undefined,
		stolen.machineToken,
	)).json();
	offered = documentId;
	expect(JSON.stringify(await tool(stolen.token, "wait_for_work", {}))).toContain("B_1");
	replace = async () => {
		await request("/api/connector/machine", undefined, undefined, token);
	};
	let answer = JSON.stringify(await tool(stolen.token, "wait_for_work", {}));
	expect(answer).not.toContain("B_1");
	expect(answer).toContain("connection-unavailable");
});

test("a connection says which coding agent it runs, keeping what it said of its machine, and a word that doesn't fit is refused", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let paired = await context.pairPool();
	let listed = async () =>
		(await (await send(context, "GET", "/api/pool/machines", { cookie: context.alice.cookie }))
			.json())[0];
	let before = await listed();
	expect(before.sandbox).not.toBeNull();
	let said = (body: unknown) =>
		context.request("/api/connector/agent", body, undefined, paired.token);
	let refused = await said({ name: "atomic", flavour: "x" });
	expect([refused.status, (await refused.json()).message]).toEqual([
		400,
		"The request doesn't fit this route: it has a field this route doesn't take (it takes only `name` and `version`).",
	]);
	expect((await said({ name: "atomic", version: "0.12.10" })).status).toBe(200);
	// What the connection said of its machine as it connected stays.
	expect(await listed()).toEqual(before);
});

test("a revoke whose machine token was replaced after it was read revokes nothing", async () => {
	let { request, pairPool, clock, auth } = await setup();
	let paired = await pairPool();
	clock.offset = 30_000;
	let { token } = await (await request(
		"/api/connector/machine/token",
		{},
		undefined,
		paired.machineToken,
	)).json();
	let found = await auth.machines.revoker(paired.machineToken);
	expect(found?.id).toBe(paired.machine);
	expect((await request("/api/connector/machine", undefined, undefined, token)).status).toBe(200);
	expect(await auth.machines.revokePool(found!.id, paired.machineToken)).toBe(false);
	expect((await request("/api/connector/machine", undefined, undefined, token)).status).toBe(200);
	expect(
		(await request("/api/connector/machine/revoke", {}, undefined, paired.machineToken)).status,
	)
		.toBe(401);
	expect((await request("/api/connector/machine", undefined, undefined, token)).status).toBe(200);
});

test("everything a machine's replaced token was handed ends with it, issuer by issuer", async () => {
	let storage = new MemoryStorage();
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let server = new FakeMachineStoreServer();
	let machineStores = new MachineStores({
		storage,
		server,
		clock: () => new Date(),
	});
	let { app, revoked } = fakeApp();
	let context = await setup({ storage, lease }, { app, machineStores });
	let { alice, documentId, request, tool, pairPool, clock, auth, sessions, config } = context;
	let planners = new MachinePlanners({
		machines: auth.machines,
		sessions,
		storage,
		lease: () => lease,
		machineMay: storedMachineMay(storage.machines),
		github: auth.github,
		config,
		clock: () => new Date(Date.now() + clock.offset),
	});
	let launches: string[] = [];
	registerIssuers(
		auth.machines,
		launchIssuers({
			machineEnded: async id => void launches.push(`AI launches ended ${id}`),
			machineTokenReplaced: async id => void launches.push(`AI launches replaced ${id}`),
		}, { machineEnded: async id => void launches.push(`database logins ended ${id}`) }),
	);
	let stolen = await pairPool();
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie);
	expect(text(await tool(stolen.token, "wait_for_experiment", {}))).toEqual({ id });
	text(await tool(stolen.token, "claim_experiment", { id }));
	// Leased to alice's work on the document now.
	let machine = await auth.machines.authenticate(stolen.machineToken);
	let issued: Record<string, () => Promise<() => Promise<void>>> = {
		connections: async () => async () => {
			let ping = await request(
				"/connector/mcp",
				{ jsonrpc: "2.0", id: 1, method: "ping" },
				undefined,
				stolen.token,
			);
			expect((await ping.json()).error).toBe("connection-unavailable");
		},
		"GitHub App tokens": async () => {
			let token = (await (await request(
				"/api/connector/github-token",
				{ repository: "org/repo", purpose: "run", run: id },
				undefined,
				stolen.machineToken,
			)).json()).token as string;
			return async () => expect(await revokedSoon(revoked, [token])).toEqual([token]);
		},
		"Planner credentials and logins": async () => {
			let credential = await planners.issue(machine, documentId, "alice");
			return async () => {
				await Bun.sleep(10);
				expect(
					await storage.plannerCredentials.find(
						new Uint8Array(new Bun.CryptoHasher("sha256").update(credential.token).digest()),
						new Date(),
					),
				)
					.toBeUndefined();
			};
		},
		"AI launches": async () => async () =>
			expect(launches).toContain(`AI launches replaced ${stolen.machine}`),
		"launches' database logins": async () => async () =>
			expect(launches).toContain(`database logins ended ${stolen.machine}`),
	};
	expect(auth.machines.issuers().sort()).toEqual(Object.keys(issued).sort());
	let checks = [];
	for (let issue of Object.values(issued)) checks.push(await issue());
	clock.offset = 30_000;
	let { token } = await (await request(
		"/api/connector/machine/token",
		{},
		undefined,
		stolen.machineToken,
	)).json();
	expect((await request("/api/connector/machine", undefined, undefined, token)).status).toBe(200);
	await Bun.sleep(20);
	for (let check of checks) await check();
});

/**
 * Every POST route under /api/connector, as the route table has them, and what checks the token a
 * machine asked with in the very write each makes for it: a probe of a request whose machine's token
 * is replaced right after it was authenticated, or why none writes anything a token asks for.
 */
/**
 * Every /api/connector route, by method and path. One that takes a machine's token and writes or
 * hands back what that token asks for is probed with each shape of request it takes ("probe");
 * any other says why it needn't be.
 */
const CONNECTOR_ROUTES = {
	"GET /api/connector/version": "no machine token: anyone may ask which release to run",
	"POST /api/connector/pairings": "no machine token: a pairing has none yet",
	"POST /api/connector/pair-challenges": "no machine token: a pairing has none yet",
	"POST /api/connector/register-key-challenges":
		"only returns a challenge through the current-token gate; an outdated token cannot register it",
	"POST /api/connector/register-key":
		"bindPoolImageKey checks the token in the binding update; pool revocation uses the existing token fence",
	"POST /api/connector/connections": "probe",
	"POST /api/connector/agent":
		"no machine token: the connection's, checked by `connector()` as it is used",
	"POST /api/connector/planner": "probe",
	"POST /api/connector/planner/kept": "writes nothing, and hands back only which disks may go",
	"POST /api/connector/planner/failure": "probe",
	"POST /api/connector/planner/fence":
		"writes nothing, and hands back only whether the asking runner's own key's earlier runners have ended (`runnerFence`)",
	"POST /api/connector/mcp-token": "probe",
	"POST /api/connector/ai-launch": "probe",
	"POST /api/connector/ai-launch/end": "only ends a launch",
	"POST /api/connector/github-token": "probe",
	"GET /api/connector/machine":
		"writes nothing, and hands back only the machine's id, label and owner",
	"POST /api/connector/machine/revoke":
		"MachineStore.revoke with its token, which the machine contract checks",
	"POST /api/connector/machine/token": "probe",
	"POST /api/connector/capability": "probe",
	"POST /api/connector/machine-store": "probe",
	"POST /api/connector/repository-store": "probe",
	"POST /api/connector/repository-store/end": "only ends a login",
	"POST /api/connector/snapshot-store": "probe",
	"POST /api/connector/snapshot-store/status": "probe",
	"POST /api/connector/snapshot-store/alias": "probe",
	"POST /api/connector/snapshot-store/rollback": "probe",
	"POST /api/connector/snapshot-probe": "probe",
	"POST /api/connector/base-build":
		"leases only the asking machine as a builder, and hands its job back only while the token is current (`route`)",
	"POST /api/connector/base-build/result":
		"records a base only as the machine's own helper key signed it while it holds the lease; answers only while the token is current (`route`)",
	"POST /api/connector/fork-copy":
		"leases only the asking machine as a copier, and hands its job back only while the token is current (`route`)",
	"POST /api/connector/fork-copy/report":
		"records a copy only as the machine's own helper key signed it while it holds the copy; answers only while the token is current (`route`)",
	"GET /api/connector/machines": "no machine token: a person's browser",
} as const;

test("every connector route writes or hands back what a machine's token asks for only while it is the machine's token, whatever the shape of the request", async () => {
	let source = await Bun.file(join(import.meta.dir, "routes.ts")).text();
	let routes = [...source.matchAll(/route\("(GET|POST)", "(\/api\/connector\/[^"]*)"/g)].map(
		match => `${match[1]} ${match[2]}`,
	);
	expect(routes.sort()).toEqual(Object.keys(CONNECTOR_ROUTES).sort());
	// Each takes a machine's token only through `machineOf`, whose request is answered only while
	// that is still the machine's token (`route`): no shape of request, now or added later, escapes.
	expect(source.match(/auth\.machines\.authenticate\(/g)).toEqual(["auth.machines.authenticate("]);
	expect(source).toContain(
		"function machineOf(request: Request, token = bearer(request)) {\n"
			+ "\t\tlet machine = await machineRefusal(() => auth.machines.authenticate(token));",
	);
	let storage = new MemoryStorage();
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let machineStores = new MachineStores({
		storage,
		server: new FakeMachineStoreServer(),
		clock: () => new Date(),
	});
	let { app, revoked } = fakeApp();
	let ended: string[] = [];
	let launches: string[] = [];
	let held: { planners?: MachinePlanners } = {};
	let {
		alice,
		documentId,
		document,
		request,
		tool,
		pairPool,
		auth,
		sessions,
		config,
		clock,
		runtime,
	} = await setup(
		{ storage, lease },
		{
			app,
			machineStores,
			implementations: () => noBuilds(),
			snapshotStore: fakeSnapshotStore(),
			repositoryStores: {
				// As the store does, a run's login goes out only once its last check passes, and ends if
				// that check doesn't.
				open: async (launch: RepositoryLaunch) => {
					if (launch.slot.kind === "run") {
						let here = false;
						try {
							here = !!await launch.current?.();
						} finally {
							if (!here) ended.push("r_login");
						}
						if (!here) throw new Error("Chopin no longer runs this launch on this machine");
					}
					return { login: "r_login", url: "postgresql://r_login@db/x", password: "p" };
				},
				endSlot: async () => {},
				end: async (_machineId: string, login: string) => void ended.push(login),
				withdrawn: async () => {},
			} as never,
			ai: () =>
				({
					async launch() {
						launches.push("launched");
						return {
							launchId: "launch-1",
							launchToken: "chopin_launch_1",
							grants: [{
								provider: "openai",
								baseUrl: "https://chopin.test/api/v1/ai/openai/v1",
								placeholder: "chopin_ai_1",
								keyVariable: "OPENAI_API_KEY",
							}],
							withheld: [],
						};
					},
					async endHeld() {
						return true;
					},
					async endOwnedBy() {
						return 0;
					},
					async end() {},
				}) as unknown as AiCredentials,
			planners: new Proxy({}, {
				get: (_target, key) => {
					let target = held.planners as unknown as Record<PropertyKey, unknown>;
					let value = target[key];
					return typeof value === "function" ? value.bind(target) : value;
				},
			}),
		} as never,
	);
	held.planners = new MachinePlanners({
		machines: auth.machines,
		sessions,
		storage,
		lease: () => lease,
		machineMay: storedMachineMay(storage.machines),
		github: auth.github,
		config,
	});
	let elsewhere = new Machines(storage, () => new Date(Date.now() + clock.offset), {
		key: new Uint8Array(32).fill(3),
	});
	let authenticate = auth.machines.authenticate.bind(auth.machines);
	let racing: string | undefined;
	auth.machines.authenticate = async (token: string) => {
		let machine = await authenticate(token);
		if (token === racing) {
			racing = undefined;
			let replacement = "chopin_m_"
				+ crypto.randomUUID().replaceAll("-", "").padEnd(43, "R").slice(0, 43);
			await storage.machines.issueToken(machine.id, { tokenHash: machine.tokenHash }, {
				hash: new Uint8Array(new Bun.CryptoHasher("sha256").update(replacement).digest()),
				issuedAt: new Date(),
			});
			await elsewhere.authenticate(replacement);
		}
		return machine;
	};
	type Paired = Awaited<ReturnType<typeof pairPool>>;
	let paired = 0;
	/** A pool machine of its own for each probe. */
	let fresh = () => pairPool(`pool-probe-${++paired}`);
	/** `path` asked with `paired`'s token, which another process replaces right after it is read. */
	let raced = async (path: string, body: unknown, paired?: Paired) => {
		paired ??= await fresh();
		racing = paired.machineToken;
		// It says what it is, as every pool VM does, so the route reaches its write.
		let answer = await request(path, body, undefined, paired.machineToken, POOL_LINUX);
		// Its connection here ends at its next call, as at its connector's next poll, so the line
		// admits no later probe's run to it.
		let ping = { jsonrpc: "2.0", id: 2, method: "ping" };
		await request("/connector/mcp", ping, undefined, paired.token);
		return { paired, status: answer.status, body: await answer.json() };
	};
	/**
	 * A run of alice's on a document of its own, which `paired` takes from the line and claims with
	 * its connection: its id and run credential.
	 */
	let claimed = async (paired: Paired) => {
		let target = await document();
		let id = crypto.randomUUID();
		await request(`/api/documents/${target}/experiments`, { id, brief: "Measure" }, alice.cookie);
		await request(`/api/documents/${target}/experiments/${id}/run`, {}, alice.cookie);
		expect(text(await tool(paired.token, "wait_for_experiment", {}))).toEqual({ id });
		let claim = text(await tool(paired.token, "claim_experiment", { id }));
		return { id, runToken: claim.runToken as string };
	};
	/** A document of alice's whose Planner `paired` takes from the line as it polls. */
	let plannerOn = async (paired: Paired) => {
		let target = await document();
		await runtime.plannerAsked(target, "chat-send", "alice");
		expect(text(await tool(paired.token, "wait_for_work", { planners: [] })).planners)
			.toEqual([expect.objectContaining({ id: target })]);
		return target;
	};
	/** A Planner credential of `paired`'s for a document of alice's whose Planner it runs. */
	let plannerCredential = async (paired: Paired) => {
		let target = await plannerOn(paired);
		let issued = await request(
			"/api/connector/planner",
			{ document: target },
			undefined,
			paired.machineToken,
		);
		expect(issued.status).toBe(200);
		return { document: target, token: (await issued.json()).token as string };
	};
	let refused = async (path: string, body: unknown, paired?: Paired) => {
		let answer = await raced(path, body, paired);
		expect({ status: answer.status, body: answer.body }).toEqual({
			status: 401,
			body: { error: "machine-revoked" },
		});
		return answer;
	};
	let probes: Record<string, Record<string, () => Promise<void>>> = {
		"POST /api/connector/connections": {
			"{repository, commit, label}": async () => {
				let { status } = await raced("/api/connector/connections", {
					repository: "org/repo",
					commit: "a".repeat(40),
					label: "Laptop",
				});
				expect(status).toBe(401);
			},
			"{label, checkouts}": async () => {
				let { status } = await raced("/api/connector/connections", {
					label: "Laptop",
					checkouts: [{ repository: "org/repo", commit: "a".repeat(40) }],
				});
				expect(status).toBe(401);
			},
		},
		"POST /api/connector/planner": {
			"{document}": async () => {
				let paired = await fresh();
				let target = await plannerOn(paired);
				let { status, body } = await raced("/api/connector/planner", { document: target }, paired);
				expect({ status, body }).toEqual({ status: 401, body: expect.anything() });
				expect(await storage.plannerCredentials.forDocument(paired.machine, target, new Date()))
					.toEqual([]);
			},
		},
		"POST /api/connector/planner/failure": {
			"{document}": async () => {
				let { status } = await raced("/api/connector/planner/failure", { document: documentId });
				expect(status).toBe(401);
			},
			"{document, failure}": async () => {
				let { status } = await raced("/api/connector/planner/failure", {
					document: documentId,
					failure: { attempts: 1, how: "exit 1", at: Date.now() },
				});
				expect(status).toBe(401);
			},
		},
		"POST /api/connector/mcp-token": {
			"{planner}": async () => {
				let paired = await fresh();
				await refused(
					"/api/connector/mcp-token",
					{ planner: (await plannerCredential(paired)).token },
					paired,
				);
			},
			"{run}": async () => {
				let paired = await fresh();
				await refused(
					"/api/connector/mcp-token",
					{ run: (await claimed(paired)).runToken },
					paired,
				);
			},
		},
		"POST /api/connector/ai-launch": {
			"{run}": async () => {
				let paired = await fresh();
				let { runToken } = await claimed(paired);
				let before = launches.length;
				await refused("/api/connector/ai-launch", { run: runToken }, paired);
				// The run's claim names the token another process replaced, so nothing is launched.
				expect(launches.length).toBe(before);
			},
		},
		"POST /api/connector/github-token": {
			"{repository, purpose: run, run}": async () => {
				let paired = await fresh();
				let { id } = await claimed(paired);
				let before = revoked.length;
				let { status } = await raced(
					"/api/connector/github-token",
					{ repository: "org/repo", purpose: "run", run: id },
					paired,
				);
				expect(status).toBe(401);
				// The run's claim names the token another process replaced: no token goes out to revoke.
				expect(revoked.length).toBe(before);
			},
			"{repository, purpose: planner, document}": async () => {
				let paired = await fresh();
				let { document: target } = await plannerCredential(paired);
				await refused(
					"/api/connector/github-token",
					{ repository: "org/repo", purpose: "planner", document: target },
					paired,
				);
			},
			"{repository, purpose: check}": async () => {
				await refused("/api/connector/github-token", { repository: "org/repo", purpose: "check" });
			},
		},
		"POST /api/connector/machine/token": {
			"{}": async () => {
				let paired = await fresh();
				clock.offset += 30_000;
				await refused("/api/connector/machine/token", {}, paired);
			},
		},
		"POST /api/connector/capability": {
			"{reason}": async () => {
				let { paired, status } = await raced("/api/connector/capability", { reason: "No KVM." });
				expect(status).toBe(401);
				expect((await storage.machines.get(paired.machine))?.vmProblem).toBeUndefined();
			},
			"{reason, fix}": async () => {
				let { paired, status } = await raced("/api/connector/capability", {
					reason: "No KVM.",
					fix: "Turn on virtualization.",
				});
				expect(status).toBe(401);
				expect((await storage.machines.get(paired.machine))?.vmProblem).toBeUndefined();
			},
		},
		"POST /api/connector/machine-store": {
			"{}": async () => {
				let paired = await fresh();
				expect(
					(await request("/api/connector/machine-store", {}, undefined, paired.machineToken))
						.status,
				)
					.toBe(200);
				await refused("/api/connector/machine-store", {}, paired);
			},
		},
		"POST /api/connector/snapshot-probe": {
			"{}": async () => {
				await refused("/api/connector/snapshot-probe", {});
			},
		},
		"POST /api/connector/snapshot-store/status": {
			"{planner,state}": async () => {
				let paired = await fresh();
				let { token: planner } = await plannerCredential(paired);
				await refused(
					"/api/connector/snapshot-store/status",
					{ planner, state: "restoring" },
					paired,
				);
			},
		},
		"POST /api/connector/snapshot-store": {
			"{planner}": async () => {
				let paired = await fresh();
				let { token: planner } = await plannerCredential(paired);
				await refused("/api/connector/snapshot-store", { planner }, paired);
			},
		},
		"POST /api/connector/snapshot-store/alias": {
			"begin or finish": async () => {
				for (let action of ["begin", "finish"] as const) {
					let paired = await fresh();
					let { token: planner } = await plannerCredential(paired);
					await refused("/api/connector/snapshot-store/alias", {
						planner,
						action,
						...(action === "finish" ? { generation: 3 } : {}),
					}, paired);
				}
			},
		},
		"POST /api/connector/snapshot-store/rollback": {
			"{planner, generation}": async () => {
				let paired = await fresh();
				let { token: planner } = await plannerCredential(paired);
				await refused("/api/connector/snapshot-store/rollback", { planner, generation: 3 }, paired);
			},
		},
		"POST /api/connector/repository-store": {
			"{planner}": async () => {
				let paired = await fresh();
				let { token: planner } = await plannerCredential(paired);
				ended.length = 0;
				await refused("/api/connector/repository-store", { planner }, paired);
				expect(ended).toEqual(["r_login"]);
			},
			"{run}": async () => {
				let paired = await fresh();
				let { runToken } = await claimed(paired);
				ended.length = 0;
				await refused("/api/connector/repository-store", { run: runToken }, paired);
				// The run's claim names the token another process replaced: no login is opened at all.
				expect(ended).toEqual([]);
			},
		},
	};
	let probed = Object.entries(CONNECTOR_ROUTES).filter(([, why]) => why === "probe").map((
		[route],
	) => route);
	expect(Object.keys(probes).sort()).toEqual(probed.sort());
	for (let [route, shapes] of Object.entries(probes)) {
		for (let [shape, probe] of Object.entries(shapes)) {
			try {
				await probe();
			} catch (error) {
				throw new Error(
					`${route} ${shape}: ${error instanceof Error ? error.message : String(error)}`,
					{ cause: error },
				);
			}
		}
	}
});

test("a pending token revokes its machine only while it could still become its token", async () => {
	let { request, pairPool, clock } = await setup();
	let paired = await pairPool();
	let issue = async () =>
		(await (await request("/api/connector/machine/token", {}, undefined, paired.machineToken))
			.json()).token as string;
	let revoke = (token: string) => request("/api/connector/machine/revoke", {}, undefined, token);
	clock.offset = 30_000;
	let expired = await issue();
	clock.offset = 30_000 + 10 * 60_000;
	let refused = await revoke(expired);
	expect(refused.status).toBe(401);
	expect((await refused.json()).error).toBe("machine-revoked");
	expect(
		(await request("/api/connector/machine", undefined, undefined, paired.machineToken)).status,
	)
		.toBe(200);
	let pending = await issue();
	expect((await revoke(pending)).status).toBe(200);
	expect(
		(await request("/api/connector/machine", undefined, undefined, paired.machineToken)).status,
	)
		.toBe(401);
});

test("expired connections cannot be revived by replay", () => {
	let now = 0;
	let connections = new Connections(() => now, undefined, undefined, () => now);
	let result = connections.open(
		{ id: "machine", owner: "alice", login: "alice", autoRun: false },
		"Laptop",
		[{ repository: "org/repo", repositoryId: "repo", commit: "a".repeat(40) }],
	);
	now = 91_000;
	expect(() => connections.lookup(result.token)).toThrow("connection-unavailable");
});

test("a running build keeps its slot on its machine when it moves to a newer connection", () => {
	let connections = new Connections(() => 0);
	let machine = { id: "machine", owner: "alice", login: "alice", autoRun: false };
	let sources = [{ repository: "org/repo", repositoryId: "repo", commit: "a".repeat(40) }];
	let from = connections.open(machine, "Laptop", sources).connection;
	let to = connections.open(machine, "Laptop", sources).connection;
	connections.take(from.id, "doc-a", 1);
	connections.take(to.id, "doc-b", 2);
	connections.rebind(from.id, to, "doc-a", "run-a");
	expect(connections.heldBy(to.id)).toEqual(["doc-a"]);
	// The build that waited still waits for the next free slot.
	expect(connections.queued(to.id)).toEqual(["doc-b"]);
	// After a restart forgot every slot, a running build that renews holds one again, whatever
	// the count, and a build not claimed yet gives back the slot it took meanwhile.
	let restarted = new Connections(() => 0);
	let after = restarted.open(machine, "Laptop", sources).connection;
	restarted.take(after.id, "doc-b", 2);
	restarted.hold(after.id, "doc-a");
	expect(restarted.heldBy(after.id)).toEqual(["doc-a"]);
	expect(restarted.queued(after.id)).toEqual(["doc-b"]);
	expect(restarted.room(after.id)).toBe(false);
});

test("a child document refuses new investigations", async () => {
	let { storage, documentId, request, alice } = await setup();
	let child = crypto.randomUUID();
	await storage.channels.create({
		id: child,
		repositoryId: "repo",
		repositoryOwner: "org",
		repositoryName: "repo",
		parentChannelId: documentId,
		title: "Child",
		createdBy: "alice",
		now: new Date(),
	});
	let refused = await request(
		`/api/documents/${child}/experiments`,
		{ id: crypto.randomUUID(), brief: "Measure startup" },
		alice.cookie,
	);
	expect(refused.status).toBe(409);
	expect((await refused.json()).error).toBe("child-document");
});

test("a stale Ready to run cannot cancel another person's queued run", async () => {
	let { documentId, request, alice, bob, pairPool, runtime } = await setup(undefined, {
		app: fakeApp(new Set(["alice", "bob"])).app,
	});
	await pairPool();
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	let ready = await runtime.service.store.get(id);
	expect(
		(await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie))
			.status,
	).toBe(200);
	// Bob's request reads the record before Alice's Run lands, then writes after it.
	let get = runtime.service.store.get.bind(runtime.service.store);
	let stale = true;
	runtime.service.store.get = async (value: string) => {
		if (stale && value === id) {
			stale = false;
			return structuredClone(ready);
		}
		return get(value);
	};
	let refused = await request(
		`/api/documents/${documentId}/experiments/${id}/cancel`,
		{},
		bob.cookie,
	);
	expect(refused.status).toBe(403);
	expect((await refused.json()).error).toBe("connection-forbidden");
	expect((await get(id))?.state).toBe("queued");
});

/** A connection of `machine` whose connector reports it runs `builds` builds at once. */
function machineConnection(connections: Connections, machine: string, builds?: number) {
	return connections.open(
		{ id: machine, owner: "alice", login: "alice", autoRun: false },
		"Laptop",
		[{ repository: "org/repo", repositoryId: "repo", commit: "a".repeat(40) }],
		builds === undefined ? {} : {
			resources: {
				host: { processors: 8, memoryMib: 32_768, multiVcpu: true },
				applied: {
					cpus: 8,
					memoryMib: 30_720,
					capped: true,
					agentProcessors: 8,
					agentMemoryMib: 16_384,
					builds,
				},
			},
		},
	).connection;
}

test("builds queued behind a connection's build take its place in the order they were asked for", () => {
	let connections = new Connections(() => 0);
	// A connector that reports nothing runs one build at a time.
	let { id } = machineConnection(connections, "machine");
	expect(connections.take(id, "one", 1)).toBe("held");
	expect(connections.take(id, "three", 3)).toBe("queued");
	expect(connections.take(id, "two", 2)).toBe("queued");
	expect(connections.take(id, "two", 2)).toBe("queued");
	expect(connections.take(id, "one", 1)).toBe("held");
	expect(connections.queued(id)).toEqual(["two", "three"]);
	// A queued document that gives up leaves its place without moving the current build.
	connections.release("three");
	connections.take(id, "three", 3);
	connections.release("one");
	expect(connections.heldBy(id)).toEqual(["two"]);
	expect(connections.queued(id)).toEqual(["three"]);
	connections.release("two");
	expect(connections.heldBy(id)).toEqual(["three"]);
	connections.release("three");
	expect(connections.heldBy(id)).toEqual([]);
	expect(connections.queued(id)).toEqual([]);
});

test("a machine runs as many builds at once as its connector reports, and the rest wait", () => {
	let connections = new Connections(() => 0);
	let connection = machineConnection(connections, "machine", 2);
	let { id } = connection;
	expect(connections.take(id, "a", 1)).toBe("held");
	expect(connections.take(id, "b", 2)).toBe("held");
	expect(connections.take(id, "c", 3)).toBe("queued");
	expect(connections.take(id, "d", 4)).toBe("queued");
	expect(connections.place(id, "d")).toEqual({ held: false, ahead: 1, holding: ["a", "b"] });
	connections.release("a");
	expect(connections.heldBy(id)).toEqual(["b", "c"]);
	expect(connections.queued(id)).toEqual(["d"]);
	// Fewer at once holds back what waits and takes no slot from a build that has one.
	connection.about!.resources!.applied!.builds = 1;
	connections.resized(id);
	connections.release("b");
	expect(connections.heldBy(id)).toEqual(["c"]);
	expect(connections.queued(id)).toEqual(["d"]);
	// More at once starts what waits, earliest asked for first, ahead of a newer request.
	connection.about!.resources!.applied!.builds = 3;
	connections.resized(id);
	expect(connections.heldBy(id)).toEqual(["c", "d"]);
	expect(connections.take(id, "e", 5)).toBe("held");
	expect(connections.take(id, "f", 6)).toBe("queued");
});

test("a machine that drains starts no build, and one it was given but hasn't claimed waits", () => {
	let connections = new Connections(() => 0);
	let connection = machineConnection(connections, "machine", 2);
	let { id } = connection;
	expect(connections.take(id, "a", 1)).toBe("held");
	connections.hold(id, "a");
	expect(connections.take(id, "b", 2)).toBe("held");
	connection.about = { ...connection.about, draining: true };
	connections.resized(id);
	// The claimed build runs on; the other gives its slot back, and nothing new takes one.
	expect(connections.heldBy(id)).toEqual(["a"]);
	expect(connections.queued(id)).toEqual(["b"]);
	expect(connections.take(id, "c", 3)).toBe("queued");
	expect(connections.room(id)).toBe(false);
	// It stops draining (its connector restarted): what waits starts again.
	let { draining: _, ...about } = connection.about;
	connection.about = about;
	connections.resized(id);
	expect(connections.heldBy(id)).toEqual(["a", "b"]);
});

test("a newer request waits behind older ones even while a slot is free", () => {
	let connections = new Connections(() => 0);
	let connection = machineConnection(connections, "machine", 1);
	let { id } = connection;
	connections.take(id, "a", 1);
	connections.take(id, "b", 2);
	// The connector reports a second slot only after another request came in.
	connection.about!.resources!.applied!.builds = 2;
	expect(connections.take(id, "c", 3)).toBe("queued");
	expect(connections.heldBy(id)).toEqual(["a", "b"]);
});

test("the slots of a machine are shared by its connections, and a build is on one machine at a time", () => {
	let connections = new Connections(() => 0);
	let older = machineConnection(connections, "machine", 2);
	let newer = machineConnection(connections, "machine", 2);
	let other = machineConnection(connections, "other", 2);
	connections.take(older.id, "a", 1);
	connections.take(newer.id, "b", 2);
	expect(connections.room(newer.id)).toBe(false);
	expect(connections.take(newer.id, "c", 3)).toBe("queued");
	// Another machine's slots are its own.
	expect(connections.take(other.id, "z", 4)).toBe("held");
	expect(connections.newest("machine")?.id).toBe(newer.id);
	// The older connection ends; its build keeps its slot, as the build's own connection says
	// where it runs until it moves.
	connections.revoke(older.id);
	expect(connections.heldBy(newer.id)).toEqual(["a", "b"]);
	expect(connections.endedFor(older.id)).toBeDefined();
	expect(connections.take(older.id, "d", 5)).toBeUndefined();
	connections.release("a");
	expect(connections.heldBy(newer.id)).toEqual(["b", "c"]);
	// A document taken on another machine leaves the first, whose slot goes to what waits there.
	expect(connections.take(other.id, "b", 6)).toBe("held");
	expect(connections.heldBy(newer.id)).toEqual(["c"]);
	expect(connections.heldBy(other.id)).toEqual(["z", "b"]);
});

test("a running build that holds its slot again gives back a slot reserved past the count", () => {
	let connections = new Connections(() => 0);
	let { id } = machineConnection(connections, "machine", 1);
	expect(connections.take(id, "waiting", 2)).toBe("held");
	// After a restart, a running build the startup list missed renews.
	connections.hold(id, "running", 1);
	expect(connections.heldBy(id)).toEqual(["running"]);
	expect(connections.queued(id)).toEqual(["waiting"]);
});

test("a build that existed goes ahead of builds asked for in the same millisecond since", () => {
	let connections = new Connections(() => 0);
	let { id } = machineConnection(connections, "machine", 1);
	// While the builds before a restart are looked for, a new one waits; one found joins ahead of it.
	connections.recovering();
	expect(connections.take(id, "new", 5)).toBe("queued");
	expect(connections.take(id, "found", 5, true)).toBe("queued");
	expect(connections.queued(id)).toEqual(["found", "new"]);
	connections.recovered();
	expect(connections.heldBy(id)).toEqual(["found"]);
	expect(connections.queued(id)).toEqual(["new"]);
	// One that found a slot not claimed yet, taken in the same millisecond, takes it back.
	let other = machineConnection(connections, "other", 1).id;
	expect(connections.take(other, "since", 7)).toBe("held");
	expect(connections.take(other, "moved", 7, true)).toBe("held");
	expect(connections.queued(other)).toEqual(["since"]);
	// A build its connector claimed keeps its slot.
	connections.hold(other, "moved");
	expect(connections.take(other, "later", 7, true)).toBe("queued");
	expect(connections.heldBy(other)).toEqual(["moved"]);
	expect(connections.queued(other)).toEqual(["later", "since"]);
});

test("a machine with no live connection starts nothing until one opens", () => {
	let now = 0;
	let connections = new Connections(() => now);
	let first = machineConnection(connections, "machine", 1);
	connections.take(first.id, "a", 1);
	connections.take(first.id, "b", 2);
	now = 91_000;
	connections.sweep();
	connections.release("a");
	let second = machineConnection(connections, "machine", 1);
	expect(connections.heldBy(second.id)).toEqual(["b"]);
});

test("a spike runs with an image upload and a structured report, and stays out of the list", async () => {
	let { alice, documentId, request, tool, pairPool, runtime, storage } = await setup(undefined, {
		app: fakeApp(new Set(["alice", "bob"])).app,
	});
	let paired = await pairPool();
	let id = crypto.randomUUID();
	await runtime.service.create(documentId, "alice", "Spike brief", id, {
		digest: "sha256:x",
		passage: "Unsure whether this works.",
		callout: "01JAAAAAAAAAAAAAAAAAAAAAAA",
		login: "alice",
		placed: true,
	});
	await runtime.service.authorize(id, paired.connection.id, {
		id,
		documentId,
		requester: "alice",
		authorizer: "alice",
		brief: "Spike brief",
		source: { repositoryId: "repo", repository: "org/repo", commit: "a".repeat(40) },
		context: "# Context",
	});
	let listed =
		await (await request(`/api/documents/${documentId}/experiments`, undefined, alice.cookie))
			.json();
	expect(listed.experiments).toEqual([]);
	expect(text(await tool(paired.token, "wait_for_experiment", {}))).toEqual({ id });
	let claim = text(await tool(paired.token, "claim_experiment", { id }));
	expect(claim.spike).toBe(true);
	// The connector names the run by its passage rather than the internal spike brief.
	expect(claim.passage).toBe("Unsure whether this works.");
	let tools = await (await request(
		"/connector/mcp",
		{ jsonrpc: "2.0", id: 1, method: "tools/list" },
		undefined,
		claim.runToken,
	)).json();
	let names = tools.result.tools.map((item: { name: string }) => item.name);
	expect(names).toContain("submit_spike_result");
	// A spike reports only its short structured result, never a full investigation result.
	expect(names).not.toContain("submit_investigation_result");
	expect(names).not.toContain("submit_experiment_result");
	for (let name of ["submit_investigation_result", "submit_experiment_result"]) {
		expect(error(await tool(claim.runToken, name, { result: { report: "# Hi\n" } })))
			.toContain("tool-forbidden");
	}
	expect((await runtime.service.store.get(id))?.spike?.startedAt).toBeNumber();
	let png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
	let uploaded = text(
		await tool(claim.runToken, "upload_investigation_image", {
			data: png.toString("base64"),
			mimeType: "image/png",
		}),
	);
	expect(uploaded.path).toMatch(/^\/images\/[0-9a-f]{64}\.png$/);
	let missing = `/images/${"b".repeat(64)}.png`;
	expect(
		error(
			await tool(claim.runToken, "submit_spike_result", {
				headline: "It works",
				findings: ["Yes."],
				recommendation: "Ship.",
				images: [missing],
			}),
		),
	).toContain("missing-image");
	expect(
		error(
			await tool(claim.runToken, "submit_spike_result", {
				headline: "It works",
				findings: ["Pointer events fire.", "Latency is fine."],
				recommendation: "Ship it.",
				images: [uploaded.path],
			}),
		),
	).toBe("");
	await tool(paired.token, "complete_experiment", { id, generation: claim.generation });
	let value = await runtime.service.store.get(id);
	expect(value?.state).toBe("completed");
	expect(value?.result?.report).toContain("**It works**");
	expect(value?.result?.report).toContain(uploaded.path);
	// A spike lands only as its callout: completing it never publishes a child document.
	expect(value?.childId).toBeUndefined();
	expect(await storage.channels.children(documentId, 10)).toEqual([]);
});

test("a run on a pool machine uploads its screenshots as whoever asked for it", async () => {
	let { alice, documentId, request, tool, storage, auth } = await setup(undefined, {
		app: fakeApp().app,
	});
	let { token: machineToken } = await auth.machines.pairPool("pool-linux-1");
	let opened = await (await request(
		"/api/connector/connections",
		{ label: "pool-linux-1", checkouts: [] },
		undefined,
		machineToken,
		POOL_LINUX,
	)).json();
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie);
	expect(text(await tool(opened.token, "wait_for_experiment", {}))).toEqual({ id });
	let claim = text(await tool(opened.token, "claim_experiment", { id }));
	let png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
	let uploaded = text(
		await tool(claim.runToken, "upload_investigation_image", {
			data: png.toString("base64"),
			mimeType: "image/png",
		}),
	);
	let sha256 = uploaded.path.slice("/images/".length).split(".")[0];
	expect((await storage.images.get(documentId, sha256))?.uploadedBy).toBe("alice");
});

test("a manual investigation uploads screenshots and publishes them in its report", async () => {
	let { alice, documentId, request, tool, pairPool, storage } = await setup(undefined, {
		app: fakeApp(new Set(["alice", "bob"])).app,
	});
	let paired = await pairPool();
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie);
	expect(text(await tool(paired.token, "wait_for_experiment", {}))).toEqual({ id });
	let claim = text(await tool(paired.token, "claim_experiment", { id }));
	let tools = await (await request(
		"/connector/mcp",
		{ jsonrpc: "2.0", id: 1, method: "tools/list" },
		undefined,
		claim.runToken,
	)).json();
	let names = tools.result.tools.map((item: { name: string }) => item.name);
	expect(names).toContain("upload_investigation_image");
	expect(names).not.toContain("submit_spike_result");
	// Its base64 exceeds the ordinary request limit but remains below the image byte limit.
	let png = Buffer.alloc(900_000);
	png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	let uploaded = text(
		await tool(claim.runToken, "upload_investigation_image", {
			data: png.toString("base64"),
			mimeType: "image/png",
		}),
	);
	expect(uploaded.path).toMatch(/^\/images\/[0-9a-f]{64}\.png$/);
	let sha256 = uploaded.path.slice("/images/".length).split(".")[0];
	expect((await storage.images.get(documentId, sha256))?.bytes).toEqual(new Uint8Array(png));
	let result = { ...performance, report: `# Header\n\n![Real header](${uploaded.path})\n` };
	expect(error(await tool(claim.runToken, "submit_investigation_result", { result }))).toBe("");
	await tool(paired.token, "complete_experiment", { id, generation: claim.generation });
	let saved = await storage.experiments.get(id);
	expect(saved?.state).toBe("completed");
	expect(saved?.childId).toBeString();
	expect(saved?.result?.report).toContain(uploaded.path);
	let large = await request(
		"/connector/mcp",
		{
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "read_experiment", arguments: { padding: "x".repeat(1_200_000) } },
		},
		undefined,
		claim.runToken,
	);
	expect((await large.json()).error).toBe("request-too-large");
});

test("a spike uploads at most three images and cites only its own", async () => {
	let { documentId, tool, pairPool, runtime, storage } = await setup(undefined, {
		app: fakeApp(new Set(["alice", "bob"])).app,
	});
	let paired = await pairPool();
	let id = crypto.randomUUID();
	await runtime.service.create(documentId, "alice", "Spike brief", id, {
		digest: "sha256:x",
		passage: "Unsure whether this works.",
		callout: "01JAAAAAAAAAAAAAAAAAAAAAAA",
		login: "alice",
		placed: true,
	});
	await runtime.service.authorize(id, paired.connection.id, {
		id,
		documentId,
		requester: "alice",
		authorizer: "alice",
		brief: "Spike brief",
		source: { repositoryId: "repo", repository: "org/repo", commit: "a".repeat(40) },
		context: "# Context",
	});
	expect(text(await tool(paired.token, "wait_for_experiment", {}))).toEqual({ id });
	let claim = text(await tool(paired.token, "claim_experiment", { id }));
	let upload = (seed: number) =>
		tool(claim.runToken, "upload_investigation_image", {
			data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, seed]).toString("base64"),
			mimeType: "image/png",
		});
	// Parallel uploads in one run must all count, and the cap must hold across them.
	let results = await Promise.all([1, 2, 3, 4].map(upload));
	expect(results.filter(result => error(result).includes("image-limit"))).toHaveLength(1);
	let seeds = [1, 2, 3, 4].filter((_seed, index) => !error(results[index]));
	let paths: string[] = seeds.map(seed => text(results[seed - 1]).path);
	expect(paths).toHaveLength(3);
	expect(text(await upload(seeds[0])).path).toBe(paths[0]);
	expect(error(await upload(5))).toContain("image-limit");
	let foreign = "c".repeat(64);
	await storage.images.put({
		channelId: documentId,
		sha256: foreign,
		mimeType: "image/png",
		bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		uploadedBy: "bob",
		now: new Date(),
	});
	let submit = (images: string[]) =>
		tool(claim.runToken, "submit_spike_result", {
			headline: "It works",
			findings: ["Yes."],
			recommendation: "Ship.",
			images,
		});
	expect(error(await submit([`/images/${foreign}.png`]))).toContain("missing-image");
	expect(error(await submit(paths))).toBe("");
});

test("a spike still running 20 minutes after its claim is interrupted", async () => {
	let { documentId, tool, pairPool, runtime } = await setup(undefined, {
		app: fakeApp(new Set(["alice", "bob"])).app,
	});
	let paired = await pairPool();
	let id = crypto.randomUUID();
	await runtime.service.create(documentId, "alice", "Spike brief", id, {
		digest: "sha256:y",
		passage: "Unsure whether this works.",
		callout: "01JBBBBBBBBBBBBBBBBBBBBBBB",
		login: "alice",
		placed: true,
	});
	await runtime.service.authorize(id, paired.connection.id, {
		id,
		documentId,
		requester: "alice",
		authorizer: "alice",
		brief: "Spike brief",
		source: { repositoryId: "repo", repository: "org/repo", commit: "a".repeat(40) },
		context: "# Context",
	});
	expect(text(await tool(paired.token, "wait_for_experiment", {}))).toEqual({ id });
	text(await tool(paired.token, "claim_experiment", { id }));
	await runtime.sweep();
	expect((await runtime.service.store.get(id))?.state).toBe("running");
	await runtime.service.mutate(id, value => {
		value.spike!.startedAt = Date.now() - 21 * 60_000;
	});
	await runtime.sweep();
	let value = await runtime.service.store.get(id);
	expect(value?.state).toBe("interrupted");
	expect(value?.progress).toContain("20-minute limit");
});

test("a connector outside the supported protocol range is refused with the command that fixes it", async () => {
	let context = await setup(undefined, { app: fakeApp().app });
	let { alice, request, pairPool, openPool } = context;
	let { min, max } = CONNECTOR_PROTOCOLS;
	let headers = (version: string, protocol: number) => ({
		[CONNECTOR_VERSION_HEADER]: version,
		[CONNECTOR_PROTOCOL_HEADER]: String(protocol),
	});
	let source = { repository: "org/repo", commit: "a".repeat(40), label: "Laptop" };
	let initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
	let mcp = (token: string, extra: Record<string, string>) =>
		request("/connector/mcp", initialize, undefined, token, extra);
	// A /connector.js from before the check sends neither header. It speaks protocol 1, which
	// pairs a checkout rather than a machine, so it must download this server's connector again.
	let paired = await pairPool();
	for (
		let legacy of [
			await request("/api/connector/pairings", source, undefined, undefined, {}),
			await mcp(paired.token, {}),
		]
	) {
		expect(legacy.status).toBe(409);
		let body = await legacy.json();
		expect(body.error).toBe(CONNECTOR_UPDATE_REQUIRED);
		expect(body.message).toContain("connector protocol 1");
		expect(body.message).toContain(
			"curl -fsSL https://chopin.test/connector.js -o ~/.chopin/connector.js",
		);
	}

	// In range: connecting and connector calls all go through.
	let current = { ...headers("0.2.0", max), ...MICROVMS };
	let machine = paired.machineToken;
	let opened = await openPool(machine, current);
	expect(opened.status).toBe(200);
	let { token } = await opened.json();
	for (let protocol of [2, 5, 6]) {
		expect((await mcp(token, headers("0.2.0", protocol))).status).toBe(200);
	}

	// Too old or too new: each connector route refuses, even with a valid token, and says why.
	for (
		let [version, protocol, fix] of [
			// Both directions name the exact release this server recommends, a downgrade if need be.
			["0.0.1", min - 1, "Make this pool machine's image again with chopin 0.1.3."],
			["9.0.0", max + 1, "Make this pool machine's image again with chopin 0.1.3."],
			// A script without a release version is fixed by downloading this server's connector again.
			["dev", min - 1, "curl -fsSL https://chopin.test/connector.js -o ~/.chopin/connector.js"],
		] as const
	) {
		let refused = [
			await request(
				"/api/connector/pairings",
				source,
				undefined,
				undefined,
				headers(version, protocol),
			),
			await request(
				"/api/connector/connections",
				source,
				undefined,
				machine,
				headers(version, protocol),
			),
			await request(
				"/api/connector/machine/revoke",
				{},
				undefined,
				machine,
				headers(version, protocol),
			),
			await mcp(token, headers(version, protocol)),
		];
		for (let response of refused) {
			expect(response.status).toBe(409);
			let body = await response.json();
			expect(body).toMatchObject({
				error: CONNECTOR_UPDATE_REQUIRED,
				protocol: { min, max },
				version: "0.1.3",
			});
			expect(body.message).toContain(`connector protocol ${protocol}`);
			expect(body.message).toContain(`protocol ${min === max ? min : `${min} to ${max}`}`);
			expect(body.message).toContain(fix);
		}
	}
	// The refusals left the paired machine and its connection alone.
	expect((await mcp(token, current)).status).toBe(200);

	// The agent itself reaches a run over HTTP MCP with the run token and no connector headers.
	let { documentId } = context;
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie);
	// The pool machine takes it from the line and claims it, on its newest connection.
	expect(text(await context.tool(token, "wait_for_experiment", {}))).toEqual({ id });
	let { runToken } = text(await context.tool(token, "claim_experiment", { id }));
	expect((await mcp(runToken, {})).status).toBe(200);
});

test("the connector versions this server wants are public", async () => {
	let { request } = await setup();
	let response = await request("/api/connector/version");
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		protocol: CONNECTOR_PROTOCOLS,
		version: "0.1.3",
		gitRelay: true,
		poolMachineDeleted: true,
		poolVmScaleSet: true,
	});
});

test("a poll woken because the server is stopping answers at once with no work, and asks the pool nothing more", async () => {
	let polls = 0;
	let offered: string | undefined;
	let { pairPool, tool, documentId, runtime } = await setup(undefined, {
		implementations: () =>
			({
				...noBuilds(),
				poll: async () => {
					polls++;
					return {
						offers: offered ? [{ id: "B_1", kind: "implementation", documentId: offered }] : [],
						busy: false,
					};
				},
			}) as unknown as ImplementationConnector,
	});
	let paired = await pairPool();
	let waiting = tool(paired.token, "wait_for_work", {});
	while (polls < 1) await Bun.sleep(1);
	await Bun.sleep(5);
	// Work arrives while it waits, unannounced, and then the server stops its waits on its way out.
	offered = documentId;
	runtime.connections.stopWaiting();
	let answer = text(await waiting);
	expect(answer).toMatchObject({ waiting: true });
	expect(answer.id).toBeUndefined();
	expect(polls).toBe(1);
});

test("stopping the waits wakes every connector that waits for work, and none waits again", async () => {
	let connections = new Connections(() => 0);
	let machine = { id: "machine", owner: "alice", login: "alice", autoRun: false };
	let { connection } = connections.open(machine, "Laptop", [
		{ repository: "org/repo", repositoryId: "repo", commit: "a".repeat(40) },
	]);
	let controller = new AbortController();
	let waiting = connections.wait(connection, controller.signal);
	let ended = false;
	void waiting.then(() => ended = true);
	await Bun.sleep(5);
	expect(ended).toBe(false);
	connections.stopWaiting();
	await waiting;
	let started = Date.now();
	await connections.wait(connection, controller.signal);
	expect(Date.now() - started).toBeLessThan(100);
});

/**
 * A GitHub App installed on org/repo that can push, whose bot is `test[bot]`, who may push, and who
 * may read it as GitHub tells the App (`readers`, those who may push unless said).
 */
function fakeApp(pushers = new Set(["alice"]), readers = pushers) {
	let minted: Record<string, string>[] = [];
	let revoked: string[] = [];
	let app: GitHubApp = {
		installation: async (owner, name) =>
			`${owner}/${name}` === "org/repo"
				? {
					id: "7",
					suspended: false,
					permissions: { contents: "write", pull_requests: "write", metadata: "read" },
				}
				: undefined,
		token: async (_installation, _name, permissions) => {
			minted.push(permissions);
			return { token: `ghs_${minted.length}`, expiresAt: Date.now() + 3_600_000, permissions };
		},
		writeToken: async (_installation, _repository, permissions) => {
			minted.push(permissions);
			return { token: `ghs_${minted.length}`, expiresAt: Date.now() + 3_600_000, permissions };
		},
		repositoryNumber: async () => 4321,
		revoke: async token => void revoked.push(token),
		account: async (_token, login) =>
			login === "test[bot]"
				? { login, id: 900, nodeId: "BOT" }
				: { login, id: login === "alice" ? 11 : 12, nodeId: login },
		canPush: async (_token, _owner, _name, login) => pushers.has(login),
		memberOf: async () => undefined,
		repositoryFor: async (_token, owner, name, person) => ({
			id: name,
			owner,
			name,
			fullName: `${owner}/${name}`,
			private: true,
			url: `https://github.test/${owner}/${name}`,
			defaultBranch: "main",
			permissions: {
				pull: readers.has(person.login),
				push: pushers.has(person.login),
				admin: false,
			},
		}),
	};
	return { app, minted, revoked };
}

test("a protocol 7 connector gets the App's token for the run it claimed, as the bot", async () => {
	let { app, minted } = fakeApp();
	let { alice, documentId, request, tool, pairPool } = await setup(undefined, { app });
	let connection = await pairPool();
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie);
	text(await tool(connection.token, "claim_experiment", { id }));
	// What Chopin read the repository with, for where the run starts, is never handed out.
	let read = minted.length;
	let token = (body: unknown) =>
		request("/api/connector/github-token", body, undefined, connection.machineToken);
	let issued = await token({ repository: "org/repo", purpose: "run", run: id });
	expect(issued.status).toBe(200);
	expect(await issued.json()).toMatchObject({
		token: `ghs_${read + 1}`,
		kind: "installation",
		permissions: { contents: "write", pull_requests: "write" },
		identity: { login: "test[bot]", email: "900+test[bot]@users.noreply.github.com" },
		starter: { login: "alice", email: "11+alice@users.noreply.github.com" },
	});
	let unknown = await token({ repository: "org/repo", purpose: "run", run: crypto.randomUUID() });
	expect(unknown.status).toBe(409);
	expect(await unknown.json()).toMatchObject({ error: "run-unknown" });
	let elsewhere = await token({ repository: "org/other", purpose: "run", run: id });
	expect(await elsewhere.json()).toMatchObject({ error: "run-unknown" });
	expect(await (await token({ repository: "org/repo", purpose: "check" })).json()).toEqual({
		ok: true,
	});
	expect(minted).toHaveLength(read + 1);
	// A run names what it is for; one with no purpose is an older connector's, which names nothing.
	expect(await (await token({ repository: "org/repo", run: id })).json()).toMatchObject({
		error: "invalid-request",
	});
});

test("a build's token goes only to the build's machine, for whoever asked for it", async () => {
	let { app } = fakeApp(new Set(["bob"]));
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { storage, request, pairRunner } = await setup(undefined, {
		app,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	// The build's document, in the repository Chopin recorded for it.
	await storage.channels.create({
		id: "D",
		repositoryId: "repo",
		repositoryOwner: "org",
		repositoryName: "repo",
		title: "D",
		createdBy: "alice",
		now: new Date(),
	});
	let connection = await pairRunner("D", "bob");
	builds.set("D bob-build", {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	builds.set("D alice-build", {
		repository: "org/repo",
		starter: "alice",
		machineId: connection.machine,
	});
	builds.set("D other-build", { repository: "org/repo", starter: "bob", machineId: "M_other" });
	// Waiting in the line, on no machine: being its document's runner isn't enough.
	builds.set("D queued-build", { repository: "org/repo", starter: "bob" });
	let token = (run: string, document?: string) =>
		request(
			"/api/connector/github-token",
			{ repository: "org/repo", purpose: "run", run, ...(document ? { document } : {}) },
			undefined,
			connection.machineToken,
		).then(response => response.json());
	expect(await token("bob-build", "D")).toMatchObject({ starter: { login: "bob" } });
	expect(await token("bob-build")).toMatchObject({ error: "run-unknown" });
	expect(await token("other-build", "D")).toMatchObject({ error: "run-unknown" });
	expect(await token("queued-build", "D")).toMatchObject({ error: "run-unknown" });
	expect(await token("alice-build", "D")).toMatchObject({
		error: "starter-cannot-push",
		message: "alice can't push to org/repo, so their run there gets no token.",
	});
});

test("a build taken back from its machine while that machine's token is read again gets no token, and the one minted is revoked", async () => {
	let { app, minted, revoked } = fakeApp(new Set(["bob"]));
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { storage, request, pairRunner } = await setup(undefined, {
		app,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	await storage.channels.create({
		id: "D",
		repositoryId: "repo",
		repositoryOwner: "org",
		repositoryName: "repo",
		title: "D",
		createdBy: "bob",
		now: new Date(),
	});
	let connection = await pairRunner("D", "bob");
	builds.set("D build", { repository: "org/repo", starter: "bob", machineId: connection.machine });
	// Once its token is minted, the next read of the machine's token finds the build back in the
	// line: nothing read after that may hand the token out.
	let read = storage.machines.get.bind(storage.machines);
	storage.machines.get = async id => {
		if (minted.length) builds.set("D build", { repository: "org/repo", starter: "bob" });
		return await read(id);
	};
	let issued = await request(
		"/api/connector/github-token",
		{ repository: "org/repo", purpose: "run", run: "build", document: "D" },
		undefined,
		connection.machineToken,
	);
	expect(await issued.json()).toMatchObject({ error: "run-unknown" });
	// Revoked at GitHub in the background, at once.
	for (let tries = 0; !revoked.length && tries < 100; tries++) await Bun.sleep(5);
	expect(revoked).toEqual([`ghs_${minted.length}`]);
});

test("a machine whose token is replaced while its build's placement is read gets no token, and the one minted is revoked", async () => {
	let { app, minted, revoked } = fakeApp(new Set(["bob"]));
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let replaced = false;
	let { storage, request, pairRunner } = await setup(undefined, {
		app,
		implementations: () =>
			({
				build: async (document: string, id: string) => {
					// Read once the token is minted: the machine's token is replaced meanwhile.
					if (minted.length) replaced = true;
					return builds.get(`${document} ${id}`);
				},
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	await storage.channels.create({
		id: "D",
		repositoryId: "repo",
		repositoryOwner: "org",
		repositoryName: "repo",
		title: "D",
		createdBy: "bob",
		now: new Date(),
	});
	let connection = await pairRunner("D", "bob");
	builds.set("D build", { repository: "org/repo", starter: "bob", machineId: connection.machine });
	let readWithRefusal = storage.machines.getWithRefusal.bind(storage.machines);
	storage.machines.getWithRefusal = async (id, userId) => {
		let found = await readWithRefusal(id, userId);
		return found.machine && replaced
			? {
				...found,
				machine: { ...found.machine, tokenIssuedAt: new Date(), tokenHash: new Uint8Array(32) },
			}
			: found;
	};
	let issued = await request(
		"/api/connector/github-token",
		{ repository: "org/repo", purpose: "run", run: "build", document: "D" },
		undefined,
		connection.machineToken,
	);
	expect(issued.status).toBe(401);
	expect(await issued.json()).toMatchObject({ error: "machine-revoked" });
	// Revoked at GitHub in the background, at once.
	for (let tries = 0; !revoked.length && tries < 100; tries++) await Bun.sleep(5);
	expect(revoked).toEqual([`ghs_${minted.length}`]);
});

test("a build that stops as usual during the last read of its machine's token gets no token, and the one minted is revoked", async () => {
	let { app, minted, revoked } = fakeApp(new Set(["bob"]));
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { storage, request, pairRunner, runtime } = await setup(undefined, {
		app,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	await storage.channels.create({
		id: "D",
		repositoryId: "repo",
		repositoryOwner: "org",
		repositoryName: "repo",
		title: "D",
		createdBy: "bob",
		now: new Date(),
	});
	let connection = await pairRunner("D", "bob");
	builds.set("D build", { repository: "org/repo", starter: "bob", machineId: connection.machine });
	// The machine's token is read twice once the token is minted, around the build's record; the
	// build stops as usual during the second read, after its record was found on the machine.
	let read = storage.machines.getWithRefusal.bind(storage.machines);
	let reads = 0;
	storage.machines.getWithRefusal = async (id, userId) => {
		reads++;
		builds.delete("D build");
		runtime.buildEnded("D", "build");
		return await read(id, userId);
	};
	let issued = await request(
		"/api/connector/github-token",
		{ repository: "org/repo", purpose: "run", run: "build", document: "D" },
		undefined,
		connection.machineToken,
	);
	expect(reads).toBe(1);
	expect(await issued.json()).toMatchObject({ error: "run-unknown" });
	for (let tries = 0; !revoked.length && tries < 100; tries++) await Bun.sleep(5);
	expect(revoked).toEqual([`ghs_${minted.length}`]);
});

test("a build whose starter GitHub refuses while its token is minted gets no token, and the one minted is revoked", async () => {
	for (let signedInAgain of [false, true]) {
		let { app, minted, revoked } = fakeApp(new Set(["bob"]));
		let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
		let { storage, request, pairRunner } = await setup(undefined, {
			app,
			implementations: () =>
				({
					build: async (document: string, id: string) => builds.get(`${document} ${id}`),
					going: async () => [],
					place: async () => {},
					connected: async () => {},
				}) as unknown as ImplementationConnector,
		});
		await storage.channels.create({
			id: "D",
			repositoryId: "repo",
			repositoryOwner: "org",
			repositoryName: "repo",
			title: "D",
			createdBy: "bob",
			now: new Date(),
		});
		let connection = await pairRunner("D", "bob");
		builds.set("D build", {
			repository: "org/repo",
			starter: "bob",
			machineId: connection.machine,
		});
		// Another server stores GitHub's refusal of bob while this one mints the build's token, and
		// may hear bob sign in again before the token would go out, which lifts the refusal.
		let writeToken = app.writeToken.bind(app);
		app.writeToken = async (...args) => {
			let token = await writeToken(...args);
			let at = new Date();
			expect(await storage.githubRefusals.refuse("bob", at, at)).toBe(true);
			if (signedInAgain) {
				await storage.githubRefusals.signedIn("bob", new Date(at.getTime() + 1));
				expect(await storage.githubRefusals.refusedAt("bob")).toBeUndefined();
			}
			return token;
		};
		let issued = await request(
			"/api/connector/github-token",
			{ repository: "org/repo", purpose: "run", run: "build", document: "D" },
			undefined,
			connection.machineToken,
		);
		expect(await issued.json(), `signed in again: ${signedInAgain}`).toMatchObject({
			error: "starter-cannot-push",
		});
		for (let tries = 0; !revoked.length && tries < 100; tries++) await Bun.sleep(5);
		expect(revoked).toEqual([`ghs_${minted.length}`]);
	}
});

test("a run gets no token once Chopin can't vouch for its starter, signed out", async () => {
	let members = new Map<string, boolean>();
	let { app } = fakeApp(new Set(["bob"]));
	app.memberOf = async (_organization, login) => members.get(login);
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { storage, bob, request, pairRunner, sessions } = await setup(undefined, {
		app,
		// bob was taken off the list of people; an organization still admits its members.
		allowed: { users: ["alice"], organizations: ["org"] },
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	// The build's document, in the repository Chopin recorded for it.
	await storage.channels.create({
		id: "D",
		repositoryId: "repo",
		repositoryOwner: "org",
		repositoryName: "repo",
		title: "D",
		createdBy: "alice",
		now: new Date(),
	});
	let connection = await pairRunner("D", "bob");
	builds.set("D bob-build", {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let token = () =>
		request(
			"/api/connector/github-token",
			{ repository: "org/repo", purpose: "run", run: "bob-build", document: "D" },
			undefined,
			connection.machineToken,
		).then(response => response.json());
	// His live sign-in here vouches for him, as every sign-in is rechecked.
	expect(await token()).toMatchObject({ starter: { login: "bob" } });
	await sessions.end(bob.id);
	// Signed out, where the App can't read the organization's members: he is asked to sign in again.
	expect(await token()).toMatchObject({
		error: "starter-cannot-push",
		message: expect.stringContaining("sign in to Chopin again"),
	});
	members.set("bob", false);
	expect(await token()).toMatchObject({
		error: "starter-cannot-push",
		message: expect.stringContaining("is no longer admitted"),
	});
	members.set("bob", true);
	expect(await token()).toMatchObject({ starter: { login: "bob" } });
});

test("a signed-out person's run gets a token only while an allowed team still has them", async () => {
	let members = new Map<string, boolean>();
	let asked: Array<[string, string, GitHubTeamIds | undefined]> = [];
	let { app } = fakeApp(new Set(["bob"]));
	app.memberOf = async (organization, login, team) => {
		asked.push([organization, login, team]);
		return members.get(login);
	};
	app.team = async () => ({ organizationId: 1001, teamId: 2001 });
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { storage, bob, request, pairRunner, sessions } = await setup(undefined, {
		app,
		allowed: { users: ["alice"], teams: [{ organization: "org", slug: "core" }] },
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	// The build's document, in the repository Chopin recorded for it.
	await storage.channels.create({
		id: "D",
		repositoryId: "repo",
		repositoryOwner: "org",
		repositoryName: "repo",
		title: "D",
		createdBy: "alice",
		now: new Date(),
	});
	let connection = await pairRunner("D", "bob");
	builds.set("D bob-build", {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let token = () =>
		request(
			"/api/connector/github-token",
			{ repository: "org/repo", purpose: "run", run: "bob-build", document: "D" },
			undefined,
			connection.machineToken,
		).then(response => response.json());
	await sessions.end(bob.id);
	// Where the App can't read the team's organization's members, he is asked to sign in again.
	expect(await token()).toMatchObject({
		error: "starter-cannot-push",
		message: expect.stringContaining("sign in to Chopin again"),
	});
	members.set("bob", false);
	expect(await token()).toMatchObject({
		error: "starter-cannot-push",
		message: expect.stringContaining("is no longer admitted"),
	});
	members.set("bob", true);
	expect(await token()).toMatchObject({ starter: { login: "bob" } });
	expect(asked).toContainEqual(["org", "bob", { organizationId: 1001, teamId: 2001 }]);
});

/** bob's investigation, which a pool machine takes from the line and claims. */
async function bobsRunOnPool(world: Awaited<ReturnType<typeof setup>>) {
	let { bob, documentId, request, tool, pairPool } = world;
	let connection = await pairPool();
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, bob.cookie);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, bob.cookie);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
	let claim = text(await tool(connection.token, "claim_experiment", { id }));
	let machine = (path: string, body: unknown) =>
		request(path, body, undefined, connection.machineToken).then(response => response.json());
	return { id, claim, machine, connection };
}

test("a run's MCP calls get the pull request tools for its document's repository only where GITHUB_TOOLS is on", async () => {
	let { app } = fakeApp(new Set(["bob"]));
	let on = await setup(undefined, { app, githubTools: true });
	let run = await bobsRunOnPool(on);
	let { token } = await run.machine("/api/connector/mcp-token", { run: run.claim.runToken });
	let caller = await on.runtime.mcpCaller(token);
	expect(caller?.launch?.github?.repository).toEqual({ owner: "org", name: "repo" });

	let off = await setup(undefined, { app });
	let other = await bobsRunOnPool(off);
	let minted = await other.machine("/api/connector/mcp-token", { run: other.claim.runToken });
	let plain = await off.runtime.mcpCaller(minted.token);
	expect(plain?.launch).toBeDefined();
	expect(plain?.launch?.github).toBeUndefined();
});

/**
 * Bob's investigation on a pool machine, claimed, failed, retried and claimed again on the same
 * connection: the claims of its first and second attempts, and what the first held before it ended
 * (`held`, an MCP token unless said otherwise), asked for while it ran.
 */
async function bobsRetriedRunOnPool(
	world: Awaited<ReturnType<typeof setup>>,
	held = "/api/connector/mcp-token",
) {
	let { bob, documentId, request, tool } = world;
	let { id, claim: first, machine, connection } = await bobsRunOnPool(world);
	let path = `/api/documents/${documentId}/experiments/${id}`;
	let early = await machine(held, { run: first.runToken });
	await tool(connection.token, "fail_experiment", {
		id,
		generation: first.generation,
		error: "Stopped before finishing.",
	});
	await request(`${path}/retry`, {}, bob.cookie);
	await request(`${path}/run`, {}, bob.cookie);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
	let second = text(await tool(connection.token, "claim_experiment", { id }));
	expect(second.generation).toBe(first.generation + 1);
	return { id, first, second, early, machine, machineId: connection.machine };
}

test("a retried investigation's earlier attempt's run credential gets no MCP token, and the next attempt's does", async () => {
	let world = await setup(undefined, { app: fakeApp(new Set(["bob"])).app });
	let { first, second, machine } = await bobsRetriedRunOnPool(world);
	expect(await machine("/api/connector/mcp-token", { run: first.runToken })).toMatchObject({
		error: "run-unknown",
	});
	let { token } = await machine("/api/connector/mcp-token", { run: second.runToken });
	expect(await world.runtime.mcpCaller(token)).toBeDefined();
});

test("an MCP token minted for a retried investigation's earlier attempt no longer works once the next attempt runs", async () => {
	let world = await setup(undefined, { app: fakeApp(new Set(["bob"])).app });
	let { early, second, machine } = await bobsRetriedRunOnPool(world);
	expect(await world.runtime.mcpCaller(early.token)).toBeUndefined();
	let { token } = await machine("/api/connector/mcp-token", { run: second.runToken });
	expect(await world.runtime.mcpCaller(token)).toBeDefined();
});

test("a retried investigation's earlier attempt gets no AI launch, and the launch it was handed is not the next attempt's", async () => {
	let launched: AiLaunch[] = [];
	let credentials = {
		async launch(input: AiLaunch) {
			launched.push(input);
			return {
				launchId: `launch-${launched.length}`,
				launchToken: `chopin_launch_${launched.length}`,
				grants: [{
					provider: "openai",
					baseUrl: "https://chopin.test/api/v1/ai/openai/v1",
					placeholder: `chopin_ai_${launched.length}`,
					keyVariable: "OPENAI_API_KEY",
				}],
				withheld: [],
			};
		},
	} as unknown as AiCredentials;
	let world = await setup(undefined, { app: fakeApp(new Set(["bob"])).app, ai: () => credentials });
	let { id, first, second, machine } = await bobsRetriedRunOnPool(
		world,
		"/api/connector/ai-launch",
	);
	let { documentId, runtime } = world;
	expect(await machine("/api/connector/ai-launch", { run: first.runToken })).toMatchObject({
		error: "run-unknown",
	});
	expect(await machine("/api/connector/ai-launch", { run: second.runToken })).toMatchObject({
		launch: "chopin_launch_2",
	});
	expect(launched.map(launch => launch.owner)).toEqual([
		runOwner(id, first.generation),
		runOwner(id, second.generation),
	]);
	// What the proxy asks of each launch's owner as it serves the launch.
	expect(await runtime.ownerRunLive(launched[0]!.owner!, documentId)).toBe(false);
	expect(await runtime.ownerRunLive(launched[1]!.owner!, documentId)).toBe(true);
	// One handed out before attempts were named stands for the first attempt alone; a malformed one
	// for none.
	expect(await runtime.ownerRunLive(`run:${id}`, documentId)).toBe(false);
	expect(await runtime.ownerRunLive(`run:${id}#0`, documentId)).toBe(false);
});

test("the logins' sweep ends a retried run's database login of an earlier attempt, or of one from before attempts were named, and keeps the next attempt's", async () => {
	let storage = new MemoryStorage();
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let server = new FakeMachineStoreServer();
	let runtime: Awaited<ReturnType<typeof setup>>["runtime"] | undefined;
	// Whether a login is still its run's, asked of the server as `main.ts` asks it.
	let repositoryStores = new RepositoryStores({
		writer: () => true,
		storage,
		lease: () => lease,
		machineMay: storedMachineMay(storage.machines),
		server,
		key: new Uint8Array(32).fill(6),
		clock: () => new Date(),
		live: async record =>
			record.slot.kind === "run" ? await runtime?.runLoginLive(record.slot) : undefined,
	});
	let world = await setup({ storage, lease }, {
		repositoryStores,
		app: fakeApp(new Set(["bob"])).app,
	});
	runtime = world.runtime;
	let { id, first, second, machineId } = await bobsRetriedRunOnPool(world);
	let { documentId } = world;
	let { repositoryId } = (await storage.channels.get(documentId))!;
	let database = repositoryStoreName(repositoryId);
	/** A login of the run on its machine, kept for `attempt`, or for none as one made before. */
	let kept = (attempt?: number) =>
		repositoryStores.open({
			machineId,
			repositoryId,
			slot: {
				kind: "run",
				documentId,
				runId: id,
				...(attempt === undefined ? {} : { attempt }),
			},
			current: async () => true,
		});
	for (let attempt of [undefined, first.generation]) {
		let login = await kept(attempt);
		await repositoryStores.sweep();
		expect(server.admits(login.login, login.password, database, new Date())).toBe(false);
		expect(await storage.repositoryLogins.bySlot(`run:${id}`)).toBeUndefined();
	}
	let next = await kept(second.generation);
	await repositoryStores.sweep();
	expect(server.admits(next.login, next.password, database, new Date())).toBe(true);
});

test("a run named with its attempt, as a token now names it, is no run to a lookup that reads the whole name, as a server from before does", async () => {
	let world = await setup(undefined, { app: fakeApp(new Set(["bob"])).app });
	let { id, claim } = await bobsRunOnPool(world);
	let { documentId, runtime } = world;
	expect(await runtime.runLive(id, documentId)).toBe(true);
	expect(await runtime.runLive(runClaimValue(id, claim.generation), documentId)).toBe(false);
});

test("a person Chopin no longer vouches for has the App tokens minted on their word revoked at once", async () => {
	let { app, revoked } = fakeApp(new Set(["bob"]));
	let world = await setup(undefined, { app });
	let { id, machine } = await bobsRunOnPool(world);
	let { token } = await machine("/api/connector/github-token", {
		repository: "org/repo",
		purpose: "run",
		run: id,
	});
	expect(token).toStartWith("ghs_");
	world.runtime.userEnded("alice");
	await Bun.sleep(10);
	expect(revoked).toEqual([]);
	world.runtime.userEnded("bob");
	expect(await revokedSoon(revoked, [token])).toEqual([token]);
});

test("a person signed out everywhere has the App tokens minted on their word revoked, with no login left to end", async () => {
	let { app, revoked } = fakeApp(new Set(["bob"]));
	let world = await setup(undefined, { app });
	let { id, machine } = await bobsRunOnPool(world);
	let { token } = await machine("/api/connector/github-token", {
		repository: "org/repo",
		purpose: "run",
		run: id,
	});
	expect(token).toStartWith("ghs_");
	await world.sessions.end(world.bob.id);
	expect(await world.sessions.forUser("bob")).toBeUndefined();
	await Bun.sleep(10);
	expect(revoked).toEqual([]);
	expect(await world.sessions.signOutEverywhere("bob")).toBe(0);
	expect(await revokedSoon(revoked, [token])).toEqual([token]);
});

test("a person found no longer admitted, signed out, has the App tokens minted on their word revoked", async () => {
	let member = true;
	let { app, revoked } = fakeApp(new Set(["bob"]));
	app.memberOf = async () => member;
	let world = await setup(undefined, {
		app,
		allowed: { users: ["alice"], organizations: ["org"] },
	});
	let { id, machine } = await bobsRunOnPool(world);
	let ask = () =>
		machine("/api/connector/github-token", { repository: "org/repo", purpose: "run", run: id });
	let { token } = await ask();
	expect(token).toStartWith("ghs_");
	await world.sessions.end(world.bob.id);
	member = false;
	expect(await ask()).toMatchObject({ error: "starter-cannot-push" });
	expect(await revokedSoon(revoked, [token])).toEqual([token]);
});

test("an MCP call relies on the App's yes for 30 seconds, never on one asked for before the person was ended", async () => {
	let answer = Promise.withResolvers<boolean>();
	let asked = 0;
	let { app } = fakeApp(new Set(["bob"]));
	app.memberOf = async () => {
		asked++;
		return answer.promise;
	};
	let world = await setup(undefined, {
		app,
		allowed: { users: ["alice"], organizations: ["org"] },
	});
	let { claim, machine } = await bobsRunOnPool(world);
	let { token } = await machine("/api/connector/mcp-token", { run: claim.runToken });
	await world.sessions.end(world.bob.id);

	// Asked before bob was ended, answered after: that call goes on, but its yes isn't kept.
	let during = world.runtime.mcpCaller(token);
	while (asked === 0) await Bun.sleep(1);
	world.runtime.userEnded("bob");
	answer.resolve(true);
	expect(await during).toBeDefined();
	answer = Promise.withResolvers<boolean>();
	answer.resolve(false);
	expect(await world.runtime.mcpCaller(token)).toBeUndefined();

	// A yes asked for after it is kept for 30 seconds.
	answer = Promise.withResolvers<boolean>();
	answer.resolve(true);
	expect(await world.runtime.mcpCaller(token)).toBeDefined();
	asked = 0;
	answer = Promise.withResolvers<boolean>();
	answer.resolve(false);
	expect(await world.runtime.mcpCaller(token)).toBeDefined();
	expect(asked).toBe(0);
	world.clock.offset += 30_000;
	expect(await world.runtime.mcpCaller(token)).toBeUndefined();
});

/**
 * Time passing as a test's clocks see it: `ms` on both after the wall clock was set back an hour,
 * or `ms` of a suspend, which the monotonic clock doesn't count and the wall clock does. Real time
 * passes too as a test runs, so a test leaves a second before a limit, then passes it.
 */
const PASSES = [
	[
		"when the wall clock is set back an hour",
		(clock: { offset: number; stepped: number }, ms: number) => {
			clock.stepped = -60 * 60_000;
			clock.offset += ms;
		},
	],
	[
		"across a suspend, which only the wall clock counts",
		(clock: { offset: number; stepped: number }, ms: number) => {
			clock.stepped += ms;
		},
	],
] as const;

for (let [how, pass] of PASSES) {
	test(`an MCP call relies on the App's yes for no more than 30 seconds ${how}`, async () => {
		let member = true;
		let asked = 0;
		let { app } = fakeApp(new Set(["bob"]));
		app.memberOf = async () => {
			asked++;
			return member;
		};
		let world = await setup(undefined, {
			app,
			allowed: { users: ["alice"], organizations: ["org"] },
		});
		let { claim, machine } = await bobsRunOnPool(world);
		let { token } = await machine("/api/connector/mcp-token", { run: claim.runToken });
		await world.sessions.end(world.bob.id);
		expect(await world.runtime.mcpCaller(token)).toBeDefined();

		asked = 0;
		member = false;
		pass(world.clock, 29_000);
		expect(await world.runtime.mcpCaller(token)).toBeDefined();
		expect(asked).toBe(0);
		pass(world.clock, 1_000);
		expect(await world.runtime.mcpCaller(token)).toBeUndefined();
		expect(asked).toBe(1);
	});
}

test("an MCP call made for someone signed in relies on their sign-in's check alone, never on a second 30 seconds", async () => {
	let refusing = new Set<string>();
	let { app } = fakeApp(new Set(["bob"]));
	let world = await setup(undefined, {
		app,
		refusing,
		allowed: { users: ["alice"], organizations: ["org"] },
	});
	let { claim, machine } = await bobsRunOnPool(world);
	let { token } = await machine("/api/connector/mcp-token", { run: claim.runToken });
	expect(await world.runtime.mcpCaller(token)).toBeDefined();
	refusing.add("bob");
	expect(await world.runtime.mcpCaller(token)).toBeUndefined();
});

/**
 * No token is minted for a person whose authorization of the App GitHub revoked, until they sign
 * in again (review M-C2), whatever else would admit them: not a run's GitHub token, not its MCP
 * token, and no MCP call on a token minted before, once the 30 seconds an MCP call relies on
 * having vouched for him are over. bob's investigation runs on a pool machine; each row is
 * how bob stands with GitHub, how this Chopin admits people, and what is minted. Otherwise a
 * sign-in, an open Chopin, the list, or an organization the App says he is in vouches for him, and
 * nothing else does.
 */
test("no token is minted for a person while GitHub's answer about their authorization is pending, though one minted before still works, until GitHub answers", async () => {
	let { app } = fakeApp(new Set(["bob"]));
	let world = await setup(undefined, { app });
	let { runtime, auth, clock } = world;
	let { id, claim, machine } = await bobsRunOnPool(world);
	let early = await machine("/api/connector/mcp-token", { run: claim.runToken });
	expect(early.token).toStartWith("chopin_mcp");
	let pendingSince = new Date(Date.now() + clock.offset);
	await auth.storage.githubRefusals.pend("bob", pendingSince, "GitHub didn't answer");
	let unavailable = {
		error: "unavailable",
		message: expect.stringContaining("GitHub couldn't confirm bob's authorization of Chopin"),
	};
	expect(await machine("/api/connector/mcp-token", { run: claim.runToken })).toEqual(unavailable);
	expect(
		await machine("/api/connector/github-token", {
			repository: "org/repo",
			purpose: "run",
			run: id,
		}),
	).toEqual(unavailable);
	// What was minted before goes on working until it is renewed.
	clock.offset += 30_000;
	expect(await runtime.mcpCaller(early.token)).toBeDefined();
	await auth.storage.githubRefusals.settle("bob", new Date(Date.now() + clock.offset));
	expect((await machine("/api/connector/mcp-token", { run: claim.runToken })).token)
		.toStartWith("chopin_mcp");
});

test("a GitHub token minted while GitHub's answer about its person became pending is revoked, not handed out", async () => {
	let { app, revoked } = fakeApp(new Set(["bob"]));
	let world = await setup(undefined, { app });
	let { auth, clock } = world;
	let { id, machine } = await bobsRunOnPool(world);
	// The run's token is minted by the signer, as one that writes.
	let token = app.writeToken.bind(app);
	let given: string[] = [];
	app.writeToken = async (...args) => {
		let minted = await token(...args);
		given.push(minted.token);
		await auth.storage.githubRefusals.pend(
			"bob",
			new Date(Date.now() + clock.offset),
			"GitHub didn't answer",
		);
		return minted;
	};
	let answer = await machine("/api/connector/github-token", {
		repository: "org/repo",
		purpose: "run",
		run: id,
	});
	expect(answer.error).toBe("unavailable");
	expect(given).toHaveLength(1);
	expect(await revokedSoon(revoked, given)).toEqual(given);
});

test("no token is minted for a person whose authorization GitHub revoked, until they sign in again", async () => {
	const HISTORIES = ["signed in", "signed out", "refused", "refused, then signed in"] as const;
	const ADMISSIONS = ["everyone", "listed", "member", "unsure", "removed"] as const;
	const MINTS = ["GitHub token", "MCP token", "MCP call"] as const;
	let rows = 0;
	for (let history of HISTORIES) {
		for (let admission of ADMISSIONS) {
			for (let mint of MINTS) {
				let refusing = new Set<string>();
				let { app } = fakeApp(new Set(["bob"]));
				app.memberOf = async () =>
					admission === "member" ? true : admission === "removed" ? false : undefined;
				let world = await setup(undefined, {
					app,
					refusing,
					...(admission === "everyone" ? {} : {
						allowed: admission === "listed"
							? { users: ["alice", "bob"] }
							: { users: ["alice"], organizations: ["org"] },
					}),
				});
				let { bob, runtime, auth, sessions } = world;
				let { id, claim, machine } = await bobsRunOnPool(world);
				let early = await machine("/api/connector/mcp-token", { run: claim.runToken });
				expect(early.token).toStartWith("chopin_mcp2_");

				if (history === "signed out") await sessions.end(bob.id);
				if (history.startsWith("refused")) refusing.add("bob");
				if (history === "refused, then signed in") {
					expect(await sessions.forUser("bob")).toBeUndefined();
					expect(await auth.storage.githubRefusals.refusedAt("bob")).toBeDefined();
					refusing.delete("bob");
					// They sign in again after the refusal, on an authorization GitHub gives after it: not in
					// the same millisecond, which can't tell which came first and counts as refused.
					world.clock.offset += 1;
					await Bun.sleep(2);
					await sessions.issue("bob", {
						accessToken: "token",
						accessExpiresIn: 3600,
						refreshToken: "refresh",
						refreshExpiresIn: 7200,
					});
				}

				let minted: boolean;
				if (mint === "GitHub token") {
					let answer = await machine("/api/connector/github-token", {
						repository: "org/repo",
						purpose: "run",
						run: id,
					});
					minted = typeof answer.token === "string";
				} else if (mint === "MCP token") {
					minted = typeof (await machine("/api/connector/mcp-token", { run: claim.runToken }))
						.token === "string";
				} else {
					world.clock.offset += 30_000;
					minted = await runtime.mcpCaller(early.token) !== undefined;
				}
				let vouched = admission === "everyone" || admission === "listed" || admission === "member"
					|| history === "signed in" || history === "refused, then signed in";
				expect({ history, admission, mint, minted }).toEqual({
					history,
					admission,
					mint,
					minted: history !== "refused" && vouched,
				});
				rows++;
			}
		}
	}
	expect(rows).toBe(60);
});

/**
 * Signing out everywhere ends every run its person started before it, for good: bob's investigation
 * on a pool machine gets no GitHub token, MCP token or MCP call again, after he signs in again and
 * after a restart, while one he starts after signing in again gets them.
 */
test("a run begun before its person signed out everywhere gets nothing again, after a new sign-in or a restart", async () => {
	const MINTS = ["GitHub token", "MCP token", "MCP call"] as const;
	for (let mint of MINTS) {
		let { app } = fakeApp(new Set(["bob"]));
		let world = await setup(undefined, { app });
		let { id, claim, machine, connection } = await bobsRunOnPool(world);
		let early = await machine("/api/connector/mcp-token", { run: claim.runToken });
		let minted = async (server: typeof world, run: { id: string; runToken: string }) => {
			let ask = (path: string, body: unknown) =>
				server.request(path, body, undefined, connection.machineToken)
					.then(response => response.json());
			if (mint === "GitHub token") {
				let answer = await ask("/api/connector/github-token", {
					repository: "org/repo",
					purpose: "run",
					run: run.id,
				});
				return typeof answer.token === "string";
			}
			if (mint === "MCP token") {
				return typeof (await ask("/api/connector/mcp-token", { run: run.runToken })).token
					=== "string";
			}
			let token = run.id === id
				? early.token
				: (await ask("/api/connector/mcp-token", { run: run.runToken })).token;
			return await server.runtime.mcpCaller(token) !== undefined;
		};
		let before = { id, runToken: claim.runToken };
		expect({ mint, minted: await minted(world, before) }).toEqual({ mint, minted: true });

		expect(await world.sessions.signOutEverywhere("bob")).toBe(1);
		expect({ mint, minted: await minted(world, before) }).toEqual({ mint, minted: false });
		await Bun.sleep(2);
		let again = await world.sessions.issue("bob", {
			accessToken: "token",
			accessExpiresIn: 3600,
			refreshToken: "refresh",
			refreshExpiresIn: 7200,
		});
		expect({ mint, minted: await minted(world, before) }).toEqual({ mint, minted: false });
		// A run he starts once signed in again is his to run.
		let later = crypto.randomUUID();
		let cookie = again.cookie.split(";", 1)[0]!;
		let next = await world.pairPool();
		// On another document, as the first still runs on the pool for this one.
		let elsewhere = await world.document();
		let created = await world.request(`/api/documents/${elsewhere}/experiments`, {
			id: later,
			brief: "Measure again",
		}, cookie);
		expect(created.status).toBe(200);
		await world.request(`/api/documents/${elsewhere}/experiments/${later}/run`, {}, cookie);
		expect(text(await world.tool(next.token, "wait_for_experiment", {}))).toEqual({ id: later });
		let claimed = text(await world.tool(next.token, "claim_experiment", { id: later }));
		let afterward = async () => {
			let ask = (path: string, body: unknown) =>
				world.request(path, body, undefined, next.machineToken).then(response => response.json());
			if (mint === "GitHub token") {
				return typeof (await ask("/api/connector/github-token", {
					repository: "org/repo",
					purpose: "run",
					run: later,
				})).token === "string";
			}
			let token = (await ask("/api/connector/mcp-token", { run: claimed.runToken })).token;
			if (mint === "MCP token") return typeof token === "string";
			return await world.runtime.mcpCaller(token) !== undefined;
		};
		expect({ mint, minted: await afterward() }).toEqual({ mint, minted: true });
		// A restart reads it again from storage.
		let restarted = await setup({ storage: world.storage, lease: world.lease }, { app });
		expect({ mint, minted: await minted(restarted, before) }).toEqual({ mint, minted: false });
	}
});

test("an investigation kept before its attempts were timed counts as begun before any sign-out everywhere of its person, whatever its card's own time says", async () => {
	let world = await setup(undefined, { app: fakeApp(new Set(["bob"])).app });
	let { id, claim, machine } = await bobsRunOnPool(world);
	expect(typeof (await machine("/api/connector/mcp-token", { run: claim.runToken })).token)
		.toBe("string");
	// Its attempt's time isn't kept, as for one queued before attempts were timed; its card's time is
	// some process's clock.
	let card = (await world.storage.experiments.get(id))!;
	spyOn(world.storage.experiments, "attemptAt").mockImplementation(async () => undefined);
	// Signed out everywhere at a time that clock puts before the card.
	await world.storage.sessions.deleteForUser("bob", new Date(card.createdAt - 60_000), world.lease);
	expect((await machine("/api/connector/mcp-token", { run: claim.runToken })).token)
		.toBeUndefined();
});

test("an investigation's earlier run gets nothing more once its person, signed out everywhere and in again, asks for the same Run again", async () => {
	let world = await setup(undefined, { app: fakeApp(new Set(["bob"])).app });
	let { request, tool, sessions, documentId } = world;
	let { id, claim, machine, connection } = await bobsRunOnPool(world);
	expect(typeof (await machine("/api/connector/mcp-token", { run: claim.runToken })).token)
		.toBe("string");
	await tool(connection.token, "fail_experiment", {
		id,
		generation: claim.generation,
		error: "Stopped before finishing.",
	});
	await sessions.signOutEverywhere("bob");
	let again = await sessions.issue("bob", {
		accessToken: "token",
		accessExpiresIn: 3600,
		refreshToken: "refresh",
		refreshExpiresIn: 7200,
	});
	let cookie = again.cookie.split(";", 1)[0]!;
	let path = `/api/documents/${documentId}/experiments/${id}`;
	await request(`${path}/retry`, {}, cookie);
	expect((await request(`${path}/run`, {}, cookie)).status).toBe(200);
	// The same request, asked for after the sign-out: its Run stands, but none of it is the earlier
	// run's, whose credentials still name the claim the record has until the Run is claimed.
	expect((await (await request(path, undefined, cookie)).json()).state).toBe("queued");
	expect((await machine("/api/connector/mcp-token", { run: claim.runToken })).token)
		.toBeUndefined();
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
	let next = text(await tool(connection.token, "claim_experiment", { id }));
	expect(next.generation).toBe(claim.generation + 1);
	expect(typeof (await machine("/api/connector/mcp-token", { run: next.runToken })).token)
		.toBe("string");
});

test("a claim refused because its Run was asked for before its person was signed out everywhere stops only the Run it read, never one asked for since", async () => {
	let world = await setup(undefined, { app: fakeApp(new Set(["bob"])).app });
	let { bob, request, tool, sessions, documentId, pairPool, storage } = world;
	let connection = await pairPool();
	let id = crypto.randomUUID();
	let path = `/api/documents/${documentId}/experiments/${id}`;
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, bob.cookie);
	await request(`${path}/run`, {}, bob.cookie);
	let earlier = (await storage.experiments.attempt(id))!;
	await sessions.signOutEverywhere("bob");
	let again = await sessions.issue("bob", {
		accessToken: "token",
		accessExpiresIn: 3600,
		refreshToken: "refresh",
		refreshExpiresIn: 7200,
	});
	let cookie = again.cookie.split(";", 1)[0]!;
	// Its machine's claim of the Run asked for before the sign-out is refused, and stops that Run.
	expect(error(await tool(connection.token, "claim_experiment", { id })))
		.toStartWith("invalid-state: @bob was signed out of Chopin everywhere");
	expect((await (await request(path, undefined, cookie)).json()).state).toBe("interrupted");
	await request(`${path}/retry`, {}, cookie);
	expect((await request(`${path}/run`, {}, cookie)).status).toBe(200);
	// As if the claim read the record before it was asked for again: that Run is refused, and the
	// one asked for since is left queued, to be claimed on its own.
	let read = spyOn(storage.experiments, "attempt").mockImplementationOnce(async () => earlier);
	expect(error(await tool(connection.token, "claim_experiment", { id })))
		.toStartWith("invalid-state: @bob was signed out of Chopin everywhere");
	read.mockRestore();
	expect((await (await request(path, undefined, cookie)).json()).state).toBe("queued");
	expect(text(await tool(connection.token, "claim_experiment", { id })).input.id).toBe(id);
});

test("a machine's claim judged on a Run that was asked for again since claims nothing, though the Run asked for since was another person's, signed out everywhere after it", async () => {
	let world = await setup(undefined, { app: fakeApp(new Set(["alice", "bob"])).app });
	let { alice, bob, request, tool, sessions, documentId, pairPool, storage } = world;
	let connection = await pairPool();
	let id = crypto.randomUUID();
	let path = `/api/documents/${documentId}/experiments/${id}`;
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`${path}/run`, {}, alice.cookie);
	let earlier = (await storage.experiments.attempt(id))!;
	await request(`${path}/cancel`, {}, alice.cookie);
	await request(`${path}/retry`, {}, bob.cookie);
	expect((await request(`${path}/run`, {}, bob.cookie)).status).toBe(200);
	expect((await storage.experiments.attempt(id))?.value.input?.authorizer).toBe("bob");
	await sessions.signOutEverywhere("bob");
	// As if the claim read alice's Run, which still stands, before bob asked for it again.
	let read = spyOn(storage.experiments, "attempt").mockImplementationOnce(async () => earlier);
	expect(error(await tool(connection.token, "claim_experiment", { id }))).toStartWith(
		"revision-conflict",
	);
	read.mockRestore();
	expect((await storage.experiments.get(id))?.state).toBe("queued");
	// Read as it is now, bob's Run is refused.
	expect(error(await tool(connection.token, "claim_experiment", { id })))
		.toStartWith("invalid-state: @bob was signed out of Chopin everywhere");
});

test("an investigation's run gets nothing more once its person is signed out everywhere, though the database's clock read earlier when the sign-out finished", async () => {
	let world = await setup(undefined, { app: fakeApp(new Set(["bob"])).app });
	let adapter: StorageAdapter = world.storage;
	let database = Date.now();
	adapter.now = async () => new Date(database);
	let { claim, machine } = await bobsRunOnPool(world);
	expect(typeof (await machine("/api/connector/mcp-token", { run: claim.runToken })).token)
		.toBe("string");
	// The database's clock steps back an hour, as after a failover, before they are signed out
	// everywhere: the sign-out's time is earlier than the attempt's.
	database -= 60 * 60_000;
	await world.sessions.signOutEverywhere("bob");
	expect((await machine("/api/connector/mcp-token", { run: claim.runToken })).token)
		.toBeUndefined();
});

test("an investigation's run gets nothing more from the connector's tools once its person is signed out everywhere, and its failure is still told", async () => {
	let world = await setup(undefined, { app: fakeApp(new Set(["bob"])).app });
	let { tool, sessions, request, documentId } = world;
	let { id, claim, connection } = await bobsRunOnPool(world);
	expect(text(await tool(claim.runToken, "read_experiment", {})).input.id).toBe(id);
	let renewal = { id, generation: claim.generation };
	expect(error(await tool(connection.token, "renew_experiment", renewal))).toBe("");
	await sessions.signOutEverywhere("bob");
	let words =
		"invalid-state: @bob was signed out of Chopin everywhere, so this run goes no further.";
	expect(error(await tool(claim.runToken, "read_experiment", {}))).toStartWith(words);
	expect(error(await tool(claim.runToken, "submit_experiment_result", { result: performance })))
		.toStartWith(words);
	expect(error(await tool(connection.token, "renew_experiment", renewal))).toStartWith(words);
	expect(error(await tool(connection.token, "complete_experiment", renewal))).toStartWith(words);
	expect(error(await tool(connection.token, "fail_experiment", { ...renewal, error: "Stopped." })))
		.toBe("");
	let again = await sessions.issue("bob", {
		accessToken: "token",
		accessExpiresIn: 3600,
		refreshToken: "refresh",
		refreshExpiresIn: 7200,
	});
	let state = async () =>
		(await (await request(
			`/api/documents/${documentId}/experiments/${id}`,
			undefined,
			again.cookie.split(";", 1)[0]!,
		)).json()).state;
	expect(await state()).toBe("failed");
});

test("an investigation card made before its person signed out everywhere runs again once Run or Retry asks after they sign in", async () => {
	let { app } = fakeApp(new Set(["bob"]));
	let world = await setup(undefined, { app });
	let { request, tool, sessions, documentId, pairPool } = world;
	let id = crypto.randomUUID();
	await request(
		`/api/documents/${documentId}/experiments`,
		{ id, brief: "Measure" },
		world.bob.cookie,
	);
	await sessions.signOutEverywhere("bob");
	await Bun.sleep(2);
	let again = await sessions.issue("bob", {
		accessToken: "token",
		accessExpiresIn: 3600,
		refreshToken: "refresh",
		refreshExpiresIn: 7200,
	});
	let cookie = again.cookie.split(";", 1)[0]!;
	let connection = await pairPool();
	// Its first Run, after the new sign-in: a new attempt, which runs.
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, cookie);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
	let claim = text(await tool(connection.token, "claim_experiment", { id }));
	expect(claim.runToken).toBeString();
	let token = async () =>
		(await (await request(
			"/api/connector/github-token",
			{ repository: "org/repo", purpose: "run", run: id },
			undefined,
			connection.machineToken,
		)).json()).token;
	expect(await token()).toStartWith("ghs_");
	expect(error(
		await tool(connection.token, "fail_experiment", {
			id,
			generation: claim.generation,
			error: "Stopped.",
		}),
	)).toBe("");
	// Signed out everywhere again: a Retry asked for after the next sign-in runs too.
	await sessions.signOutEverywhere("bob");
	await Bun.sleep(2);
	let third = await sessions.issue("bob", {
		accessToken: "token",
		accessExpiresIn: 3600,
		refreshToken: "refresh",
		refreshExpiresIn: 7200,
	});
	let latest = third.cookie.split(";", 1)[0]!;
	expect(
		(await request(`/api/documents/${documentId}/experiments/${id}/retry`, {}, latest)).status,
	).toBe(200);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, latest);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
	let retried = text(await tool(connection.token, "claim_experiment", { id }));
	expect(retried.generation).toBeGreaterThan(claim.generation);
	expect(await token()).toStartWith("ghs_");
});

/** Whether GitHub was asked to revoke each of `tokens`, waiting a little for it. */
async function revokedSoon(revoked: string[], tokens: string[]) {
	for (let i = 0; i < 50 && !tokens.every(value => revoked.includes(value)); i++) {
		await Bun.sleep(5);
	}
	return revoked.filter(value => tokens.includes(value)).sort();
}

test("an investigation's GitHub tokens are revoked at GitHub once it is cancelled, and a revoked machine's at once", async () => {
	let { app, revoked } = fakeApp();
	let { alice, documentId, request, tool, pairPool } = await setup(undefined, {
		app,
		operators: ["alice"],
	});
	let connection = await pairPool();
	let token = (run: string) =>
		request(
			"/api/connector/github-token",
			{ repository: "org/repo", purpose: "run", run },
			undefined,
			connection.machineToken,
		).then(async response => (await response.json()).token as string);
	let claimed = async () => {
		let id = crypto.randomUUID();
		await request(
			`/api/documents/${documentId}/experiments`,
			{ id, brief: "Measure" },
			alice.cookie,
		);
		await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie);
		expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
		text(await tool(connection.token, "claim_experiment", { id }));
		return id;
	};
	let cancelled = await claimed();
	let first = [await token(cancelled), await token(cancelled)];
	expect(revoked).toEqual([]);
	await request(`/api/documents/${documentId}/experiments/${cancelled}/cancel`, {}, alice.cookie);
	expect(await revokedSoon(revoked, first)).toEqual([...first].sort());
	let running = await token(await claimed());
	// An operator revokes the pool machine.
	await request(`/api/pool/machines/${connection.machine}/revoke`, {}, alice.cookie);
	expect(await revokedSoon(revoked, [running])).toEqual([running]);
});

test("a machine Chopin revokes by itself has every GitHub token it was handed revoked, its Planner's too", async () => {
	let { app, revoked } = fakeApp();
	let held: { planners?: MachinePlanners } = {};
	let {
		alice,
		documentId,
		request,
		tool,
		pairPool,
		auth,
		runtime,
		storage,
		sessions,
		config,
		lease,
	} = await setup(undefined, {
		app,
		implementations: () => noBuilds(),
		// The server runs Planners on machines; its own gate is made once the routes are.
		planners: new Proxy({}, {
			get: (_target, key) => {
				let target = held.planners as unknown as Record<PropertyKey, unknown>;
				let value = target[key];
				return typeof value === "function" ? value.bind(target) : value;
			},
		}),
	} as never);
	held.planners = new MachinePlanners({
		machines: auth.machines,
		sessions,
		storage,
		lease: () => lease,
		machineMay: storedMachineMay(storage.machines),
		github: auth.github,
		config,
	});
	let connection = await pairPool();
	let token = (body: Record<string, string>) =>
		request(
			"/api/connector/github-token",
			{ repository: "org/repo", ...body },
			undefined,
			connection.machineToken,
		).then(async response => (await response.json()).token as string);
	// The document's Planner runs there, and then an investigation of it.
	await runtime.plannerAsked(documentId, "chat-send", "alice");
	expect(text(await tool(connection.token, "wait_for_work", { planners: [] })).planners)
		.toEqual([expect.objectContaining({ id: documentId })]);
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
	text(await tool(connection.token, "claim_experiment", { id }));
	let handed = [
		await token({ purpose: "run", run: id }),
		await token({ purpose: "planner", document: documentId }),
	];
	expect(handed.every(Boolean)).toBe(true);
	// As when its VM is retired: no request disconnects it.
	await auth.machines.revokePool(connection.machine);
	expect(await revokedSoon(revoked, handed)).toEqual([...handed].sort());
});

test("a run taken from its machine ends its copy there: its GitHub token, AI launch and database login", async () => {
	let { app, revoked } = fakeApp();
	let ended: string[] = [];
	let slots: unknown[] = [];
	let refuse = false;
	let { alice, documentId, request, tool, pairPool, runtime } = await setup(undefined, {
		app,
		ai: () =>
			({
				endOwnedBy: async (owner: string, machineId: string) =>
					void ended.push(`${owner} ${machineId}`),
			}) as never,
		repositoryStores: {
			endSlot: async (machineId: string, slot: unknown) => {
				if (refuse) throw new Error("the database server is out of reach");
				slots.push([machineId, slot]);
			},
		} as never,
	});
	let connection = await pairPool();
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie);
	text(await tool(connection.token, "claim_experiment", { id }));
	let token = (await (await request(
		"/api/connector/github-token",
		{ repository: "org/repo", purpose: "run", run: id },
		undefined,
		connection.machineToken,
	)).json()).token as string;
	await runtime.endLaunchCopy(connection.machine, { kind: "run", id, documentId });
	expect(await revokedSoon(revoked, [token])).toEqual([token]);
	expect(ended).toEqual([`run:${id} ${connection.machine}`]);
	expect(slots).toEqual([[connection.machine, { kind: "run", documentId, runId: id }]]);
	// What storage can't end now fails the step, so its caller admits the run nowhere yet.
	refuse = true;
	await expect(runtime.endLaunchCopy(connection.machine, { kind: "run", id, documentId }))
		.rejects.toThrow("out of reach");
});

test("a build's GitHub tokens are revoked at GitHub once it ends, and kept while it runs", async () => {
	let { app, revoked } = fakeApp();
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { request, pairRunner, runtime } = await setup(undefined, {
		app,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pairRunner("D");
	builds.set("D build-1", {
		repository: "org/repo",
		starter: "alice",
		machineId: connection.machine,
	});
	let issued = await request(
		"/api/connector/github-token",
		{ repository: "org/repo", purpose: "run", run: "build-1", document: "D" },
		undefined,
		connection.machineToken,
	);
	let token = (await issued.json()).token as string;
	runtime.buildEnded("D", "build-0");
	await Bun.sleep(20);
	expect(revoked).toEqual([]);
	builds.delete("D build-1");
	runtime.buildEnded("D", "build-1");
	expect(await revokedSoon(revoked, [token])).toEqual([token]);
});

test("a build's end, named with the build, revokes its tokens at once, before its record is read again", async () => {
	let { app, revoked } = fakeApp();
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { request, pairRunner, runtime } = await setup(undefined, {
		app,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pairRunner("D");
	for (let id of ["build-1", "build-2"]) {
		builds.set(`D ${id}`, {
			repository: "org/repo",
			starter: "alice",
			machineId: connection.machine,
		});
	}
	let token = async (run: string) =>
		(await (await request(
			"/api/connector/github-token",
			{ repository: "org/repo", purpose: "run", run, document: "D" },
			undefined,
			connection.machineToken,
		)).json()).token as string;
	let first = await token("build-1");
	let second = await token("build-2");
	// Its record still reads as live: only the build named ends, and the other is kept.
	runtime.buildEnded("D", "build-1");
	expect(await revokedSoon(revoked, [first])).toEqual([first]);
	await Bun.sleep(20);
	expect(revoked).not.toContain(second);
});

test("an ask for a GitHub token that doesn't say what it is for gets none; without the App's key, no-grant", async () => {
	let { request, pairPool } = await setup();
	let connection = await pairPool();
	let token = (body: unknown) =>
		request("/api/connector/github-token", body, undefined, connection.machineToken)
			.then(response => response.json());
	// An older connector's ask for its owner's own token: no machine gets anyone's own.
	expect(await token({ repository: "org/repo" })).toMatchObject({ error: "invalid-request" });
	expect(await token({ repository: "org/repo", purpose: "planner" })).toEqual({
		error: "no-grant",
		message: "This Chopin has no GitHub App key, so it gives no machine a token for org/repo.",
	});
});

for (let [how, pass] of PASSES) {
	test(`the pool's line relies on the App reading a repository for a person for no more than 10 minutes ${how}`, async () => {
		let { app } = fakeApp(new Set(["bob"]));
		let asked = 0;
		let repositoryFor = app.repositoryFor;
		app.repositoryFor = (...args) => {
			asked++;
			return repositoryFor(...args);
		};
		let { bob, documentId, request, pairPool, runtime, clock } = await setup(undefined, { app });
		await pairPool();
		let id = crypto.randomUUID();
		await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, bob.cookie);
		let run = await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, bob.cookie);
		expect(run.status).toBe(200);
		let before = asked;
		expect(before).toBeGreaterThan(0);

		pass(clock, 10 * 60_000 - 1_000);
		await runtime.pool.admitNow();
		expect(asked).toBe(before);
		pass(clock, 1_000);
		await runtime.pool.admitNow();
		expect(asked).toBe(before + 1);
	});
}

test("a run or Planner reads its repository as its requester may, never with a machine's grant", async () => {
	let readers = new Set(["bob"]);
	let { app } = fakeApp(new Set(["bob"]), readers);
	let { bob, documentId, request, tool, pairPool, runtime, auth, storage } = await setup(
		undefined,
		{ app },
	);
	let connection = await pairPool();
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, bob.cookie);
	expect(
		(await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, bob.cookie)).status,
	)
		.toBe(200);
	let claim = text(await tool(connection.token, "claim_experiment", { id }));
	// It starts from GitHub's default branch, never from a machine's own checkout.
	expect(claim.input.source).toEqual({
		repositoryId: "repo",
		repository: "org/repo",
		commit: "c".repeat(40),
		branch: "main",
	});
	let lease = await testLease(auth.storage);
	let adapter = hosted(auth as never, { lease: () => lease }, { launchCaller: runtime.mcpCaller });
	let run = await (await request(
		"/api/connector/mcp-token",
		{ run: claim.runToken },
		undefined,
		connection.machineToken,
	)).json();
	let caller = async () =>
		(await adapter.caller(
			new Request("https://chopin.test/mcp", {
				headers: { authorization: `Bearer ${run.token}` },
			}),
		))!;
	expect((await caller()).user).toMatchObject({ id: "bob" });
	let reaches = async () =>
		typeof await locateDocument(auth as never, await caller(), documentId) === "object";
	expect(await reaches()).toBe(true);
	// bob's Planner on the pool machine, whose credential names him, reads it as he may too.
	let credential = "chopin_p_" + "b".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
		requester: "bob",
	});
	let planner = await (await request(
		"/api/connector/mcp-token",
		{ planner: credential },
		undefined,
		connection.machineToken,
	)).json();
	let plannerReaches = async () =>
		typeof await locateDocument(
			auth as never,
			(await adapter.caller(
				new Request("https://chopin.test/mcp", {
					headers: { authorization: `Bearer ${planner.token}` },
				}),
			))!,
			documentId,
		) === "object";
	expect(await plannerReaches()).toBe(true);
	// GitHub no longer lets bob read it: the launches are his, whoever else could.
	readers.delete("bob");
	expect(await reaches()).toBe(false);
	expect(await plannerReaches()).toBe(false);
});

test("a Planner credential is judged on storage's clock at /mcp: past its expiry there, it mints nothing and its MCP token reaches nothing, however far behind this process's clock is", async () => {
	let { documentId, request, pairRunner, runtime, storage, auth } = await setup();
	let connection = await pairRunner(documentId);
	// Storage's own clock, the database's that every process shares.
	let database = { offsetMs: 0 };
	(storage as { now?: () => Promise<Date> }).now = async () =>
		new Date(Date.now() + database.offsetMs);
	let credential = "chopin_p_" + "d".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
		requester: "alice",
	});
	let mint = async () =>
		(await request(
			"/api/connector/mcp-token",
			{ planner: credential },
			undefined,
			connection.machineToken,
		))
			.json();
	let minted = await mint();
	expect(minted.token).toStartWith("chopin_mcp2_");
	let adapter = hosted(auth as never, undefined, { launchCaller: runtime.mcpCaller });
	let caller = () =>
		adapter.caller(
			new Request("https://chopin.test/mcp", {
				headers: { authorization: `Bearer ${minted.token}` },
			}),
		);
	expect((await caller())?.user).toMatchObject({ id: "alice" });
	// The database's clock passes the credential's end; this process's clock (real time) is behind it.
	database.offsetMs = 900_001;
	expect(await caller()).toBeUndefined();
	expect(await mint()).toMatchObject({ error: "credential-invalid" });
});

test("a Planner credential's token is minted at /api/connector/mcp-token and by token exchange from a process whose clock runs ahead, while storage's clock holds the credential live", async () => {
	let { documentId, request, pairRunner, storage, clock, router } = await setup(undefined, {
		oauth: true,
	});
	let connection = await pairRunner(documentId);
	// Storage's clock, the database's, is real time; this process's runs twenty minutes ahead.
	(storage as { now?: () => Promise<Date> }).now = async () => new Date();
	clock.offset = 20 * 60_000;
	let credential = "chopin_p_" + "f".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
		requester: "alice",
	});
	let minted = await (await request(
		"/api/connector/mcp-token",
		{ planner: credential },
		undefined,
		connection.machineToken,
	)).json();
	expect(minted.token).toStartWith("chopin_mcp2_");
	expect(minted.expiresAt).toBeLessThanOrEqual(Date.now() + 900_000);
	expect(minted.expiresAt).toBeGreaterThan(Date.now());
	// The exchange answers the time the token has left on that clock, not on this process's.
	let exchanged = await exchanging(router)({
		resource: "https://chopin.test/mcp",
		subject_token: credential,
		subject_token_type: PLANNER_CREDENTIAL_TYPE,
		actor_token: connection.machineToken,
		actor_token_type: MACHINE_TOKEN_TYPE,
	});
	expect(exchanged.status).toBe(200);
	let body = await exchanged.json();
	expect(body.access_token).toStartWith("chopin_mcp2_");
	expect(body.expires_in).toBeGreaterThan(890);
	expect(body.expires_in).toBeLessThanOrEqual(900);
});

test("a Planner credential past its end on storage's clock as it is read gets no token, though storage's clock read before said it had time", async () => {
	let { documentId, request, pairRunner, storage } = await setup();
	let connection = await pairRunner(documentId);
	// Storage's clock as a read before the credential's would have it, ten minutes earlier.
	(storage as { now?: () => Promise<Date> }).now = async () => new Date(Date.now() - 600_000);
	let credential = "chopin_p_" + "e".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() - 1_000),
		requester: "alice",
	});
	let answer = await request(
		"/api/connector/mcp-token",
		{ planner: credential },
		undefined,
		connection.machineToken,
	);
	expect(answer.status).toBe(409);
	expect((await answer.json()).error).toBe("credential-invalid");
});

test("what Chopin reads on GitHub for a launch it reads with the App, never with a machine's grant", async () => {
	let { app } = fakeApp(new Set(["bob"]));
	let { runtime } = await setup(undefined, { app });
	expect(await runtime.launchRead("org", "repo", async token => token)).toMatch(/^ghs_/);
});

test("a launch's MCP token reaches Chopin's tools only for its own documents, while it lasts", async () => {
	let { alice, documentId, document, request, tool, pairPool, runtime, storage, auth } =
		await setup(undefined, { app: fakeApp().app });
	let connection = await pairPool();
	// A run of alice's on the document leases the pool machine to her work there.
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie);
	expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
	let claim = text(await tool(connection.token, "claim_experiment", { id }));
	let other = await document();
	let child = crypto.randomUUID();
	await storage.channels.create({
		id: child,
		repositoryId: "repo",
		repositoryOwner: "org",
		repositoryName: "repo",
		title: "A child",
		createdBy: "alice",
		parentChannelId: documentId,
		now: new Date(),
	} as never);
	let createdSub = crypto.randomUUID();
	await storage.channels.create({
		id: createdSub,
		repositoryId: "repo",
		repositoryOwner: "org",
		repositoryName: "repo",
		title: "Created sub-document",
		createdBy: "alice",
		createdFrom: documentId,
		now: new Date(),
	} as never);
	let grandchild = crypto.randomUUID();
	await storage.channels.create({
		id: grandchild,
		repositoryId: "repo",
		repositoryOwner: "org",
		repositoryName: "repo",
		title: "Grandchild sub-document",
		createdBy: "alice",
		createdFrom: createdSub,
		now: new Date(),
	} as never);
	let subChild = crypto.randomUUID();
	await storage.channels.create({
		id: subChild,
		repositoryId: "repo",
		repositoryOwner: "org",
		repositoryName: "repo",
		title: "Child of created sub-document",
		createdBy: "alice",
		parentChannelId: createdSub,
		now: new Date(),
	} as never);
	let lease = await testLease(storage);
	let adapter = hosted(auth as never, { lease: () => lease }, {
		launchCaller: runtime.mcpCaller,
	});
	let caller = (bearer: string) =>
		adapter.caller(
			new Request("https://chopin.test/mcp", { headers: { authorization: `Bearer ${bearer}` } }),
		);
	let mint = (from: unknown) =>
		request("/api/connector/mcp-token", from, undefined, connection.machineToken)
			.then(response => response.json());
	let reaches = async (bearer: string, id: string) =>
		typeof await locateDocument(auth as never, (await caller(bearer))!, id) === "object";

	// A Planner's: whoever it runs for, for its document, direct children, and direct same-repo
	// top-level createdFrom documents (non-transitive).
	let credential = "chopin_p_" + "a".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		requester: "alice",
		expiresAt: new Date(Date.now() + 900_000),
	});
	let planner = await mint({ planner: credential });
	expect(planner.token).toStartWith("chopin_mcp2_");
	expect((await caller(planner.token))?.user).toMatchObject({ id: "alice", login: "alice" });
	expect(await reaches(planner.token, documentId)).toBe(true);
	expect(await reaches(planner.token, child)).toBe(true);
	expect(await reaches(planner.token, createdSub)).toBe(true);
	expect(await reaches(planner.token, grandchild)).toBe(false);
	expect(await reaches(planner.token, subChild)).toBe(false);
	expect(await reaches(planner.token, other)).toBe(false);
	let listed = await adapter.documents.list((await caller(planner.token))!, "org/repo");
	expect((listed as { id: string }[]).map(value => value.id).sort()).toEqual(
		[documentId, child, createdSub].sort(),
	);
	let plannerOrch = await adapter.orchestrate!.orchestrate((await caller(planner.token))!, {
		id: documentId,
		arguments: { operation: "list" },
	});
	expect(plannerOrch).toMatchObject({
		ok: true,
		operation: "list",
		documents: [expect.objectContaining({ id: createdSub })],
	});
	// A Planner launch token cannot create new documents through MCP `orchestrate open` either.
	let plannerOpen = await adapter.orchestrate!.orchestrate((await caller(planner.token))!, {
		id: documentId,
		arguments: {
			operation: "open",
			documents: [{
				idempotencyKey: "sub-launch-open",
				title: "Denied open",
				brief: {
					goal: "Test",
					constraints: [],
					settledDecisions: [],
					openQuestions: [],
					repositoryFindings: [],
				},
				document: "# Denied open\n\nBody.\n",
			}],
		},
	});
	expect(plannerOpen).toMatchObject({
		ok: true,
		operation: "open",
		documents: [expect.objectContaining({ ok: false, reason: "repository-forbidden" })],
	});
	expect(
		await adapter.create!.create(
			(await caller(planner.token))!,
			{ repository: "org/repo" } as never,
			"linux",
		),
	).toEqual({ kind: "forbidden" });
	// The Planner stopped on the machine: its credential is gone, and so is the token's reach.
	await storage.plannerCredentials.deleteForMachine(lease, connection.machine, documentId);
	expect(await caller(planner.token)).toBeUndefined();
	expect(await mint({ planner: credential })).toMatchObject({ error: "credential-invalid" });

	// A run's: who started it, for the run's document only, until the run ends.
	let run = await mint({ run: claim.runToken });
	expect(run.expiresAt).toBeGreaterThan(Date.now() + 59 * 60_000);
	expect((await caller(run.token))?.user).toMatchObject({ id: "alice" });
	expect(await reaches(run.token, documentId)).toBe(true);
	expect(await reaches(run.token, child)).toBe(false);
	expect(await reaches(run.token, createdSub)).toBe(false);
	expect(await reaches(run.token, grandchild)).toBe(false);
	expect(await reaches(run.token, other)).toBe(false);
	let runOrch = await adapter.orchestrate!.orchestrate((await caller(run.token))!, {
		id: documentId,
		arguments: { operation: "list" },
	});
	expect(runOrch).toMatchObject({ ok: true, operation: "list", documents: [] });
	await tool(connection.token, "fail_experiment", {
		id,
		generation: claim.generation,
		error: "Stopped.",
	});
	expect(await caller(run.token)).toBeUndefined();
	expect(await mint({ run: claim.runToken })).toMatchObject({ error: "run-unknown" });

	// Neither the launch's own credentials nor a GitHub App token reach Chopin's tools; a person's
	// GitHub token still does.
	expect(await caller(credential)).toBeUndefined();
	expect(await caller(`chopin_r_${"b".repeat(60)}`)).toBeUndefined();
	expect(await caller("ghs_installationtoken")).toBeUndefined();
	expect((await caller("token"))?.user).toMatchObject({ login: "alice" });
});

test("a build's AI launch is for whoever asked for it, on the build's machine and document, and only that machine ends it", async () => {
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let launched: AiLaunch[] = [];
	let ended: string[] = [];
	/** What storage keeps of each launch: its id and machine, by its credential. */
	let held = new Map<string, { launchId: string; machineId?: string }>();
	let credentials = {
		async launch(input: AiLaunch) {
			launched.push(input);
			held.set(`chopin_launch_${launched.length}`, {
				launchId: `launch-${launched.length}`,
				...(input.machineId ? { machineId: input.machineId } : {}),
			});
			return {
				launchId: `launch-${launched.length}`,
				launchToken: `chopin_launch_${launched.length}`,
				grants: [{
					provider: "openai",
					baseUrl: "https://chopin.test/api/v1/ai/openai/v1",
					placeholder: `chopin_ai_${launched.length}`,
					keyVariable: "OPENAI_API_KEY",
				}],
				withheld: [{ provider: "github-copilot", reason: "no-copilot-access" }],
			};
		},
		async endHeld(launchToken: string, machineId: string) {
			let found = held.get(launchToken);
			if (!found || found.machineId !== machineId) return false;
			held.delete(launchToken);
			ended.push(found.launchId);
			return true;
		},
	} as unknown as AiCredentials;
	let options = {
		ai: () => credentials,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	};
	let { documentId, request, pairRunner, pairPool, runtime, storage, lease } = await setup(
		undefined,
		options,
	);
	let connection = await pairRunner(documentId, "bob");
	let other = await pairPool("pool-linux-2");
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let runToken = runtime.connections.runToken(
		connection.connection.id,
		documentId,
		id,
		1,
		"implementation",
	);
	let ask = (path: string, body: unknown, machineToken = connection.machineToken) =>
		request(path, body, undefined, machineToken).then(response => response.json());
	let grants = await ask("/api/connector/ai-launch", { run: runToken });
	expect(launched).toEqual([{
		userId: "bob",
		machineId: connection.machine,
		machineTokenHash: new Uint8Array(
			new Bun.CryptoHasher("sha256").update(connection.machineToken).digest(),
		),
		channelId: documentId,
		expiresAt: expect.any(Date),
		owner: `run:${id}`,
	}]);
	expect(launched[0]!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 4 * 60 * 60_000);
	// The runner gets its stand-ins and its own credential, never the launch's id.
	expect(grants).toEqual({
		launch: "chopin_launch_1",
		expiresAt: launched[0]!.expiresAt.getTime(),
		providers: [{
			provider: "openai",
			baseUrl: "https://chopin.test/api/v1/ai/openai/v1",
			placeholder: "chopin_ai_1",
			keyVariable: "OPENAI_API_KEY",
		}],
		withheld: [{ provider: "github-copilot", reason: "no-copilot-access" }],
	});
	// Another machine can't ask for it, nor end it.
	expect((await ask("/api/connector/ai-launch", { run: runToken }, other.machineToken)).error)
		.toBeOneOf(["credential-invalid", "run-unknown"]);
	expect(await ask("/api/connector/ai-launch/end", { launch: grants.launch }, other.machineToken))
		.toEqual({ ended: false });
	expect(ended).toEqual([]);
	// The process that handed it out is gone: its successor, on the same storage, ends it.
	let successor = await setup({ storage, lease }, options);
	let end = (machineToken: string) =>
		successor.request(
			"/api/connector/ai-launch/end",
			{ launch: grants.launch },
			undefined,
			machineToken,
		)
			.then(response => response.json());
	expect(await end(connection.machineToken)).toEqual({ ended: true });
	expect(ended).toEqual(["launch-1"]);
	expect(await end(connection.machineToken)).toEqual({ ended: false });
	// A build that has ended gets nothing.
	builds.delete(`${documentId} ${id}`);
	expect(await ask("/api/connector/ai-launch", { run: runToken })).toMatchObject({
		error: "run-unknown",
	});
	expect(launched).toHaveLength(1);
});

test("a build's AI launch goes out only while its machine's token and its starter's standing both hold as it is answered, and one that can't go out ends", async () => {
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let launched = 0;
	let ended: string[] = [];
	/** What happens while the launch is made, after the route's first checks. */
	let meanwhile: (() => Promise<void>) | undefined;
	let credentials = {
		async launch() {
			launched++;
			await meanwhile?.();
			meanwhile = undefined;
			return {
				launchId: `launch-${launched}`,
				launchToken: `chopin_launch_${launched}`,
				grants: [{
					provider: "openai",
					baseUrl: "https://chopin.test/api/v1/ai/openai/v1",
					placeholder: `chopin_ai_${launched}`,
					keyVariable: "OPENAI_API_KEY",
				}],
				withheld: [],
			};
		},
		async end(launchId: string) {
			ended.push(launchId);
		},
	} as unknown as AiCredentials;
	let { documentId, request, pairRunner, runtime, storage, clock } = await setup(undefined, {
		ai: () => credentials,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pairRunner(documentId, "bob");
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let runToken = runtime.connections.runToken(
		connection.connection.id,
		documentId,
		id,
		1,
		"implementation",
	);
	let ask = async () => {
		let response = await request(
			"/api/connector/ai-launch",
			{ run: runToken },
			undefined,
			connection.machineToken,
		);
		return { status: response.status, error: (await response.json()).error };
	};
	// GitHub's answer about bob becomes pending while his launch is made.
	meanwhile = async () => {
		await storage.githubRefusals.pend("bob", new Date(), "check-failed");
	};
	expect(await ask()).toEqual({ status: 503, error: "unavailable" });
	expect(ended).toEqual(["launch-1"]);
	await storage.githubRefusals.settle("bob", new Date(Date.now() + 1));
	// The machine's token is replaced while his launch is made.
	meanwhile = async () => {
		clock.offset = 30_000;
		let { token } = await (await request(
			"/api/connector/machine/token",
			{},
			undefined,
			connection.machineToken,
		)).json();
		await request("/api/connector/machine", undefined, undefined, token);
	};
	expect(await ask()).toEqual({ status: 401, error: "machine-revoked" });
	expect(ended).toEqual(["launch-1", "launch-2"]);
});

test("a build whose launch would be given no provider is refused before its agent starts, saying why, and one whose document ended is refused as ended", async () => {
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let answer: Pick<AiLaunchGrants, "withheld" | "ended"> | AiCredentialError = { withheld: [] };
	let credentials = {
		async launch() {
			if (answer instanceof AiCredentialError) throw answer;
			return { launchId: "launch-1", launchToken: "chopin_launch_1", grants: [], ...answer };
		},
	} as unknown as AiCredentials;
	let { documentId, request, pairRunner, runtime } = await setup(undefined, {
		ai: () => credentials,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pairRunner(documentId, "bob");
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let runToken = runtime.connections.runToken(
		connection.connection.id,
		documentId,
		id,
		1,
		"implementation",
	);
	let ask = async () => {
		let response = await request(
			"/api/connector/ai-launch",
			{ run: runToken },
			undefined,
			connection.machineToken,
		);
		return { status: response.status, body: await response.json() };
	};
	answer = { withheld: [{ provider: "github-copilot", reason: "no-copilot-access" }] };
	expect(await ask()).toEqual({
		status: 409,
		body: { error: "no-ai-account", message: NO_AI_ACCOUNT_RUN },
	});
	answer = { withheld: [{ provider: "github-copilot", reason: "copilot-unavailable" }] };
	let unchecked = await ask();
	expect(unchecked).toEqual({
		status: 409,
		body: { error: "no-ai-account", message: AI_ACCOUNT_UNCHECKED_RUN },
	});
	expect(unchecked.body.message).not.toMatch(/subscription/i);
	answer = { withheld: [], ended: true };
	expect(await ask()).toMatchObject({ status: 409, body: { error: "launch-ended" } });
	// While GitHub's answer about the starter is pending the run asks again; once GitHub refused
	// them, nothing of theirs starts until they sign in again.
	answer = new AiCredentialError("GitHub hasn't confirmed this person's sign-in yet", 503);
	expect(await ask()).toMatchObject({ status: 503, body: { error: "unavailable" } });
	answer = new AiCredentialError("GitHub refused this person's authorization of Chopin", 403);
	expect(await ask()).toMatchObject({ body: { error: "starter-cannot-push" } });
});

test("a build's MCP token acts as whoever asked for it, on the build's machine, until it ends", async () => {
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { documentId, request, pairRunner, runtime, auth } = await setup(undefined, {
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pairRunner(documentId, "bob");
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let runToken = runtime.connections.runToken(
		connection.connection.id,
		documentId,
		id,
		1,
		"implementation",
	);
	let minted = await (await request(
		"/api/connector/mcp-token",
		{ run: runToken },
		undefined,
		connection.machineToken,
	)).json();
	let adapter = hosted(auth as never, undefined, { launchCaller: runtime.mcpCaller });
	let caller = () =>
		adapter.caller(
			new Request("https://chopin.test/mcp", {
				headers: { authorization: `Bearer ${minted.token}` },
			}),
		);
	expect((await caller())?.user).toMatchObject({ id: "bob", login: "bob" });
	builds.delete(`${documentId} ${id}`);
	expect(await caller()).toBeUndefined();
});

test("a build's MCP token minted with a machine token replaced since acts as nobody", async () => {
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { documentId, request, pairRunner, runtime, auth, clock } = await setup(undefined, {
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pairRunner(documentId, "bob");
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let runToken = runtime.connections.runToken(
		connection.connection.id,
		documentId,
		id,
		1,
		"implementation",
	);
	let minted = await (await request(
		"/api/connector/mcp-token",
		{ run: runToken },
		undefined,
		connection.machineToken,
	)).json();
	let adapter = hosted(auth as never, undefined, { launchCaller: runtime.mcpCaller });
	let caller = () =>
		adapter.caller(
			new Request("https://chopin.test/mcp", {
				headers: { authorization: `Bearer ${minted.token}` },
			}),
		);
	expect((await caller())?.user).toMatchObject({ id: "bob" });
	clock.offset = 30_000;
	let { token } = await (await request(
		"/api/connector/machine/token",
		{},
		undefined,
		connection.machineToken,
	)).json();
	expect((await caller())?.user).toMatchObject({ id: "bob" });
	await request("/api/connector/machine", undefined, undefined, token);
	expect(await caller()).toBeUndefined();
});

test("a build's credential gets a token for Chopin's tools only on the machine its build records now, before and after a restart", async () => {
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let implementations = () =>
		({
			build: async (document: string, id: string) => builds.get(`${document} ${id}`),
			going: async () => [],
			place: async () => {},
			connected: async () => {},
		}) as unknown as ImplementationConnector;
	let before = await setup(undefined, { implementations });
	let connection = await before.pairRunner(before.documentId, "bob");
	let id = crypto.randomUUID();
	let key = `${before.documentId} ${id}`;
	let runToken = before.runtime.connections.runToken(
		connection.connection.id,
		before.documentId,
		id,
		1,
		"implementation",
	);
	let ask = (server: typeof before) =>
		server.request(
			"/api/connector/mcp-token",
			{ run: runToken },
			undefined,
			connection.machineToken,
		);
	builds.set(key, { repository: "org/repo", starter: "bob", machineId: connection.machine });
	expect((await ask(before)).status).toBe(200);
	// Taken back from its machine, the build waits in the line again, though the connection it was
	// handed to still holds its credential: that connection gets nothing more for it.
	builds.set(key, { repository: "org/repo", starter: "bob" });
	expect((await (await ask(before)).json()).error).toBe("run-unknown");
	// After a restart nothing in memory says which connection holds the credential.
	let { request } = await setup({ storage: before.storage, lease: before.lease }, {
		implementations,
	});
	let mint = () =>
		request("/api/connector/mcp-token", { run: runToken }, undefined, connection.machineToken);
	// Back in the line, on no machine: the runner's lease alone doesn't put the build here.
	builds.set(key, { repository: "org/repo", starter: "bob" });
	let queued = await mint();
	expect(queued.status).toBe(409);
	expect((await queued.json()).error).toBe("run-unknown");
	builds.set(key, { repository: "org/repo", starter: "bob", machineId: "another-machine" });
	expect((await (await mint()).json()).error).toBe("run-unknown");
	builds.set(key, { repository: "org/repo", starter: "bob", machineId: connection.machine });
	let minted = await mint();
	expect(minted.status).toBe(200);
	expect((await minted.json()).token).toStartWith("chopin_mcp2_");
});

test("a build begun before its person signed out everywhere gets no token for Chopin's tools again, and one begun after does", async () => {
	let builds = new Map<
		string,
		{ repository: string; starter: string; machineId?: string; startedAt?: number }
	>();
	let implementations = () =>
		({
			build: async (document: string, id: string) => builds.get(`${document} ${id}`),
			going: async () => [],
			place: async () => {},
			connected: async () => {},
		}) as unknown as ImplementationConnector;
	let { documentId, pairRunner, runtime, request, sessions } = await setup(undefined, {
		implementations,
	});
	let connection = await pairRunner(documentId, "bob");
	let build = (startedAt?: number) => {
		let id = crypto.randomUUID();
		builds.set(`${documentId} ${id}`, {
			repository: "org/repo",
			starter: "bob",
			machineId: connection.machine,
			...(startedAt === undefined ? {} : { startedAt }),
		});
		return runtime.connections.runToken(
			connection.connection.id,
			documentId,
			id,
			1,
			"implementation",
		);
	};
	let mint = async (runToken: string) => {
		let answer = await request(
			"/api/connector/mcp-token",
			{ run: runToken },
			undefined,
			connection.machineToken,
		);
		return answer.status === 200 ? "minted" : (await answer.json()).error;
	};
	let earlier = build(Date.now() - 1_000);
	// One recorded before builds kept when they began counts as begun before.
	let untimed = build();
	expect(await mint(earlier)).toBe("minted");
	expect(await mint(untimed)).toBe("minted");
	await sessions.signOutEverywhere("bob");
	await Bun.sleep(2);
	let later = build(Date.now());
	expect(await mint(earlier)).toBe("run-unknown");
	expect(await mint(untimed)).toBe("run-unknown");
	expect(await mint(later)).toBe("minted");
});

test("a launch's token reaches Chopin's tools until its machine token is replaced, and its token for another audience never does", async () => {
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { documentId, request, pairRunner, runtime, auth, clock } = await setup(undefined, {
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pairRunner(documentId, "bob");
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let runToken = runtime.connections.runToken(
		connection.connection.id,
		documentId,
		id,
		1,
		"implementation",
	);
	let mcp = (await (await request(
		"/api/connector/mcp-token",
		{ run: runToken },
		undefined,
		connection.machineToken,
	)).json()).token as string;
	expect(mcp).toStartWith("chopin_mcp2_");
	// The same launch's token for git, as this server signs it.
	let tokens = new McpTokens(auth.config.encryptionKey, auth.config.origin);
	let launch = tokens.read(mcp, auth.clock().getTime(), "mcp")!;
	let git = tokens.mint({ ...launch, machineToken: launch.machineToken! }, "git");
	let adapter = hosted(auth as never, undefined, { launchCaller: runtime.mcpCaller });
	let caller = (token: string) =>
		adapter.caller(
			new Request("https://chopin.test/mcp", { headers: { authorization: `Bearer ${token}` } }),
		);
	expect((await caller(mcp))?.user).toMatchObject({ id: "bob" });
	expect(await caller(git)).toBeUndefined();
	expect(await caller("chopin_mcp2_" + git.slice("chopin_git_".length))).toBeUndefined();
	clock.offset = 30_000;
	let { token } = await (await request(
		"/api/connector/machine/token",
		{},
		undefined,
		connection.machineToken,
	)).json();
	await request("/api/connector/machine", undefined, undefined, token);
	expect(await caller(mcp)).toBeUndefined();
});

for (let [how, pass] of PASSES) {
	test(`git relies on GitHub's word that a person may push for no more than 30 seconds ${how}`, async () => {
		let pushers = new Set(["bob"]);
		let { app } = fakeApp(pushers);
		let asked = 0;
		let repositoryFor = app.repositoryFor;
		app.repositoryFor = (...args) => {
			asked++;
			return repositoryFor(...args);
		};
		let secret = "g".repeat(40);
		let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
		let { documentId, request, pairRunner, runtime, auth, clock } = await setup(undefined, {
			app,
			gitProxy: { secret },
			implementations: () =>
				({
					build: async (document: string, id: string) => builds.get(`${document} ${id}`),
					going: async () => [],
					place: async () => {},
					connected: async () => {},
				}) as unknown as ImplementationConnector,
		});
		let connection = await pairRunner(documentId, "bob");
		let id = crypto.randomUUID();
		builds.set(`${documentId} ${id}`, {
			repository: "org/repo",
			starter: "bob",
			machineId: connection.machine,
		});
		let runToken = runtime.connections.runToken(
			connection.connection.id,
			documentId,
			id,
			1,
			"implementation",
		);
		let mcp = (await (await request(
			"/api/connector/mcp-token",
			{ run: runToken },
			undefined,
			connection.machineToken,
		)).json()).token as string;
		let tokens = new McpTokens(auth.config.encryptionKey, auth.config.origin);
		let launch = tokens.read(mcp, auth.clock().getTime(), "mcp")!;
		let git = tokens.mint({ ...launch, machineToken: launch.machineToken! }, "git");
		let access = async () => {
			let answer = await request("/api/internal/git/access", { token: git }, undefined, secret);
			return answer.status === 200 ? "push" : (await answer.json()).error;
		};
		expect(await access()).toBe("push");
		expect(asked).toBe(1);

		pushers.delete("bob");
		pass(clock, 29_000);
		expect(await access()).toBe("push");
		expect(asked).toBe(1);
		pass(clock, 1_000);
		expect(await access()).not.toBe("push");
		expect(asked).toBe(2);
	});
}

test("a Planner's pull request write sends nothing once the turn whose person it credits has ended, though the Planner stays live", async () => {
	let { world: githubWorld } = await import("../github/as-app.test-fixtures");
	let github = githubWorld();
	github.named.nodeId = "repo";
	github.outside.recreate("chopin/fix", "c1");
	let sessions = new Map<string, SessionLaunch>();
	let credentials = {
		sessionLaunch: async (token: string) => sessions.get(token),
		endedLaunches: new EndedLaunches(),
	} as unknown as AiCredentials;
	let { documentId, request, pairRunner, runtime, storage, lease } = await setup(undefined, {
		ai: () => credentials,
		app: {
			...github.app,
			installation: async () => ({
				id: "77",
				suspended: false,
				permissions: { pull_requests: "write", contents: "write", metadata: "read" },
			}),
		},
		pullRequestApi: github.api,
		githubTools: true,
	});
	let connection = await pairRunner(documentId);
	let credential = "chopin_p_" + "c".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
		requester: "alice",
	});
	let minted = await (await request(
		"/api/connector/mcp-token",
		{ planner: credential },
		undefined,
		connection.machineToken,
	)).json();
	let key = { repositoryId: "repo", ref: "refs/heads/chopin/fix" };
	let until = new Date(Date.now() + 60_000);
	await storage.documentRefs.take(lease, {
		...key,
		holder: "proxy",
		documentId,
		operation: "create",
		now: new Date(),
		until,
	});
	await storage.documentRefs.created(lease, { ...key, holder: "proxy", sha: "c1" });
	sessions.set("chopin_launch_alice", {
		launchId: "launch-alice",
		expiresAt: Date.now() + 3_600_000,
		userId: "alice",
		sessionId: "session-1",
		machineId: connection.machine,
		channelId: documentId,
	});
	github.nodeIds.set("alice", "alice");
	github.pushers.add("alice");
	let caller = await runtime.mcpCaller(minted.token, "chopin_launch_alice");
	expect(caller?.user.id).toBe("alice");
	// The turn ends while the call prepares, after the branch is held; the Planner and its token
	// stay live.
	let tip = github.api.branchTip.bind(github.api);
	github.api.branchTip = async (...args) => {
		sessions.delete("chopin_launch_alice");
		return tip(...args);
	};
	let outcome = await caller!.launch!.github!.openPullRequest({
		head: "chopin/fix",
		base: "main",
		title: "Fix",
	});
	expect(outcome).toMatchObject({ kind: "refused", code: "hold-lapsed" });
	expect(github.writes).toEqual([]);
	expect(await runtime.mcpCaller(minted.token)).toBeDefined();
});

test("a Planner's pull request write sends nothing when the turn's launch ends, or runs out, during the last read of the machine's token", async () => {
	for (let how of ["ends", "runs out"] as const) await turnLaunchEndsAtLastRead(how);
});

async function turnLaunchEndsAtLastRead(how: "ends" | "runs out") {
	let { world: githubWorld } = await import("../github/as-app.test-fixtures");
	let github = githubWorld();
	github.named.nodeId = "repo";
	github.outside.recreate("chopin/fix", "c1");
	let sessions = new Map<string, SessionLaunch>();
	let ended = new EndedLaunches();
	let credentials = {
		sessionLaunch: async (token: string) => sessions.get(token),
		endedLaunches: ended,
	} as unknown as AiCredentials;
	let { documentId, request, pairRunner, runtime, storage, lease, clock } = await setup(undefined, {
		ai: () => credentials,
		app: {
			...github.app,
			installation: async () => ({
				id: "77",
				suspended: false,
				permissions: { pull_requests: "write", contents: "write", metadata: "read" },
			}),
		},
		pullRequestApi: github.api,
		githubTools: true,
	});
	let connection = await pairRunner(documentId);
	let credential = "chopin_p_" + "e".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
		requester: "alice",
	});
	let minted = await (await request(
		"/api/connector/mcp-token",
		{ planner: credential },
		undefined,
		connection.machineToken,
	)).json();
	let key = { repositoryId: "repo", ref: "refs/heads/chopin/fix" };
	await storage.documentRefs.take(lease, {
		...key,
		holder: "proxy",
		documentId,
		operation: "create",
		now: new Date(),
		until: new Date(Date.now() + 60_000),
	});
	await storage.documentRefs.created(lease, { ...key, holder: "proxy", sha: "c1" });
	sessions.set("chopin_launch_alice", {
		launchId: "launch-alice",
		// The turn's launch runs out ten seconds from now, long before the branch's hold does.
		expiresAt: Date.now() + 10_000,
		userId: "alice",
		sessionId: "session-1",
		machineId: connection.machine,
		channelId: documentId,
	});
	github.nodeIds.set("alice", "alice");
	github.pushers.add("alice");
	let caller = await runtime.mcpCaller(minted.token, "chopin_launch_alice");
	expect(caller?.user.id).toBe("alice");
	// Before the write, the machine is read four times: its token, then the launch's gate and its
	// machine with the turn, then its token again. The turn's launch ends, or runs out, as that last
	// read runs: everything read before it said it was live, and the Planner stays live.
	let read = storage.machines.get.bind(storage.machines);
	let reads = 0;
	let armed = false;
	storage.machines.get = async id => {
		if (armed && ++reads === 4) {
			if (how === "ends") ended.ended("launch-alice");
			else clock.offset += 15_000;
		}
		return await read(id);
	};
	let tip = github.api.branchTip.bind(github.api);
	github.api.branchTip = async (...args) => {
		armed = true;
		return tip(...args);
	};
	let outcome = await caller!.launch!.github!.openPullRequest({
		head: "chopin/fix",
		base: "main",
		title: "Fix",
	});
	expect(reads, how).toBe(4);
	expect(outcome, how).toMatchObject({ kind: "refused", code: "hold-lapsed" });
	expect(github.writes, how).toEqual([]);
}

test("a Planner's MCP call is made as the person whose live turn launch it carries, on its machine and document, and as nobody otherwise", async () => {
	let sessions = new Map<string, SessionLaunch>();
	let credentials = {
		sessionLaunch: async (token: string) => sessions.get(token),
		endedLaunches: new EndedLaunches(),
	} as unknown as AiCredentials;
	let { documentId, request, pairRunner, runtime, storage, auth } = await setup(undefined, {
		ai: () => credentials,
	});
	let connection = await pairRunner(documentId);
	let credential = "chopin_p_" + "b".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
		requester: "alice",
	});
	let minted = await (await request(
		"/api/connector/mcp-token",
		{ planner: credential },
		undefined,
		connection.machineToken,
	)).json();
	let adapter = hosted(auth as never, undefined, { launchCaller: runtime.mcpCaller });
	let caller = (launch?: string) =>
		adapter.caller(
			new Request("https://chopin.test/mcp", {
				headers: {
					authorization: `Bearer ${minted.token}`,
					...(launch ? { "x-chopin-launch": launch } : {}),
				},
			}),
		);
	sessions.set("chopin_launch_bob", {
		launchId: "launch-bob",
		expiresAt: Date.now() + 3_600_000,
		userId: "bob",
		sessionId: "session-1",
		machineId: connection.machine,
		channelId: documentId,
	});
	sessions.set("chopin_launch_elsewhere", {
		launchId: "launch-elsewhere",
		expiresAt: Date.now() + 3_600_000,
		userId: "bob",
		sessionId: "session-2",
		machineId: "another-machine",
		channelId: documentId,
	});
	// Bob's turn on Alice's Planner: made as Bob, whose account pays for what it starts.
	let bobs = await caller("chopin_launch_bob");
	expect(bobs?.user).toMatchObject({ id: "bob", login: "bob" });
	expect(bobs?.launch?.unpaid).toBeUndefined();
	// No launch named (an older client), one that has ended, or another machine's: made as nobody.
	for (let launch of [undefined, "chopin_launch_ended", "chopin_launch_elsewhere"]) {
		let nobody = await caller(launch);
		expect(nobody?.launch?.unpaid).toBe(true);
		expect(nobody?.user.id).toBe("alice");
	}
	// Bob's launch ended as Alice's turn began: a late call of his turn is made as nobody.
	sessions.delete("chopin_launch_bob");
	expect((await caller("chopin_launch_bob"))?.launch?.unpaid).toBe(true);
	// A client that runs only its owner's turns names no launch, and its calls are its owner's; one
	// that runs each turn on its own person's is held to the launch it names.
	for (let turnLaunches of [false, true]) {
		let detach = attachLink(
			documentId,
			{ launchesAi: true, turnLaunches, machineId: connection.machine } as AgentLink,
		);
		try {
			let made = await caller();
			expect(made?.user.id).toBe("alice");
			expect(made?.launch?.unpaid).toBe(turnLaunches ? true : undefined);
		} finally {
			detach();
		}
	}
	// The document's Planner moved to another machine whose client runs only its owner's turns: a
	// call this machine's token still makes, out of any turn of its own, is nobody's, not the owner's.
	let detach = attachLink(
		documentId,
		{ launchesAi: true, turnLaunches: false, machineId: "another-machine" } as AgentLink,
	);
	try {
		expect((await caller())?.launch?.unpaid).toBe(true);
	} finally {
		detach();
	}
});

test("a Planner's MCP call made as nobody is logged: a tool call as it starts, every call as it ends, never its token or arguments", async () => {
	let { documentId, request, pairRunner, runtime, storage, auth } = await setup(undefined, {
		ai: () =>
			({ sessionLaunch: async () => undefined, endedLaunches: new EndedLaunches() }) as never,
	});
	let connection = await pairRunner(documentId);
	let credential = "chopin_p_" + "c".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
		requester: "alice",
	});
	let minted = await (await request(
		"/api/connector/mcp-token",
		{ planner: credential },
		undefined,
		connection.machineToken,
	)).json();
	let mcp = handler(hosted(auth as never, undefined, { launchCaller: runtime.mcpCaller }));
	let post = (body: string) =>
		mcp(
			new Request("https://chopin.test/mcp", {
				method: "POST",
				headers: {
					authorization: `Bearer ${minted.token}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body,
			}),
		);
	let call = (method: string, params: Record<string, unknown> = {}) =>
		post(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
	let said = spyOn(console, "info").mockImplementation(() => {});
	try {
		let refused = await (await call("tools/call", {
			name: "invoke_planner",
			arguments: { id: documentId, instruction: "Plan the private launch." },
		})).json();
		expect(refused.result.structuredContent.code).toBe("turn-required");
		expect((await (await call("tools/list")).json()).result.tools.length).toBeGreaterThan(0);
		expect((await (await post("{ not json, private launch")).json()).error.code).toBe(-32700);
		let lines = said.mock.calls.map(args => args.join(" ")).filter(line =>
			line.startsWith("chopin: Planner MCP call")
		);
		let made = `chopin: Planner MCP call document=${documentId} machine=${connection.machine} `
			+ "as=nobody reason=no-live-turn";
		expect(lines).toEqual([
			`${made} method=tools/call tool=invoke_planner outcome=started`,
			`${made} method=tools/call tool=invoke_planner outcome=refused code=turn-required`,
			`${made} method=tools/list outcome=done`,
			`${made} method=other outcome=error code=-32700`,
		]);
		for (let line of said.mock.calls.map(args => args.join(" "))) {
			expect(line).not.toContain(minted.token);
			expect(line).not.toContain("private launch");
		}
	} finally {
		said.mockRestore();
	}
});

test("a Planner's write is made in the live turn its launch names, and refused once that launch ended or when none is named", async () => {
	let sessions = new Map<string, SessionLaunch>();
	let credentials = {
		sessionLaunch: async (token: string) => sessions.get(token),
		endedLaunches: new EndedLaunches(),
	} as unknown as AiCredentials;
	let { documentId, request, pairRunner, runtime, storage, auth } = await setup(undefined, {
		ai: () => credentials,
		app: fakeApp(new Set(["alice", "bob"])).app,
	});
	let connection = await pairRunner(documentId);
	let credential = "chopin_p_" + "c".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
		requester: "alice",
	});
	let minted = await (await request(
		"/api/connector/mcp-token",
		{ planner: credential },
		undefined,
		connection.machineToken,
	)).json();
	let mcp = handler(hosted(auth as never, undefined, { launchCaller: runtime.mcpCaller }));
	let call = async (name: string, arguments_: Record<string, unknown>, launch?: string) =>
		((await (await mcp(
			new Request("https://chopin.test/mcp", {
				method: "POST",
				headers: {
					authorization: `Bearer ${minted.token}`,
					"content-type": "application/json",
					...(launch ? { "x-chopin-launch": launch } : {}),
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: arguments_ },
				}),
			}),
		)).json()) as { result: { structuredContent: Record<string, unknown> } }).result
			.structuredContent;
	sessions.set("chopin_launch_bob", {
		launchId: "launch-bob",
		expiresAt: Date.now() + 3_600_000,
		userId: "bob",
		sessionId: "session-1",
		machineId: connection.machine,
		channelId: documentId,
	});
	let image = (byte: number) => ({
		id: documentId,
		data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, byte])
			.toString("base64"),
		mimeType: "image/png",
	});
	let sha256 = (byte: number) =>
		createHash("sha256")
			.update(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, byte]))
			.digest("hex");

	// In Bob's turn, as a Planner's picture is uploaded: the image is Bob's.
	expect(await call("upload_image", image(1), "chopin_launch_bob")).toMatchObject({
		path: `/images/${sha256(1)}.png`,
	});
	expect((await storage.images.get(documentId, sha256(1)))?.uploadedBy).toBe("bob");

	// Naming no launch, or another session's that isn't live: the document isn't changed.
	for (let launch of [undefined, "chopin_launch_ended"]) {
		expect(
			await call("update_document", {
				id: documentId,
				revision: 1,
				plan: "# Plan\n\nBy nobody.\n",
				idempotencyKey: "nobody-1",
			}, launch),
		).toMatchObject({ code: "turn-required" });
	}
	// Bob's launch ended as his turn did: a late edit of that turn is refused too.
	sessions.delete("chopin_launch_bob");
	expect(
		await call("update_document", {
			id: documentId,
			revision: 1,
			plan: "# Plan\n\nLate.\n",
			idempotencyKey: "late-1",
		}, "chopin_launch_bob"),
	).toMatchObject({ code: "turn-required" });
	// Nor is a picture the client uploads itself, naming no launch, or a plan source it records.
	expect(await call("upload_image", image(2))).toMatchObject({ code: "turn-required" });
	expect(await storage.images.get(documentId, sha256(2))).toBeUndefined();
	expect(
		await call("record_plan_source", {
			id: documentId,
			revision: 0,
			branch: "plans/release",
			commit: "c".repeat(40),
		}),
	).toMatchObject({ code: "turn-required" });
	// Reading still works for a call made in no turn.
	expect(await call("read_document", { id: documentId })).toMatchObject({ id: documentId });
});

async function storeSetup(origin?: string) {
	let storage = new MemoryStorage();
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let server = new FakeMachineStoreServer();
	let machineStores = new MachineStores({
		storage,
		server,
		clock: () => new Date(),
	});
	let context = await setup({ storage, lease }, {
		machineStores,
		...(origin ? { origin } : {}),
	});
	return { ...context, server, machineStores };
}

test("a pool machine gets no database of its own, only the server its launches' logins name, as every connector the pool runs reads it", async () => {
	let { auth, request, server } = await storeSetup();
	let { token } = await auth.machines.pairPool("pool-linux-1");
	// It takes no fields.
	let fielded = await request("/api/connector/machine-store", { launch: "l1" }, undefined, token);
	expect([fielded.status, (await fielded.json()).error]).toEqual([400, "invalid-request"]);
	let answer = await request("/api/connector/machine-store", {}, undefined, token);
	expect(answer.status).toBe(200);
	let said = await answer.json();
	// The answer the connector's tests are served.
	expect(said).toEqual(POOL_STORE_ANSWER);
	expect(server.passwords.size).toBe(0);
	// Read as this release's connector reads it, and as 0.0.67's, which pool images still run.
	expect(machineStoreAnswer(said)).toEqual({ url: said.url });
	expect(READ_BY_0_0_67.machineStore(said)).toBe(true);
});

test("retiring a drained pool machine whose launches' logins stay on says so, and asking again finishes it", async () => {
	// A pool machine has no database login of its own: what can stay on is its launches'.
	let refuse: string | undefined =
		"Chopin couldn't reach the database server at db.example.com:5432";
	let ended: string[] = [];
	let context = await setup(undefined, {
		operators: ["alice"],
		repositoryStores: {
			machineEnded: async (machineId: string) => {
				if (refuse) throw new Error(refuse);
				ended.push(machineId);
			},
		} as never,
	});
	let { machine } = await context.auth.machines.pairPool("pool-linux-1");
	let manage = (action: string) =>
		send(context, "POST", `/api/pool/machines/${machine.id}/${action}`, {
			body: {},
			cookie: context.alice.cookie,
		});
	expect((await manage("drain")).status).toBe(204);
	// Revoked, but a login of it is still on: the scaler must not delete the VM yet.
	let refused = await manage("retire");
	expect(refused.status).toBe(503);
	let said = await refused.json();
	expect(said.error).toBe("machine-store-unavailable");
	expect(said.message).toContain("db.example.com:5432");
	expect(await manage("retire")).toHaveProperty("status", 503);
	expect(ended).toEqual([]);
	refuse = undefined;
	expect((await manage("retire")).status).toBe(204);
	expect(ended).toEqual([machine.id]);
});

test("without MACHINE_STORE_URL a machine is told there is no database login", async () => {
	let { pairPool, request } = await setup();
	let laptop = await pairPool();
	let asked = await request("/api/connector/machine-store", {}, undefined, laptop.machineToken);
	expect(asked.status).toBe(404);
});

test("a person's own machine is given no database of its own", async () => {
	let { personal, request } = await storeSetup();
	let laptop = await personal();
	let asked = await request("/api/connector/machine-store", {}, undefined, laptop.machineToken);
	expect(asked.status).toBe(404);
	expect(await asked.json()).toEqual({
		error: "not-found",
		message: "Chopin keeps no database of this machine.",
	});
});

/** chopin 0.0.30, from before microVMs, saying of its agents what a current one says. */
const OLDER = {
	[CONNECTOR_VERSION_HEADER]: "0.0.30",
	[CONNECTOR_PROTOCOL_HEADER]: "7",
	...MICROVMS,
};
/** chopin 0.0.30 saying its agents each run in a Windows session of their own. */
const OLDER_WINDOWS = {
	[CONNECTOR_VERSION_HEADER]: "0.0.30",
	[CONNECTOR_PROTOCOL_HEADER]: "7",
	...WINDOWS_SESSIONS,
};
/** A current connector that doesn't say where its agents run. */
const UNSAID = {
	[CONNECTOR_VERSION_HEADER]: "dev",
	[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
};
/** A current connector whose agents each run in a Windows session of their own. */
const WINDOWS = {
	[CONNECTOR_VERSION_HEADER]: "dev",
	[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
	...WINDOWS_SESSIONS,
};

/**
 * `ask` from an older connector is told to update, whatever it says of its agents, and from one that
 * doesn't say, refused.
 */
async function repositoryStoreSetup() {
	let storage = new MemoryStorage();
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let server = new FakeMachineStoreServer();
	let repositoryStores = new RepositoryStores({
		writer: () => true,
		storage,
		lease: () => lease,
		machineMay: storedMachineMay(storage.machines),
		server,
		key: new Uint8Array(32).fill(6),
		clock: () => new Date(),
		live: async () => undefined,
	});
	let { app } = fakeApp();
	let context = await setup({ storage, lease }, { repositoryStores, app, operators: ["alice"] });
	/** A Planner credential for `channelId` on a machine, placed there for `requester`. */
	let planner = async (machineId: string, channelId: string, requester = "alice") => {
		let credential = "chopin_p_" + crypto.randomUUID().replaceAll("-", "").padEnd(43, "q");
		await storage.plannerCredentials.put({
			digest: credentialDigest(credential),
			machineId,
			channelId,
			expiresAt: new Date(Date.now() + 900_000),
			requester,
		});
		return credential;
	};
	let ask = (token: string, body: unknown, headers: Record<string, string> = CURRENT) =>
		context.request("/api/connector/repository-store", body, undefined, token, headers);
	let end = (token: string, login: string) =>
		context.request("/api/connector/repository-store/end", { login }, undefined, token);
	return { ...context, lease, server, repositoryStores, planner, ask, end, app };
}

test("a pool machine's Planner gets an MCP token and a repository login only while the machine is its document's runner", async () => {
	let { auth, documentId, document, request, storage, lease, ask, runtime } =
		await repositoryStoreSetup();
	let { machine, token } = await auth.machines.pairPool("pool-linux-1");
	// The Planner the line placed there for alice, as its credential names her.
	let credential = "chopin_p_" + "p".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: machine.id,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
		requester: "alice",
	});
	let mcp = () => request("/api/connector/mcp-token", { planner: credential }, undefined, token);
	let login = () => ask(token, { planner: credential });
	let refused = async (answer: Response) => {
		expect(answer.status).toBe(409);
		expect((await answer.json()).error).toBe("run-unknown");
	};
	// A spare, the runner of no document: nothing.
	await refused(await mcp());
	await refused(await login());
	// Leased as another document's runner: still nothing for this one.
	let runner = (id: string) =>
		storage.machines.lease(lease, machine.id, {
			key: runnerKey(id, "alice"),
			document: id,
			userId: "alice",
		}, new Date());
	expect(await runner(await document("elsewhere"))).toBe(true);
	await refused(await mcp());
	await refused(await login());
	// The runner of its document: both.
	let other = await auth.machines.pairPool("pool-linux-2");
	expect(
		await storage.machines.lease(lease, other.machine.id, {
			key: runnerKey(documentId, "alice"),
			document: documentId,
			userId: "alice",
		}, new Date()),
	).toBe(true);
	let ownCredential = "chopin_p_" + "q".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(ownCredential),
		machineId: other.machine.id,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
		requester: "alice",
	});
	let minted = await request(
		"/api/connector/mcp-token",
		{ planner: ownCredential },
		undefined,
		other.token,
	);
	expect(minted.status).toBe(200);
	let mcpToken = (await minted.json()).token as string;
	expect(await runtime.mcpCaller(mcpToken)).toBeDefined();
	expect((await ask(other.token, { planner: ownCredential })).status).toBe(200);
	// Spent: what it was given stops, and nothing more comes.
	expect(await storage.machines.spend(lease, other.machine.id, new Date())).toBe(true);
	expect(await runtime.mcpCaller(mcpToken)).toBeUndefined();
	await refused(
		await request("/api/connector/mcp-token", { planner: ownCredential }, undefined, other.token),
	);
	await refused(await ask(other.token, { planner: ownCredential }));
});

test("a run's login ask checks again, as it acts, that its run is still on the machine", async () => {
	let storage = new MemoryStorage();
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let asked: Parameters<RepositoryStores["open"]>[0][] = [];
	class Watched extends RepositoryStores {
		override open(launch: Parameters<RepositoryStores["open"]>[0]) {
			asked.push(launch);
			return super.open(launch);
		}
	}
	let repositoryStores = new Watched({
		storage,
		lease: () => lease,
		writer: () => true,
		machineMay: storedMachineMay(storage.machines),
		server: new FakeMachineStoreServer(),
		key: new Uint8Array(32).fill(6),
		clock: () => new Date(),
		live: async () => undefined,
	});
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { app } = fakeApp();
	let { documentId, request, pairRunner, runtime } = await setup({ storage, lease }, {
		repositoryStores,
		app,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let laptop = await pairRunner(documentId, "bob");
	let id = crypto.randomUUID();
	let build = { repository: "org/repo", starter: "bob", machineId: laptop.machine };
	builds.set(`${documentId} ${id}`, build);
	let run = runtime.connections.runToken(
		laptop.connection.id,
		documentId,
		id,
		1,
		"implementation",
	);
	let answer = await request(
		"/api/connector/repository-store",
		{ run },
		undefined,
		laptop.machineToken,
		CURRENT,
	);
	expect(answer.status).toBe(200);
	let [launch] = asked;
	expect(await launch?.current?.()).toBe(true);
	// The run moved to another machine after its ask was let in: the ask ends nothing there.
	builds.set(`${documentId} ${id}`, { ...build, machineId: crypto.randomUUID() });
	expect(await launch?.current?.()).toBe(false);
	builds.delete(`${documentId} ${id}`);
	expect(await launch?.current?.()).toBe(false);
});

/**
 * A run's ask for its repository login, through the real route and store, with a hook on every read
 * of a machine and of the run made after the login was made on the database server.
 */
async function runLoginAsk(
	after: {
		machineRead?: (nth: number) => Promise<void> | void;
		runRead?: (nth: number) => Promise<void> | void;
	},
) {
	let storage = new MemoryStorage();
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let server = new FakeMachineStoreServer();
	let repositoryStores = new RepositoryStores({
		writer: () => true,
		storage,
		lease: () => lease,
		machineMay: storedMachineMay(storage.machines),
		server,
		key: new Uint8Array(32).fill(6),
		clock: () => new Date(),
		live: async () => undefined,
	});
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let made = () => server.calls.some(call => call.startsWith("login "));
	let runReads = 0;
	let { app } = fakeApp();
	let { documentId, request, pairRunner, runtime } = await setup({ storage, lease }, {
		repositoryStores,
		app,
		implementations: () =>
			({
				build: async (document: string, id: string) => {
					if (made()) await after.runRead?.(++runReads);
					return builds.get(`${document} ${id}`);
				},
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let laptop = await pairRunner(documentId, "bob");
	let id = crypto.randomUUID();
	let build = { repository: "org/repo", starter: "bob", machineId: laptop.machine };
	builds.set(`${documentId} ${id}`, build);
	let run = runtime.connections.runToken(
		laptop.connection.id,
		documentId,
		id,
		1,
		"implementation",
	);
	let machines = storage.machines;
	let read = machines.get.bind(machines);
	let machineReads = 0;
	machines.get = async (machineId: string) => {
		if (made()) await after.machineRead?.(++machineReads);
		return await read(machineId);
	};
	let elsewhere = new Machines(storage, () => new Date(), { key: new Uint8Array(32).fill(3) });
	return {
		/** The run goes to another machine. */
		move: () => builds.set(`${documentId} ${id}`, { ...build, machineId: crypto.randomUUID() }),
		/** The build stops, as its machine reports it done, and its stop is written. */
		stop: () => {
			builds.delete(`${documentId} ${id}`);
			runtime.buildEnded(documentId, id);
		},
		/** Another process replaces the asking machine's token. */
		replace: async () => {
			let machine = (await read(laptop.machine))!;
			let replacement = "chopin_m_"
				+ crypto.randomUUID().replaceAll("-", "").padEnd(43, "R").slice(0, 43);
			await storage.machines.issueToken(machine.id, { tokenHash: machine.tokenHash }, {
				hash: new Uint8Array(new Bun.CryptoHasher("sha256").update(replacement).digest()),
				issuedAt: new Date(),
			});
			await elsewhere.authenticate(replacement);
		},
		ask: async () => {
			let answer = await request(
				"/api/connector/repository-store",
				{ run },
				undefined,
				laptop.machineToken,
				CURRENT,
			);
			let login = server.calls.find(call => call.startsWith("login "))?.slice("login ".length);
			return {
				status: answer.status,
				error: (await answer.json()).error,
				kept: await storage.repositoryLogins.bySlot(`run:${id}`),
				role: (await server.repositoryLogins()).find(role => role.login === login)?.state,
			};
		},
		/** The run's login as storage and the database server keep it, once every end under way is done. */
		login: async () => {
			await repositoryStores.close();
			let login = server.calls.find(call => call.startsWith("login "))?.slice("login ".length);
			return {
				kept: await storage.repositoryLogins.bySlot(`run:${id}`),
				role: (await server.repositoryLogins()).find(role => role.login === login)?.state,
			};
		},
	};
}

test("a build's login to its repository's database ends as the build stops", async () => {
	let asking = await runLoginAsk({});
	expect(await asking.ask()).toMatchObject({ status: 200, role: "live" });
	asking.stop();
	expect(await asking.login()).toEqual({ kept: undefined, role: "retired" });
});

test("a run that moves while Chopin reads its machine before reading the run gets no login, and the login made for it ends", async () => {
	// The machine's token, then the machine's own gate, are read before the run.
	for (let nth of [1, 2]) {
		let asking = await runLoginAsk({ machineRead: at => void (at === nth && asking.move()) });
		expect({ nth, ...await asking.ask() }).toEqual({
			nth,
			status: 503,
			error: "machine-store-unavailable",
			kept: undefined,
			role: "retired",
		});
	}
});

test("a run that stops while Chopin reads its machine's token after reading the run gets no login, and the login made for it ends", async () => {
	// The machine's token, the machine's own gate, the run, then the machine's token again.
	let asking = await runLoginAsk({ machineRead: at => void (at === 3 && asking.stop()) });
	expect(await asking.ask()).toEqual({
		status: 503,
		error: "machine-store-unavailable",
		kept: undefined,
		role: "retired",
	});
});

test("a run whose machine's token is replaced while Chopin reads the run gets no login, and the login made for it ends", async () => {
	let asking = await runLoginAsk({ runRead: async () => await asking.replace() });
	expect(await asking.ask()).toEqual({
		status: 401,
		error: "machine-revoked",
		kept: undefined,
		role: "retired",
	});
});

test("a retried investigation gets a new login to its repository's database, and its earlier attempt's stops working", async () => {
	let { alice, documentId, request, tool, pairPool, ask, server, repositoryStores } =
		await repositoryStoreSetup();
	let connection = await pairPool();
	let id = crypto.randomUUID();
	let base = `/api/documents/${documentId}/experiments`;
	let started = async () => {
		await request(`${base}/${id}/run`, {}, alice.cookie);
		expect(text(await tool(connection.token, "wait_for_experiment", {}))).toEqual({ id });
		return text(await tool(connection.token, "claim_experiment", { id }));
	};
	let login = async (runToken: string) =>
		await (await ask(connection.machineToken, { run: runToken })).json();
	let database = repositoryStoreName("repo");
	await request(base, { id, brief: "Measure" }, alice.cookie);
	let first = await started();
	let before = await login(first.runToken);
	expect(server.admits(before.login, before.password, database, new Date())).toBe(true);
	await tool(connection.token, "fail_experiment", {
		id,
		generation: first.generation,
		error: "Stopped before finishing.",
	});
	await request(`${base}/${id}/retry`, {}, alice.cookie);
	let second = await started();
	let after = await login(second.runToken);
	await repositoryStores.close();
	expect(after.login).not.toBe(before.login);
	expect(server.admits(before.login, before.password, database, new Date())).toBe(false);
	expect(server.admits(after.login, after.password, database, new Date())).toBe(true);
	// The earlier attempt's run credential, still held on the machine, gets nothing of the next one's.
	expect((await login(first.runToken)).error).toBe("run-unknown");
	expect(server.admits(after.login, after.password, database, new Date())).toBe(true);
});

test("a pool machine's Planner whose credential was handed out before its person signed out everywhere gets nothing again, and one handed out after does", async () => {
	let { auth, documentId, request, storage, lease, ask, runtime, sessions } =
		await repositoryStoreSetup();
	let { machine, token } = await auth.machines.pairPool("pool-linux-1");
	expect(
		await storage.machines.lease(lease, machine.id, {
			key: runnerKey(documentId, "alice"),
			document: documentId,
			userId: "alice",
		}, new Date()),
	).toBe(true);
	let credential = async (createdAt: Date) => {
		let value = "chopin_p_" + crypto.randomUUID().replaceAll("-", "").padEnd(43, "q");
		await storage.plannerCredentials.put({
			digest: credentialDigest(value),
			machineId: machine.id,
			channelId: documentId,
			expiresAt: new Date(Date.now() + 900_000),
			requester: "alice",
			createdAt,
		});
		return value;
	};
	let mcp = async (planner: string) => {
		let answer = await request("/api/connector/mcp-token", { planner }, undefined, token);
		return answer.status === 200 ? (await answer.json()).token as string : undefined;
	};
	let github = async () =>
		(await (await request(
			"/api/connector/github-token",
			{ repository: "org/repo", purpose: "planner", document: documentId },
			undefined,
			token,
		)).json()) as { token?: string; error?: string };
	let earlier = await credential(new Date(Date.now() - 1_000));
	let mcpToken = await mcp(earlier);
	expect(mcpToken).toStartWith("chopin_mcp2_");
	expect(await runtime.mcpCaller(mcpToken!)).toBeDefined();
	expect((await ask(token, { planner: earlier })).status).toBe(200);
	expect((await github()).token).toStartWith("ghs_");

	await sessions.signOutEverywhere("alice");
	await Bun.sleep(2);
	expect(await runtime.mcpCaller(mcpToken!)).toBeUndefined();
	expect(await mcp(earlier)).toBeUndefined();
	expect((await ask(token, { planner: earlier })).status).not.toBe(200);
	// Nor a GitHub token for it.
	expect((await github()).error).toBe("run-unknown");

	let later = await credential(new Date());
	expect(await mcp(later)).toStartWith("chopin_mcp2_");
	expect((await ask(token, { planner: later })).status).toBe(200);
	expect((await github()).token).toStartWith("ghs_");
});

test("a Planner held for a person who signed out everywhere gets no GitHub token through its hold alone", async () => {
	let held: { machineId: string; userId: string } | undefined;
	let { app } = fakeApp();
	let { auth, documentId, request, storage, lease, sessions } = await setup(undefined, {
		app,
		attachments: () => ({ holding: () => held }) as unknown as PlannerAttachments,
	});
	let { machine, token } = await auth.machines.pairPool("pool-linux-1");
	expect(
		await storage.machines.lease(lease, machine.id, {
			key: runnerKey(documentId, "alice"),
			document: documentId,
			userId: "alice",
		}, new Date()),
	).toBe(true);
	held = { machineId: machine.id, userId: "alice" };
	let github = async () =>
		(await (await request(
			"/api/connector/github-token",
			{ repository: "org/repo", purpose: "planner", document: documentId },
			undefined,
			token,
		)).json()) as { token?: string; error?: string };
	expect((await github()).token).toStartWith("ghs_");
	await sessions.signOutEverywhere("alice");
	expect((await github()).error).toBe("run-unknown");
});

test("a launch gets a login of its own to its repository's database, shown its own credential", async () => {
	let { documentId, document, pairRunner, planner, ask, end, server } =
		await repositoryStoreSetup();
	let other = await document("elsewhere");
	let laptop = await pairRunner(documentId);
	let desk = await pairRunner(other, "bob", "pool-linux-2");
	let credential = await planner(laptop.machine, documentId);
	let first = await ask(laptop.machineToken, { planner: credential });
	expect(first.status).toBe(200);
	expect(first.headers.get("cache-control")).toBe("no-store");
	let login = await first.json();
	// Every field the connector's tests are served, read whole as this release's connector reads it
	// and as 0.0.67's, which pool images still run.
	expect(Object.keys(login).sort()).toEqual(Object.keys(REPOSITORY_STORE_ANSWER).sort());
	expect(repositoryStoreAnswer(login)).toEqual(login);
	expect(READ_BY_0_0_67.repositoryStore(login)).toBe(true);
	let database = repositoryStoreName("repo");
	expect(login.login).toStartWith(`${database}_`);
	expect(login.url).toBe(
		`postgresql://${login.login}@db.example.com:5432/${database}?sslmode=verify-full`,
	);
	expect(server.admits(login.login, login.password, database, new Date())).toBe(true);
	expect(await (await ask(laptop.machineToken, { planner: credential })).json()).toMatchObject({
		login: login.login,
		password: login.password,
	});
	// Another machine can't use this machine's credential, nor end its login.
	expect((await (await ask(desk.machineToken, { planner: credential })).json()).error)
		.toBe("credential-invalid");
	expect(await (await end(desk.machineToken, login.login)).json()).toEqual({ ended: false });
	// A document of another repository, on its own runner: a login of its own, to that one alone.
	let theirs =
		await (await ask(desk.machineToken, { planner: await planner(desk.machine, other, "bob") }))
			.json();
	expect(theirs.url).toEndWith(`/${repositoryStoreName("elsewhere")}?sslmode=verify-full`);
	expect(server.admits(theirs.login, theirs.password, database, new Date())).toBe(false);
	expect(await (await end(laptop.machineToken, login.login)).json()).toEqual({ ended: true });
	expect(server.logins.has(login.login)).toBe(false);
	expect(server.admits(theirs.login, theirs.password, repositoryStoreName("elsewhere"), new Date()))
		.toBe(true);
	// No spare Planner's login: a spare is the runner of no document yet.
	let spare = await ask(laptop.machineToken, {
		spare: "spare-0123456789ab",
		repository: "org/repo",
	});
	expect(spare.ok).toBe(false);
	expect(server.logins.size).toBe(1);
	expect((await (await ask(laptop.machineToken, { run: "chopin_r_unknown" })).json()).error)
		.toBe("credential-invalid");
});

test("a Planner Chopin stopped on a machine gets its login back only with a credential issued since", async () => {
	let { documentId, pairRunner, planner, ask, server, storage, repositoryStores, lease } =
		await repositoryStoreSetup();
	let laptop = await pairRunner(documentId);
	let before = await planner(laptop.machine, documentId);
	let login = await (await ask(laptop.machineToken, { planner: before })).json();
	// Chopin stops running it there: its credentials go, then its login.
	await storage.plannerCredentials.deleteForMachine(lease, laptop.machine, documentId);
	await repositoryStores.withdrawn(laptop.machine, documentId);
	expect(server.logins.has(login.login)).toBe(false);
	expect((await ask(laptop.machineToken, { planner: before })).ok).toBe(false);
	expect(server.logins.has(login.login)).toBe(false);
	// Chopin asks the machine to run it again, while the same Planner still runs there.
	let since = await planner(laptop.machine, documentId);
	let back = await (await ask(laptop.machineToken, { planner: since })).json();
	expect(back).toMatchObject({ login: login.login, password: login.password });
	expect(server.admits(login.login, login.password, repositoryStoreName("repo"), new Date())).toBe(
		true,
	);
});

test("a Planner of an archived document is refused its login in words no connector reads as an older Chopin", async () => {
	let { documentId, pairRunner, planner, ask, storage } = await repositoryStoreSetup();
	let laptop = await pairRunner(documentId);
	let credential = await planner(laptop.machine, documentId);
	await storage.channels.archive({
		id: documentId,
		now: new Date(),
		lease: await testLease(storage),
	});
	let refused = await ask(laptop.machineToken, { planner: credential });
	expect(refused.status).not.toBe(404);
	expect((await refused.json()).error).toBe("credential-invalid");
});

test("a revoked machine's launches lose their logins to their repositories' databases", async () => {
	let { alice, documentId, pairRunner, planner, ask, request, server } =
		await repositoryStoreSetup();
	let laptop = await pairRunner(documentId);
	let login =
		await (await ask(laptop.machineToken, { planner: await planner(laptop.machine, documentId) }))
			.json();
	expect(server.logins.has(login.login)).toBe(true);
	expect(
		(await request(`/api/pool/machines/${laptop.machine}/revoke`, {}, alice.cookie)).status,
	)
		.toBe(200);
	expect(server.logins.has(login.login)).toBe(false);
	expect((await ask(laptop.machineToken, { planner: "chopin_p_" + "z".repeat(43) })).ok).toBe(
		false,
	);
});

test("a connector that would run agents outside a microVM gets no login to a repository's database", async () => {
	let { documentId, pairRunner, planner, ask, server } = await repositoryStoreSetup();
	let laptop = await pairRunner(documentId);
	let credential = await planner(laptop.machine, documentId);
	await refusedOutsideMicrovms(headers =>
		ask(laptop.machineToken, { planner: credential }, headers)
	);
	expect(server.logins.size).toBe(0);
	// A current Windows connector runs each agent apart too, in a session of its own.
	expect((await ask(laptop.machineToken, { planner: credential }, WINDOWS)).status).toBe(200);
	expect(server.logins.size).toBe(1);
});

async function refusedOutsideMicrovms(ask: (headers: Record<string, string>) => Promise<Response>) {
	for (let headers of [OLDER, OLDER_WINDOWS]) {
		let older = await ask(headers);
		expect(older.status).toBe(409);
		let told = await older.json();
		expect(told).toEqual({
			error: CONNECTOR_UPDATE_REQUIRED,
			message: "chopin 0.0.30 runs agents outside a sandbox of their own, and https://chopin.test "
				+ "runs each agent in a sandbox of its own. Make this pool machine's image again with "
				+ "chopin 0.1.3.",
			protocol: CONNECTOR_PROTOCOLS,
			version: "0.1.3",
		});
	}
	let unsaid = await ask(UNSAID);
	expect(unsaid.status).toBe(409);
	expect(await unsaid.json()).toEqual({
		error: "microvm-required",
		message:
			"This machine can't run Chopin's work: Chopin runs each agent apart, in a sandbox of its "
			+ "own. Its connector didn't say it runs them.",
	});
}

test("a connector that would run agents outside a microVM gets no GitHub token", async () => {
	let { app, minted } = fakeApp();
	let { alice, documentId, request, tool, pairPool } = await setup(undefined, { app });
	let connection = await pairPool();
	let id = crypto.randomUUID();
	await request(`/api/documents/${documentId}/experiments`, { id, brief: "Measure" }, alice.cookie);
	await request(`/api/documents/${documentId}/experiments/${id}/run`, {}, alice.cookie);
	text(await tool(connection.token, "claim_experiment", { id }));
	// What Chopin read the repository with, for where the run starts, is never handed out.
	let read = minted.length;
	let ask = (body: unknown) => (headers: Record<string, string>) =>
		request("/api/connector/github-token", body, undefined, connection.machineToken, headers);
	await refusedOutsideMicrovms(ask({ repository: "org/repo", purpose: "run", run: id }));
	// Nor its owner's own token, which a connector naming no purpose is given.
	await refusedOutsideMicrovms(ask({ repository: "org/repo" }));
	expect(minted).toHaveLength(read);
	expect((await ask({ repository: "org/repo", purpose: "run", run: id })(CURRENT)).status)
		.toBe(200);
	expect(minted).toHaveLength(read + 1);
	expect((await ask({ repository: "org/repo", purpose: "run", run: id })(WINDOWS)).status)
		.toBe(200);
	expect(minted).toHaveLength(read + 2);
});

test("a connector that would run agents outside a microVM gets no MCP token", async () => {
	let { documentId, request, pairRunner, storage } = await setup();
	let connection = await pairRunner(documentId);
	let credential = "chopin_p_" + "c".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
		requester: "alice",
	});
	let ask = (headers: Record<string, string>) =>
		request(
			"/api/connector/mcp-token",
			{ planner: credential },
			undefined,
			connection.machineToken,
			headers,
		);
	await refusedOutsideMicrovms(ask);
	expect((await (await ask(CURRENT)).json()).token).toStartWith("chopin_mcp2_");
	expect((await (await ask(WINDOWS)).json()).token).toStartWith("chopin_mcp2_");
});

test("a connector that would run agents outside a microVM is handed no AI launch", async () => {
	let launched: AiLaunch[] = [];
	let credentials = {
		async launch(input: AiLaunch) {
			launched.push(input);
			return { launchId: "launch-1", launchToken: "chopin_launch_1", grants: [], withheld: [] };
		},
	} as unknown as AiCredentials;
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { documentId, request, pairRunner, runtime } = await setup(undefined, {
		ai: () => credentials,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pairRunner(documentId);
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "alice",
		machineId: connection.machine,
	});
	let run = runtime.connections.runToken(
		connection.connection.id,
		documentId,
		id,
		1,
		"implementation",
	);
	let ask = (headers: Record<string, string>) =>
		request("/api/connector/ai-launch", { run }, undefined, connection.machineToken, headers);
	await refusedOutsideMicrovms(ask);
	expect(launched).toEqual([]);
	await ask(CURRENT);
	expect(launched).toHaveLength(1);
	await ask(WINDOWS);
	expect(launched).toHaveLength(2);
});

test("a connector that would run agents outside a microVM is told no database server", async () => {
	let { pairPool, request } = await storeSetup();
	let laptop = await pairPool();
	let ask = (headers: Record<string, string>) =>
		request("/api/connector/machine-store", {}, undefined, laptop.machineToken, headers);
	await refusedOutsideMicrovms(ask);
	expect((await ask(CURRENT)).status).toBe(200);
	expect((await ask(WINDOWS)).status).toBe(200);
});

/** A token exchange at `/oauth/token`, as a connector sends one, with `fields` and `headers`. */
function exchanging(router: Router) {
	return (fields: Record<string, string>, headers: Record<string, string> = CURRENT) =>
		router.handle(
			new Request("https://chopin.test/oauth/token", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
				body: new URLSearchParams({ grant_type: TOKEN_EXCHANGE, ...fields }),
			}),
		).then(response => response!);
}

/** A world with a build of bob's on the pool machine leased as its document's runner. */
async function buildOnRunner(extra: Parameters<typeof setup>[1] = {}) {
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let world = await setup(undefined, {
		oauth: true,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
		...extra,
	});
	let connection = await world.pairRunner(world.documentId, "bob");
	let id = crypto.randomUUID();
	builds.set(`${world.documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let runToken = world.runtime.connections.runToken(
		connection.connection.id,
		world.documentId,
		id,
		1,
		"implementation",
	);
	return { ...world, connection, runToken, exchange: exchanging(world.router) };
}

test("a launch's credential and its machine's token are exchanged at /oauth/token for the token /api/connector/mcp-token gives", async () => {
	let { exchange, request, connection, runToken, runtime, auth, storage, documentId } =
		await buildOnRunner();
	let metadata = await (await request("/.well-known/oauth-authorization-server")).json();
	expect(metadata.grant_types_supported).toContain(TOKEN_EXCHANGE);
	let asked = {
		resource: "https://chopin.test/mcp",
		subject_token: runToken,
		subject_token_type: RUN_CREDENTIAL_TYPE,
		actor_token: connection.machineToken,
		actor_token_type: MACHINE_TOKEN_TYPE,
	};
	let answer = await exchange(asked);
	expect(answer.status).toBe(200);
	expect(answer.headers.get("cache-control")).toBe("no-store");
	let body = await answer.json();
	expect(body).toMatchObject({
		issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
		token_type: "Bearer",
	});
	expect(body.expires_in).toBeGreaterThan(3_590);
	expect(body.expires_in).toBeLessThanOrEqual(3_600);
	let alias = await (await request(
		"/api/connector/mcp-token",
		{ run: runToken },
		undefined,
		connection.machineToken,
	)).json();
	// The same launch, bound to the same machine token, whichever door it came through.
	let tokens = new McpTokens(auth.config.encryptionKey, auth.config.origin);
	let read = (token: string) => {
		let { expiresAt: _, ...launch } = tokens.read(token, Date.now(), "mcp")!;
		return launch;
	};
	expect(read(body.access_token)).toEqual(read(alias.token));
	let adapter = hosted(auth as never, undefined, { launchCaller: runtime.mcpCaller });
	let caller = (token: string) =>
		adapter.caller(
			new Request("https://chopin.test/mcp", { headers: { authorization: `Bearer ${token}` } }),
		);
	expect((await caller(body.access_token))?.user).toMatchObject({ id: "bob" });
	// A Planner's: no longer than its credential, for its document alone.
	let credential = "chopin_p_" + "b".repeat(43);
	let expiresAt = new Date(Date.now() + 2 * 3_600_000);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		requester: "bob",
		expiresAt,
	});
	let planner = await (await exchange({
		...asked,
		subject_token: credential,
		subject_token_type: PLANNER_CREDENTIAL_TYPE,
	})).json();
	expect(planner.expires_in).toBeLessThanOrEqual(3_600);
	expect(tokens.read(planner.access_token, Date.now(), "mcp")).toMatchObject({
		kind: "planner",
		documentId,
		userId: "bob",
	});
	let shorter = new Date(Date.now() + 600_000);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential + "c"),
		machineId: connection.machine,
		channelId: documentId,
		requester: "bob",
		expiresAt: shorter,
	});
	let brief = await (await exchange({
		...asked,
		subject_token: credential + "c",
		subject_token_type: PLANNER_CREDENTIAL_TYPE,
	})).json();
	expect(brief.expires_in).toBeLessThanOrEqual(600);
	expect(tokens.read(brief.access_token, Date.now(), "mcp")?.expiresAt).toBe(shorter.getTime());
});

test("a token exchanged for a run begun before its person signed out everywhere reaches nothing, and none is exchanged for it again", async () => {
	let { exchange, connection, runToken, runtime, auth, sessions } = await buildOnRunner();
	let asked = {
		resource: "https://chopin.test/mcp",
		subject_token: runToken,
		subject_token_type: RUN_CREDENTIAL_TYPE,
		actor_token: connection.machineToken,
		actor_token_type: MACHINE_TOKEN_TYPE,
	};
	let body = await (await exchange(asked)).json();
	let adapter = hosted(auth as never, undefined, { launchCaller: runtime.mcpCaller });
	let caller = (token: string) =>
		adapter.caller(
			new Request("https://chopin.test/mcp", { headers: { authorization: `Bearer ${token}` } }),
		);
	expect((await caller(body.access_token))?.user).toMatchObject({ id: "bob" });
	await sessions.signOutEverywhere("bob");
	expect(await caller(body.access_token)).toBeUndefined();
	let again = await exchange(asked);
	expect(again.status).toBe(400);
	expect(await again.json()).toMatchObject({ error: "invalid_grant" });
});

test("a credential that runs out while its token is made gets no token, at /oauth/token or at /api/connector/mcp-token", async () => {
	let { exchange, request, connection, auth, storage, documentId, clock } = await buildOnRunner();
	let credential = "chopin_p_" + "e".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		requester: "bob",
		expiresAt: new Date(Date.now() + clock.offset + 60_000),
	});
	// The machine's bookkeeping, after the token is minted, takes the rest of the credential's minute.
	let seen = auth.machines.seen.bind(auth.machines);
	let slow = false;
	auth.machines.seen = async machine => {
		if (slow) clock.offset += 61_000;
		return await seen(machine);
	};
	slow = true;
	let exchanged = await exchange({
		resource: "https://chopin.test/mcp",
		subject_token: credential,
		subject_token_type: PLANNER_CREDENTIAL_TYPE,
		actor_token: connection.machineToken,
		actor_token_type: MACHINE_TOKEN_TYPE,
	});
	expect(exchanged.status).toBe(400);
	expect(await exchanged.json()).toMatchObject({
		error: "invalid_grant",
		chopin_error: "credential-invalid",
	});
	clock.offset -= 61_000;
	let alias = await request(
		"/api/connector/mcp-token",
		{ planner: credential },
		undefined,
		connection.machineToken,
	);
	let body = await alias.json();
	expect(body.token).toBeUndefined();
	expect(body).toMatchObject({ error: "credential-invalid" });
	expect(alias.ok).toBe(false);
});

test("a token exchange needs the machine's own live token, a credential given to that machine and a connector that sandboxes its agents", async () => {
	let { exchange, connection, runToken, pairPool, request, clock } = await buildOnRunner();
	let asked = {
		resource: "https://chopin.test/mcp",
		subject_token: runToken,
		subject_token_type: RUN_CREDENTIAL_TYPE,
		actor_token: connection.machineToken,
		actor_token_type: MACHINE_TOKEN_TYPE,
	};
	let refused = async (fields: Record<string, string>, headers?: Record<string, string>) => {
		let answer = await exchange(fields, headers);
		return { status: answer.status, ...await answer.json() };
	};
	let { actor_token: _, ...unauthenticated } = asked;
	expect(await refused(unauthenticated)).toMatchObject({ status: 400, error: "invalid_request" });
	expect(await refused({ ...asked, actor_token: "chopin_m_" + "x".repeat(43) })).toMatchObject({
		status: 401,
		error: "invalid_client",
	});
	// Another machine's token: the credential isn't one Chopin gave it.
	let other = await pairPool("pool-linux-2");
	expect(await refused({ ...asked, actor_token: other.machineToken })).toMatchObject({
		status: 400,
		error: "invalid_grant",
		chopin_error: "credential-invalid",
	});
	expect(await refused({ ...asked, subject_token: "not-a-credential" })).toMatchObject({
		error: "invalid_grant",
	});
	expect(await refused({ ...asked, resource: "https://chopin.test/api/v1/ai" })).toMatchObject({
		error: "invalid_target",
	});
	expect(await refused({ ...asked, scope: "documents:read" })).toMatchObject({
		error: "invalid_scope",
	});
	expect(await refused(asked, {})).toMatchObject({
		status: 400,
		error: "unauthorized_client",
		chopin_error: "connector-update-required",
	});
	// A connector that runs its agents apart but speaks a protocol this Chopin doesn't, and one that
	// speaks it but doesn't say it runs its agents apart: each is refused for that alone.
	expect(
		await refused(asked, {
			...CURRENT,
			[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max + 1),
		}),
	).toMatchObject({
		status: 400,
		error: "unauthorized_client",
		chopin_error: "connector-update-required",
	});
	let { [CONNECTOR_SANDBOX_HEADER]: _sandbox, ...unsandboxed } = CURRENT;
	expect(await refused(asked, unsandboxed)).toMatchObject({
		status: 400,
		error: "unauthorized_client",
		chopin_error: "microvm-required",
	});
	// The machine's token replaced: the old one exchanges nothing more.
	clock.offset = 30_000;
	let { token } = await (await request(
		"/api/connector/machine/token",
		{},
		undefined,
		connection.machineToken,
	)).json();
	await request("/api/connector/machine", undefined, undefined, token);
	expect(await refused(asked)).toMatchObject({ status: 401, error: "invalid_client" });
});

test("a Chopin that hands machines nothing for their launches exchanges no launch token", async () => {
	let world = await setup(undefined, { durable: false, oauth: true });
	let answer = await exchanging(world.router)({
		resource: "https://chopin.test/mcp",
		subject_token: "chopin_r_credential",
		subject_token_type: RUN_CREDENTIAL_TYPE,
		actor_token: "chopin_m_" + "x".repeat(43),
		actor_token_type: MACHINE_TOKEN_TYPE,
	});
	expect([answer.status, await answer.json()]).toEqual([400, {
		error: "unsupported_grant_type",
		error_description: "This Chopin doesn't exchange launch tokens",
	}]);
});

test("a token exchanged at the very moment it would expire is refused, not handed out spent", async () => {
	// The clock stands still, so the moment the token is checked is exactly its deadline.
	setSystemTime(new Date(Math.floor(Date.now() / 1_000) * 1_000));
	try {
		let { exchange, connection, runToken, auth, clock } = await buildOnRunner();
		let seen = auth.machines.seen.bind(auth.machines);
		auth.machines.seen = async machine => {
			clock.offset = RUN_MCP_TOKEN_MS;
			return seen(machine);
		};
		let answer = await exchange({
			resource: "https://chopin.test/mcp",
			subject_token: runToken,
			subject_token_type: RUN_CREDENTIAL_TYPE,
			actor_token: connection.machineToken,
			actor_token_type: MACHINE_TOKEN_TYPE,
		});
		expect([answer.status, await answer.json()]).toEqual([400, {
			error: "invalid_grant",
			error_description: "The credential expired while its token was made; ask with a renewed one.",
			chopin_error: "credential-invalid",
		}]);
	} finally {
		setSystemTime();
	}
});

test("an AI launch's credential gets no model relay token from a Chopin whose AI launches aren't set up", async () => {
	let { exchange, connection } = await buildOnRunner({ ai: () => undefined });
	let answer = await exchange({
		resource: "https://chopin.test/api/v1/ai",
		subject_token: "chopin_launch_1",
		subject_token_type: AI_LAUNCH_CREDENTIAL_TYPE,
		actor_token: connection.machineToken,
		actor_token_type: MACHINE_TOKEN_TYPE,
	});
	expect([answer.status, await answer.json()]).toEqual([
		400,
		expect.objectContaining({ error: "invalid_target", chopin_error: "not-found" }),
	]);
});

test("an AI launch's credential is exchanged for a model relay token on the machine it was handed to", async () => {
	let launchExpiry = Date.now() + 10 * 60_000;
	let held = { machine: "", documentId: "" };
	let { exchange, connection, auth, documentId, runToken } = await buildOnRunner({
		ai: () =>
			({
				heldLaunch: async (credential: string, machine: { id: string }) =>
					credential === "chopin_launch_1" && machine.id === held.machine
						? {
							machineId: machine.id,
							documentId: held.documentId,
							launch: "bGF1bmNoLWRpZ2VzdA",
							userId: "bob",
							expiresAt: launchExpiry,
						}
						: undefined,
			}) as unknown as AiCredentials,
	});
	held.machine = connection.machine;
	held.documentId = documentId;
	let asked = {
		resource: "https://chopin.test/api/v1/ai",
		subject_token: "chopin_launch_1",
		subject_token_type: AI_LAUNCH_CREDENTIAL_TYPE,
		actor_token: connection.machineToken,
		actor_token_type: MACHINE_TOKEN_TYPE,
	};
	let body = await (await exchange(asked)).json();
	expect(body.access_token).toStartWith("chopin_ai2_");
	expect(body.expires_in).toBeLessThanOrEqual(600);
	let tokens = new McpTokens(auth.config.encryptionKey, auth.config.origin);
	expect(tokens.readAiLaunch(body.access_token, Date.now())).toEqual({
		machineId: connection.machine,
		documentId,
		launch: "bGF1bmNoLWRpZ2VzdA",
		userId: "bob",
		expiresAt: launchExpiry,
		machineToken: expect.any(String),
	});
	// It reaches the model relay alone.
	expect(tokens.read(body.access_token, Date.now(), "mcp")).toBeUndefined();
	let refused = await (await exchange({ ...asked, subject_token: "chopin_launch_2" })).json();
	expect(refused).toEqual({
		error: "invalid_grant",
		error_description:
			"That AI launch credential isn't one Chopin gave this machine, or its launch ended.",
		chopin_error: "credential-invalid",
	});
	let mcp = await (await exchange({ ...asked, resource: "https://chopin.test/mcp" })).json();
	expect(mcp).toMatchObject({ error: "invalid_target" });
	// Serving the model relay's tokens, it serves /mcp's as before.
	let run = await (await exchange({
		...asked,
		resource: "https://chopin.test/mcp",
		subject_token: runToken,
		subject_token_type: RUN_CREDENTIAL_TYPE,
	})).json();
	expect(run.access_token).toStartWith("chopin_mcp2_");

	// While GitHub's refusal of the launch's person is pending, no new relay token; the one handed
	// out before is still read as it was.
	let at = new Date();
	await auth.storage.githubRefusals.pend("bob", at, "check-failed");
	let waiting = await exchange(asked);
	expect([waiting.status, await waiting.json()]).toEqual([
		503,
		expect.objectContaining({ error: "temporarily_unavailable", chopin_error: "unavailable" }),
	]);
	expect(tokens.readAiLaunch(body.access_token, Date.now())).toBeDefined();
	await auth.storage.githubRefusals.settle("bob", new Date(at.getTime() + 1));
	expect((await exchange(asked)).status).toBe(200);
	// A refusal that becomes pending while the token is made: it doesn't go out.
	let seen = auth.machines.seen.bind(auth.machines);
	let again = new Date(at.getTime() + 2);
	auth.machines.seen = async machine => {
		await auth.storage.githubRefusals.pend("bob", again, "check-failed");
		return seen(machine);
	};
	expect((await exchange(asked)).status).toBe(503);
	auth.machines.seen = seen;
	await auth.storage.githubRefusals.settle("bob", new Date(again.getTime() + 1));
	expect(await auth.storage.githubRefusals.refuse("bob", new Date(), new Date())).toBe(true);
	expect(await (await exchange(asked)).json()).toMatchObject({
		error: "invalid_grant",
		chopin_error: "starter-cannot-push",
	});
});

test("a runner woken from saved memory gets no network when its own standing ends while its earlier runners are read", async () => {
	let context = await setup(undefined, { implementations: noBuilds });
	let document = context.documentId;
	let runner = await context.pairRunner(document);
	let fence = () =>
		context.request("/api/connector/planner/fence", { document }, undefined, runner.machineToken);
	expect(await (await fence()).json()).toEqual({ open: true });
	// The lookup leaves the asking runner out, so it can't see that runner spent meanwhile; the read after it does.
	let earlier = context.storage.machines.earlierRunners.bind(context.storage.machines);
	context.storage.machines.earlierRunners = async (key, exceptId) => {
		let found = await earlier(key, exceptId);
		expect(await context.storage.machines.spend(context.lease, runner.machine, new Date())).toBe(
			true,
		);
		return found;
	};
	let refused = await fence();
	expect(refused.status).not.toBe(200);
	expect(await refused.text()).not.toContain("open");
});

test("a runner woken from saved memory gets the network only once each earlier runner of its key is spent and its App tokens are known ended", async () => {
	let before = await setup(undefined, { implementations: noBuilds });
	let document = before.documentId;
	let fence = (context: Awaited<ReturnType<typeof setup>>, token: string) =>
		context.request("/api/connector/planner/fence", { document }, undefined, token);
	let first = await before.pairRunner(document);
	// The first runner of a key has none before it.
	expect(await (await fence(before, first.machineToken)).json()).toEqual({ open: true });
	// Spent under this writer lease, which handed it no App token: the key's next runner, read by the
	// server as it starts, may have the network.
	expect(await before.storage.machines.spend(before.lease, first.machine, new Date())).toBe(true);
	let second = await before.pairRunner(document, "alice", "pool-linux-2");
	let same = await setup({ storage: before.storage, lease: before.lease }, {
		implementations: noBuilds,
	});
	expect(await (await fence(same, second.machineToken)).json()).toEqual({ open: true });
	// Once another writer holds the lease, what the first was handed can't be vouched for until a
	// writer that knew its tokens recorded them ended.
	expect(await before.storage.leases.release(before.lease)).toBe(true);
	let next = await before.storage.leases.acquire(before.lease.name, crypto.randomUUID(), 60_000);
	expect(next?.fencing).not.toBe(before.lease.fencing);
	let after = await setup({ storage: before.storage, lease: next }, { implementations: noBuilds });
	expect(await (await fence(after, second.machineToken)).json()).toEqual({
		open: false,
		waiting: "earlier-runner-tokens",
		runner: first.machine,
		retryAfterMs: 5_000,
	});
	// The new writer can't record them: only the one that leased the runner knows its tokens.
	expect(await after.storage.machines.markTokensEnded(next!, first.machine)).toBe(false);
	// Only the runner leased for the document asks; a pool machine leased for nothing gets nothing.
	let idle = await after.pairPool("pool-linux-3");
	expect((await fence(after, idle.machineToken)).status).toBe(404);
});

test("a launch's credential is exchanged at /oauth/token for a git token that its git proxy takes, only where this Chopin serves one", async () => {
	for (let served of [false, true]) {
		let secret = "g".repeat(40);
		let { app } = fakeApp(new Set(["bob"]));
		let { exchange, connection, runToken, request } = await buildOnRunner(
			served ? { app, gitProxy: { secret }, gitProxyPush: true, githubTools: true } : { app },
		);
		let answer = await exchange({
			resource: "https://chopin.test/git",
			subject_token: runToken,
			subject_token_type: RUN_CREDENTIAL_TYPE,
			actor_token: connection.machineToken,
			actor_token_type: MACHINE_TOKEN_TYPE,
		});
		if (!served) {
			expect(answer.status).toBe(400);
			expect((await answer.json()).error).toBe("invalid_target");
			continue;
		}
		expect(answer.status).toBe(200);
		let exchanged = await answer.json() as {
			access_token: string;
			identity?: { login: string; id: number; name: string; email: string };
			starter?: { login: string; id: number; name: string; email: string };
		};
		let token = exchanged.access_token;
		expect(token.startsWith("chopin_git_")).toBe(true);
		expect(exchanged.identity).toMatchObject({
			login: "test[bot]",
			id: 900,
			email: "900+test[bot]@users.noreply.github.com",
		});
		expect(exchanged.starter).toMatchObject({
			login: "bob",
			id: 12,
			email: "12+bob@users.noreply.github.com",
		});
		let access = await request("/api/internal/git/access", { token }, undefined, secret);
		expect(access.status).toBe(200);

		// When GITHUB_TOOLS is off, /oauth/token /git omits optional identity/starter without calling GitHub.
		let { app: offApp, minted: offMinted } = fakeApp(new Set(["bob"]));
		let offWorld = await buildOnRunner({ app: offApp, gitProxy: { secret } });
		let offAnswer = await offWorld.exchange({
			resource: "https://chopin.test/git",
			subject_token: offWorld.runToken,
			subject_token_type: RUN_CREDENTIAL_TYPE,
			actor_token: offWorld.connection.machineToken,
			actor_token_type: MACHINE_TOKEN_TYPE,
		});
		expect(offAnswer.status).toBe(200);
		let offBody = await offAnswer.json() as Record<string, unknown>;
		expect(offBody.identity).toBeUndefined();
		expect(offBody.starter).toBeUndefined();
		expect(offMinted).toEqual([]);

		// When GIT_RELAY=off, /oauth/token /git still renews existing git tokens while omitting optional identity/starter without calling GitHub.
		let { app: relayOffApp, minted: relayOffMinted } = fakeApp(new Set(["bob"]));
		let relayOffWorld = await buildOnRunner({
			app: relayOffApp,
			gitProxy: { secret },
			gitProxyPush: true,
			githubTools: true,
			gitRelayOff: true,
		});
		let relayOffAnswer = await relayOffWorld.exchange({
			resource: "https://chopin.test/git",
			subject_token: relayOffWorld.runToken,
			subject_token_type: RUN_CREDENTIAL_TYPE,
			actor_token: relayOffWorld.connection.machineToken,
			actor_token_type: MACHINE_TOKEN_TYPE,
		});
		expect(relayOffAnswer.status).toBe(200);
		let relayOffBody = await relayOffAnswer.json() as Record<string, unknown>;
		expect(String(relayOffBody.access_token ?? "").startsWith("chopin_git_")).toBe(true);
		expect(relayOffBody.identity).toBeUndefined();
		expect(relayOffBody.starter).toBeUndefined();
		expect(relayOffMinted).toEqual([]);
	}
});

test("a launch whose relay pushes for it is given a token that writes no code, and only a server that says so is asked for one", async () => {
	let { app } = fakeApp(new Set(["bob"]));
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { documentId, request, pairRunner } = await setup(undefined, {
		app,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	expect(await (await request("/api/connector/version")).json()).toMatchObject({ gitRelay: true });
	let connection = await pairRunner(documentId, "bob");
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let asked = (uses?: unknown) =>
		request(
			"/api/connector/github-token",
			{
				repository: "org/repo",
				purpose: "run",
				run: id,
				document: documentId,
				...uses === undefined ? {} : { uses },
			},
			undefined,
			connection.machineToken,
		);
	let narrowed = await asked(["relay-git"]);
	expect(narrowed.status).toBe(200);
	expect((await narrowed.json()).permissions).toMatchObject({
		contents: "read",
		pull_requests: "write",
	});
	// Its relay's own token, as any launch that declares nothing gets, is today's.
	let full = await asked();
	expect(full.status).toBe(200);
	expect((await full.json()).permissions).toMatchObject({ contents: "write" });
	expect((await asked(["unknown-service"])).status).toBe(400);
	expect((await asked(["relay-git", "relay-git"])).status).toBe(400);
});

test("protocol 9 refuses /api/connector/github-token only for launches that declared github-tools, and /api/connector/version advertises githubTools only when enabled", async () => {
	let { app, minted } = fakeApp(new Set(["bob"]));
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let secret = "g".repeat(40);
	let on = await setup(undefined, {
		app,
		githubTools: true,
		gitProxy: { secret },
		gitProxyPush: true,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	expect(CONNECTOR_PROTOCOLS.max).toBe(10);
	expect(await (await on.request("/api/connector/version")).json()).toMatchObject({
		protocol: CONNECTOR_PROTOCOLS,
		gitRelay: true,
		gitPush: true,
		githubTools: true,
	});
	let noProxy = await setup(undefined, { app, githubTools: true });
	expect(await (await noProxy.request("/api/connector/version")).json()).not.toHaveProperty(
		"githubTools",
	);
	let noProxyPush = await setup(undefined, { app, githubTools: true, gitProxy: { secret } });
	expect(await (await noProxyPush.request("/api/connector/version")).json()).not.toHaveProperty(
		"githubTools",
	);
	let off = await setup(undefined, { app, gitProxy: { secret }, gitProxyPush: true });
	expect(await (await off.request("/api/connector/version")).json()).not.toHaveProperty(
		"githubTools",
	);
	let noApp = await setup(undefined, {
		githubTools: true,
		gitProxy: { secret },
		gitProxyPush: true,
	});
	expect(await (await noApp.request("/api/connector/version")).json()).not.toHaveProperty(
		"githubTools",
	);
	let relayOff = await setup(undefined, {
		app,
		githubTools: true,
		gitProxy: { secret },
		gitProxyPush: true,
		gitRelayOff: true,
	});
	let relayOffVersion = await (await relayOff.request("/api/connector/version")).json();
	expect(relayOffVersion).not.toHaveProperty("gitRelay");
	expect(relayOffVersion).not.toHaveProperty("gitPush");
	expect(relayOffVersion).not.toHaveProperty("githubTools");

	let connection = await on.pairRunner(on.documentId, "bob");
	let id = crypto.randomUUID();
	builds.set(`${on.documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let ask = (
		payload: Record<string, unknown>,
		protocol: number = CONNECTOR_PROTOCOLS.max,
	) =>
		on.request(
			"/api/connector/github-token",
			payload,
			undefined,
			connection.machineToken,
			{ ...CURRENT, [CONNECTOR_PROTOCOL_HEADER]: String(protocol) },
		);
	let runBase = {
		repository: "org/repo",
		purpose: "run",
		run: id,
		document: on.documentId,
	};
	let plannerBase = {
		repository: "org/repo",
		purpose: "planner",
		document: on.documentId,
	};
	let mintedBefore = minted.length;

	// Protocol 9 refuses both run and planner launches declaring github-tools without minting a token.
	for (
		let payload of [
			{ ...runBase, uses: ["github-tools"] },
			{ ...runBase, uses: ["relay-git", "github-tools"] },
			{ ...plannerBase, uses: ["relay-git", "github-tools"] },
		]
	) {
		let refused = await ask(payload, 9);
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({ error: "github-token-forbidden" });
	}
	expect(minted.length).toBe(mintedBefore);

	// Protocol 9 still serves launches that did not declare github-tools (older clients and relay).
	let narrowed = await ask({ ...runBase, uses: ["relay-git"] }, 9);
	expect(narrowed.status).toBe(200);
	expect((await narrowed.json()).permissions).toMatchObject({
		contents: "read",
		pull_requests: "write",
	});
	let full = await ask(runBase, 9);
	expect(full.status).toBe(200);
	expect((await full.json()).permissions).toMatchObject({ contents: "write" });

	// Protocol 8 is not refused by the protocol-9 gate.
	let older = await ask({ ...runBase, uses: ["relay-git", "github-tools"] }, 8);
	expect(older.status).toBe(200);
	expect((await older.json()).permissions).toMatchObject({
		contents: "read",
		pull_requests: "write",
	});

	// Duplicate or unknown uses entries still return 400.
	expect((await ask({ ...runBase, uses: ["github-tools", "github-tools"] }, 9)).status).toBe(400);
	expect((await ask({ ...runBase, uses: ["unknown-service"] }, 9)).status).toBe(400);
});

test("GIT_RELAY=off stops /api/connector/version advertising the relay and what rides on it, so a launch asks for today's token", async () => {
	let { app } = fakeApp(new Set(["bob"]));
	let proxy = { secret: "a".repeat(40) };
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let implementations = () =>
		({
			build: async (document: string, id: string) => builds.get(`${document} ${id}`),
			going: async () => [],
			place: async () => {},
			connected: async () => {},
		}) as unknown as ImplementationConnector;
	let on = await setup(undefined, {
		app,
		githubTools: true,
		gitProxy: proxy,
		gitProxyPush: true,
		implementations,
	});
	expect(await (await on.request("/api/connector/version")).json()).toMatchObject({
		gitRelay: true,
		gitPush: true,
		githubTools: true,
	});
	let off = await setup(undefined, {
		app,
		githubTools: true,
		gitProxy: proxy,
		gitProxyPush: true,
		gitRelayOff: true,
		implementations,
	});
	let version = await (await off.request("/api/connector/version")).json();
	expect(version).not.toHaveProperty("gitRelay");
	expect(version).not.toHaveProperty("githubTools");
	expect(version).not.toHaveProperty("gitPush");
	// Seeing no relay, a connector asks as before the relay, with no `uses`: today's token.
	let connection = await off.pairRunner(off.documentId, "bob");
	let id = crypto.randomUUID();
	builds.set(`${off.documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let token = await off.request(
		"/api/connector/github-token",
		{ repository: "org/repo", purpose: "run", run: id, document: off.documentId },
		undefined,
		connection.machineToken,
	);
	expect(token.status).toBe(200);
	expect((await token.json()).permissions).toMatchObject({ contents: "write" });
});

test("/api/connector/version advertises gitPush only when GIT_PROXY_PUSH=on with GIT_PROXY_SECRET and the App's key (not for a fetch-only proxy)", async () => {
	let { app } = fakeApp(new Set(["bob"]));
	let proxy = { secret: "a".repeat(40) };

	// Configured fetch-only proxy (GIT_PROXY_SECRET set, GIT_PROXY_PUSH off): gitRelay stays on,
	// gitPush MUST stay absent so declaring relays do not switch pushes to a fetch-only proxy.
	let fetchOnly = await setup(undefined, { app, gitProxy: proxy });
	let fetchOnlyVersion = await (await fetchOnly.request("/api/connector/version")).json();
	expect(fetchOnlyVersion).toMatchObject({ gitRelay: true });
	expect(fetchOnlyVersion).not.toHaveProperty("gitPush");

	// Explicit opt-in (GIT_PROXY_PUSH=on) with GIT_PROXY_SECRET and App key: advertises gitPush.
	let pushOn = await setup(undefined, { app, gitProxy: proxy, gitProxyPush: true });
	expect(await (await pushOn.request("/api/connector/version")).json()).toMatchObject({
		gitRelay: true,
		gitPush: true,
	});

	// Missing either GIT_PROXY_SECRET or App key never advertises gitPush.
	let noProxy = await setup(undefined, { app, gitProxyPush: true });
	expect(await (await noProxy.request("/api/connector/version")).json()).not.toHaveProperty(
		"gitPush",
	);
	let noApp = await setup(undefined, { gitProxy: proxy, gitProxyPush: true });
	expect(await (await noApp.request("/api/connector/version")).json()).not.toHaveProperty(
		"gitPush",
	);
});

test("POST /api/pool/notices reports skipped when operatorNotice drops a concurrently archived document, and /connector/mcp refuses ChannelArchived and ChannelMissing cleanly", async () => {
	let world = await setup(undefined, {
		operators: ["alice"],
		operatorNotice: async () => "skipped",
		implementations: () =>
			({
				document: (_conn: unknown, _grant: unknown, args: Record<string, unknown>) =>
					String(args.documentId ?? ""),
				call: async (
					_conn: unknown,
					_grant: unknown,
					name: string,
					args: Record<string, unknown>,
				) => {
					if (name === "claim_implementation_build") {
						throw new ChannelArchived(String(args.documentId));
					}
					if (args.state === "running") {
						throw new ChannelArchived(String(args.documentId));
					}
					throw new ChannelMissing(String(args.documentId));
				},
				going: async () => [],
				connected: async () => {},
				place: async () => {},
				revoked: async () => {},
				disconnected: async () => {},
				busy: async () => false,
				build: async () => undefined,
				refused: async () => {},
			}) as unknown as ImplementationConnector,
	});
	// Operator notice on an open document whose post callback reports "skipped" (concurrent archive).
	let noticeRes = await send(world, "POST", "/api/pool/notices", {
		body: { id: "race-check", text: "Heads up", documents: [world.documentId] },
		cookie: world.alice.cookie,
	});
	expect(noticeRes.status).toBe(200);
	expect(await noticeRes.json()).toEqual({ documents: { [world.documentId]: "skipped" } });

	// Runner /connector/mcp tool calls hitting ChannelArchived / ChannelMissing get clean refusals.
	let runner = await world.pairRunner(world.documentId, "bob");
	let mcpCall = (name: string, args: Record<string, unknown>) =>
		world.request(
			"/connector/mcp",
			{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
			undefined,
			runner.token,
		);
	let claimRes = await mcpCall("claim_implementation_build", {
		id: crypto.randomUUID(),
		documentId: world.documentId,
	});
	expect(claimRes.status).toBe(200);
	expect(await claimRes.json()).toMatchObject({
		result: {
			isError: true,
			content: [{ text: expect.stringContaining("invalid-state:") }],
		},
	});
	let reportArchived = await mcpCall("report_implementation_build", {
		id: crypto.randomUUID(),
		documentId: world.documentId,
		state: "running",
		session: "sess-1",
	});
	expect(reportArchived.status).toBe(200);
	expect(await reportArchived.json()).toMatchObject({
		result: {
			isError: true,
			content: [{ text: expect.stringContaining("document-archived:") }],
		},
	});
	let reportMissing = await mcpCall("report_implementation_build", {
		id: crypto.randomUUID(),
		documentId: world.documentId,
		state: "stopped",
	});
	expect(reportMissing.status).toBe(200);
	expect(await reportMissing.json()).toMatchObject({
		result: {
			isError: true,
			content: [{ text: expect.stringContaining("not-found:") }],
		},
	});
});
