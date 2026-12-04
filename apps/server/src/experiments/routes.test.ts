import { expect, spyOn, test } from "bun:test";
import { MICROVMS, WINDOWS_SESSIONS } from "../testing/microvms";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "@chopin/experiment/fixtures";
import {
	CONNECTOR_AGENT_HEADER,
	CONNECTOR_AGENT_VERSION_HEADER,
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_HOST_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
	CONNECTOR_PLATFORM_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_SANDBOX_FIX_HEADER,
	CONNECTOR_SANDBOX_HEADER,
	CONNECTOR_SANDBOX_REASON_HEADER,
	CONNECTOR_SERVICE_HEADER,
	CONNECTOR_STORE_PROBLEM_HEADER,
	CONNECTOR_UPDATE_REQUIRED,
	CONNECTOR_VERSION_HEADER,
	resourcesHeaders,
} from "@chopin/protocol/connector";
import { Admission } from "../auth/admission";
import { AllowedTeams } from "../auth/teams";
import type { AllowedTeam } from "../auth/config";
import { Machines } from "../auth/machines";
import { Sessions } from "../auth/session";
import { GitHubError, GitHubTokenError } from "../github/client";
import { attachLink } from "../harness/remote/registry";
import type { AgentLink } from "../harness/remote/link";
import type { GitHub, GitHubTeamIds } from "../github/client";
import { Router } from "../http/router";
import { MemoryStorage } from "../storage/memory/adapter";
import { CONNECTOR_PROTOCOLS, registerExperimentRoutes } from "./routes";
import type { GitHubApp } from "../github/app";
import type { PoolAttestationConfig } from "./pool-attestation";
import { createLocalJWKSet, SignJWT } from "jose";
import type { JWTVerifyGetKey } from "jose";
import { hosted, locateDocument } from "../mcp/hosted";
import { credentialDigest } from "./mcp-token";
import { runnerKey } from "./runner-key";
import { PROVIDER_SECRETS, providerWordsWithSecrets } from "../chat/provider-secrets.test-fixtures";
import { Connections } from "./connections";
import { testLease } from "../storage/contract-support";
import type { ImplementationConnector } from "../tasks/connector";
import type { AiCredentials, AiLaunch, AiLaunchGrants, SessionLaunch } from "../ai/credentials";
import { AI_ACCOUNT_UNCHECKED_RUN, NO_AI_ACCOUNT_RUN } from "@chopin/protocol/ai-credentials";
import { MachineStores } from "../machine-store/service";
import { FakeMachineStoreServer } from "../machine-store/fake-server.test-fixtures";
import { MachinePlanners } from "../harness/remote/machine-planners";
import { launchIssuers, registerIssuers } from "../machine-issuers";
import { repositoryStoreName } from "../machine-store/names";
import { RepositoryStores } from "../machine-store/repositories";
import { storedMachineMay } from "../testing/machine-may";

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
	...MICROVMS,
};

/** What a current Linux pool machine of the pool's size says as it pairs and connects. */
const POOL_LINUX = { ...CURRENT, [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" };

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
	shared?: { storage: MemoryStorage; lease: unknown },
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
		tenantKeys?: JWTVerifyGetKey;
		/** Told when a document's runner's OS or phase may have changed. */
		runnerChanged?: (documentId: string) => void;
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
	let sessions = new Sessions(
		storage,
		true,
		undefined,
		refusing
			? {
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
			: {},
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
	/** Whose GitHub token each is, for the admission check a pairing key gets when it is used. */
	let owners = new Map<string, string>();
	let github = {
		user: async (token: string) => {
			let id = owners.get(token) ?? "alice";
			return { id, login: id, avatarUrl: "" };
		},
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
	let { allowed, operators, refusing: _refusing, attestation, ...rest } = extra;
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
	};
	let refresh = { refuse: false, count: 0 };
	let clock = { offset: 0 };
	let machines = new Machines(storage, () => new Date(Date.now() + clock.offset), {
		key: durable ? config.encryptionKey : undefined,
		origin: config.origin,
		clientId: config.clientId,
		refresh: async () => {
			if (refresh.refuse) {
				throw new GitHubTokenError("GitHub rejected the token refresh", 401, true);
			}
			refresh.count++;
			return {
				accessToken: `ghu_machine_${refresh.count + 1}`,
				accessExpiresIn: 28_800,
				refreshToken: `ghr_machine_${refresh.count + 1}`,
				refreshExpiresIn: 15_897_600,
			};
		},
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
		clock: () => new Date(Date.now() + clock.offset),
		machines,
		pairings: {} as {
			complete?: (pairing: string, userId: string, grant: never) => Promise<string>;
			authorized?: (userId: string, sessionId: string, grant: never) => void;
			ended?: (sessionId: string) => void;
		},
	};
	let runtime = registerExperimentRoutes(router, auth as never, {
		lease: () => lease,
		changed: () => {},
		context: async () => ({ source: "# Context", revision: 0 }),
		canMutate: async id => !lock.locked && !lock.documents.has(id),
		connectorVersion: "0.1.3",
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
	/** GitHub authorizes the machine's own token pair, as the OAuth callback does. */
	function authorized(pairing: string, userId: string) {
		return auth.pairings.complete!(pairing, userId, {
			accessToken: "ghu_machine_1",
			accessExpiresIn: 28_800,
			refreshToken: "ghr_machine_1",
			refreshExpiresIn: 15_897_600,
		} as never);
	}
	/**
	 * GitHub authorizes the next machine a pairing key pairs, as the OAuth callback does, for the
	 * person's one sign-in here.
	 */
	function authorizeKeys(userId: string, accessToken = "ghu_key_1") {
		owners.set(accessToken, userId);
		auth.pairings.authorized!(userId, (userId === "bob" ? bob : alice).id, {
			accessToken,
			accessExpiresIn: 28_800,
			refreshToken: accessToken.replace("ghu_", "ghr_"),
			refreshExpiresIn: 15_897_600,
		} as never);
	}
	/** Mint a pairing key in the browser, as the Machines page does. */
	async function mint(cookie: string) {
		return (await request("/api/connector/pairing-keys", {}, cookie)).json();
	}
	/**
	 * Register a checkout with a paired machine's token, as `chopin connect` does, speaking
	 * `protocol`: 5 and up connects the machine for any repository, an older one that checkout's.
	 */
	async function open(machineToken: string, repository = "org/repo") {
		return request(
			"/api/connector/connections",
			{
				repository,
				commit: "a".repeat(40),
				label: "Laptop",
			},
			undefined,
			machineToken,
		);
	}
	async function pair(
		cookie: string,
		repository = "org/repo",
		user = cookie === bob.cookie ? "bob" : "alice",
	) {
		let pending = await (await request("/api/connector/pairings", {
			repository,
			commit: "a".repeat(40),
			label: "Laptop",
		})).json();
		await request(`/api/connector/pairings/${pending.id}/approve`, {}, cookie);
		await authorized(pending.id, user);
		let claimed = await (await request(`/api/connector/pairings/${pending.id}/claim`, {
			secret: pending.secret,
		})).json();
		let opened = await (await open(claimed.token, repository)).json();
		return { ...pending, machineToken: claimed.token as string, ...opened };
	}
	/**
	 * A pool machine, paired by an operator and owned by nobody, connected as a pool VM's connector
	 * does: with no checkout, for any repository, saying its OS and size and that it runs Planners.
	 */
	async function pairPool(label = "pool-linux-1") {
		let { machine, token } = await machines.pairPool(label);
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
		return { machine: machine.id, machineToken: token, ...opened };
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
		pair,
		pairPool,
		open,
		authorized,
		authorizeKeys,
		mint,
		checked,
		refresh,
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
	).toBe(409);
	// Without operators, there is no pool to manage.
	let none = await setup();
	let disabled = await send(none, "POST", "/api/pool/pairing-keys", {
		body: { label: "pool-linux-1" },
		cookie: none.alice.cookie,
	});
	expect(disabled.status).toBe(404);
	expect((await disabled.json()).error).toBe("pool-disabled");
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
	expect(legacy.status).toBe(409);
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
	).toBe(409);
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

test("a pool machine that doesn't say its OS once and its size on that OS's ladder is refused as it pairs and as it connects, and a person's machine isn't asked", async () => {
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
	// A person's machine says what it likes until people's machines go.
	let personal = await context.pair(context.alice.cookie);
	let own = await context.request(
		"/api/connector/connections",
		{ repository: "org/repo", commit: "a".repeat(40), label: "Laptop" },
		undefined,
		personal.machineToken,
		said("os:linux,arch:x64"),
	);
	expect(own.status).toBe(200);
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
		/** `connect --pool` with a fresh key, as a pool image boots, with `labels` as its capabilities. */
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
					"--pool",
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
	// Two at once: one pairs.
	let raced = await Promise.all([pair(await token()), pair(await token())]);
	expect(raced.map(response => response.status).sort()).toEqual([200, 409]);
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
		expect(refused.status, odd).toBe(409);
		expect((await refused.json()).error, odd).toBe("invalid-request");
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
	// It is good for nothing else: no status token, no operator, and nobody else mints one.
	expect((await send(context, "GET", "/api/pool/machines", { token })).status).toBe(401);
	expect(
		(await send(context, "POST", "/api/pool/pairing-keys", { body: { label: "x" }, token }))
			.status,
	).toBe(401);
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
	// It reads status alone: minting a pairing key with it is refused.
	expect(
		(await send(context, "POST", "/api/pool/pairing-keys", { body: { label: "x" }, token }))
			.status,
	).toBe(401);
	expect(
		(await send(context, "DELETE", `/api/pool/status-tokens/${id}`, {
			cookie: context.alice.cookie,
		})).status,
	).toBe(200);
	expect((await send(context, "GET", "/api/pool/machines", { token })).status).toBe(401);
});

test("an operator revokes a pool machine and sets a person's caps; its token is refused after", async () => {
	let context = await setup(undefined, { operators: ["alice"] });
	let { machine, token } = await context.auth.machines.pairPool("pool-linux-1");
	let revoked = await send(context, "POST", `/api/pool/machines/${machine.id}/revoke`, {
		body: {},
		cookie: context.alice.cookie,
	});
	expect(revoked.status).toBe(200);
	expect(await context.storage.machines.pool()).toEqual([]);
	await expect(context.auth.machines.authenticate(token)).rejects.toThrow("machine-revoked");
	// Nobody's own machine is the pool's to revoke.
	let theirs = await context.pair(context.bob.cookie);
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
		expect(await (await sizes(body)).json()).toEqual({ error: "invalid-request" });
	}
	expect((await sizes({ linux: 8 }, context.bob.cookie)).status).toBe(403);
	expect(await context.storage.pool.sizes()).toMatchObject({
		linux: { cores: 2 },
		windows: { cores: 16 },
	});
	// The Machines page: the sizes, who may change them, and what runs now per OS, with the sizes its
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
	// A scaler token sets nothing.
	expect(
		(await send(context, "PUT", "/api/pool/sizes", { body: { linux: 8 }, token })).status,
	).toBe(401);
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
	expect(await set({ needs: ["tool:verus"] })).toEqual({ needs: ["tool:verus"] });
	expect(await set({ os: "windows" })).toEqual({ needs: ["tool:verus", "os:windows"] });
	expect(await context.runtime.runnerStatus(context.documentId)).toEqual({ os: "windows" });
	// Linux, the pool's default, asks for no OS, so a person's own machine of any OS still takes it.
	expect(await set({ os: "linux" })).toEqual({ needs: ["tool:verus"] });
	expect(await context.runtime.runnerStatus(context.documentId)).toEqual({ os: "linux" });
	expect(told).toEqual(Array(3).fill(context.documentId));
	// Unchanged, nothing is said.
	await set({ os: "linux" });
	expect(told).toHaveLength(3);
	expect(await set({ os: "macos" })).toEqual({ error: "invalid-request" });
	// A server without a pool says nothing of runners.
	let solo = await setup();
	expect(await solo.runtime.runnerStatus(solo.documentId)).toBeUndefined();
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

test("a paired machine connects again after a server restart without pairing", async () => {
	let first = await setup();
	let paired = await first.pair(first.alice.cookie);
	// A new process: new routes, memory and credential cache over the same storage.
	let restarted = await setup({ storage: first.storage, lease: first.lease });
	let stale = await restarted.request(
		"/connector/mcp",
		{ jsonrpc: "2.0", id: 1, method: "ping" },
		undefined,
		paired.token,
	);
	expect((await stale.json()).error).toBe("connection-unavailable");
	let opened = await restarted.open(paired.machineToken);
	expect(opened.status).toBe(200);
	let { token } = await opened.json();
	let ping = await restarted.request(
		"/connector/mcp",
		{ jsonrpc: "2.0", id: 1, method: "ping" },
		undefined,
		token,
	);
	expect(ping.status).toBe(200);
	expect(restarted.checked.at(-1)).toBe("ghu_machine_1");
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
			"--pool",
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

test("a connection tells the owner its machine's host, platform and agent", async () => {
	let { alice, bob, router, request, pair, config } = await setup();
	let paired = await pair(alice.cookie);
	let listed = async (cookie = alice.cookie) =>
		(await (await request("/api/connector/machines", undefined, cookie)).json()).machines;
	// An older connector says nothing about its machine.
	expect((await listed())[0]).toMatchObject({
		hostname: null,
		platform: null,
		agent: null,
		service: false,
		planner: false,
	});
	let connect = new Request("https://chopin.test/api/connector/connections", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${paired.machineToken}`,
			...CURRENT,
			[CONNECTOR_HOST_HEADER]: "build-box.local",
			[CONNECTOR_PLATFORM_HEADER]: "linux arm64",
			[CONNECTOR_SERVICE_HEADER]: "1",
			[CONNECTOR_AGENT_HEADER]: "GitHub Copilot CLI",
			[CONNECTOR_AGENT_VERSION_HEADER]: "1.0.97",
		},
		body: JSON.stringify({ repository: "org/repo", commit: "a".repeat(40), label: "Laptop" }),
	});
	let opened = await (await router.handle(connect, new URL(connect.url)))!.json();
	expect((await listed())[0]).toMatchObject({
		hostname: "build-box.local",
		platform: { os: "linux", arch: "arm64" },
		agent: { name: "GitHub Copilot CLI", version: "1.0.97" },
		service: true,
		planner: false,
	});
	// Where it connected from is neither kept nor listed.
	expect((await listed())[0]).not.toHaveProperty("address");
	// The agent it learns of later, at its first job, replaces what it said.
	let reported = await request(
		"/api/connector/agent",
		{ name: "GitHub Copilot CLI", version: "1.0.98" },
		undefined,
		opened.token,
	);
	expect(reported.status).toBe(200);
	expect((await listed())[0].agent).toEqual({ name: "GitHub Copilot CLI", version: "1.0.98" });
	expect((await request("/api/connector/agent", { name: "x" }, undefined, "nope")).status)
		.toBe(409);
	// A header that isn't one of these values is dropped, never echoed.
	let odd = new Request(connect.url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${paired.machineToken}`,
			...CURRENT,
			[CONNECTOR_HOST_HEADER]: "<script>",
			[CONNECTOR_PLATFORM_HEADER]: "plan9 mips",
		},
		body: JSON.stringify({ repository: "org/repo", commit: "a".repeat(40), label: "Laptop" }),
	});
	await router.handle(odd, new URL(odd.url));
	expect(JSON.stringify(await listed())).not.toContain("<script>");
	// Nobody else sees any of it.
	expect(await listed(bob.cookie)).toEqual([]);
	expect(config).toBeDefined();
});

test("a machine's connector reports its size, and the limits its owner saves reach its polls at once", async () => {
	// No build ever waits: only the poll's answers are looked at.
	let { alice, bob, request, pair } = await setup(undefined, {
		implementations: noBuilds,
	});
	let paired = await pair(alice.cookie);
	let listed = async (cookie = alice.cookie) =>
		(await (await request("/api/connector/machines", undefined, cookie)).json()).machines;
	let save = (limits: unknown, cookie = alice.cookie) =>
		request(`/api/connector/machines/${paired.machine}/resources`, limits, cookie);
	// A connector from before machine resources says nothing of its host, so nothing can be set.
	expect((await listed())[0].resources).toBeNull();
	let unknown = await save({ cpus: 2 });
	expect(unknown.status).toBe(409);
	expect((await unknown.json()).error).toBe("resources-unknown");

	// A current one says what its host has and the limits it applies as it connects.
	let host = { processors: 12, memoryMib: 31_890, multiVcpu: false };
	let applied = {
		cpus: 12,
		memoryMib: 27_648,
		capped: true,
		agentProcessors: 1,
		agentMemoryMib: 16_384,
	};
	let reporting = { ...CURRENT, ...resourcesHeaders({ host, applied }) };
	let connect = async () =>
		(await request(
			"/api/connector/connections",
			{ label: "Laptop", checkouts: [] },
			undefined,
			paired.machineToken,
			reporting,
		)).json();
	let opened = await connect();
	// Nothing is saved, which a connector reads as the defaults.
	expect(opened).not.toHaveProperty("resources");
	expect((await listed())[0].resources).toEqual({ host, saved: {}, applied });
	let poll = (headers = reporting) =>
		request(
			"/connector/mcp",
			{
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "wait_for_work", arguments: {} },
			},
			undefined,
			opened.token,
			headers,
		).then(async answer => text(await answer.json()));

	// Only whole numbers that fit the host it reported are saved, and only by its owner.
	for (
		let limits of [
			{ cpus: 13 },
			{ cpus: 0 },
			{ memoryMib: 32_768 },
			{ memoryMib: 1536 },
			// An agent and the 1 GiB its microVM costs the host need 2 GiB at least.
			{ memoryMib: 1024 },
		]
	) {
		let refused = await save(limits);
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({
			error: "resources-out-of-range",
			message:
				"This machine takes 1 to 12 CPUs and 2 to 31 GiB of memory, in whole GiB, Planners and builds sized Auto, Small, Medium, Large or X-Large, and 1 to 16 builds at once.",
		});
	}
	for (let limits of [{ cpus: 2.5 }, { cpus: 2, swapMib: 1024 }, { memoryMib: "4096" }]) {
		expect(await (await save(limits)).json()).toEqual({ error: "invalid-request" });
	}
	expect((await save({ cpus: 2 }, bob.cookie)).status).toBe(404);
	expect((await save({ cpus: 2 }, "")).status).toBe(401);
	expect((await listed())[0].resources.saved).toEqual({});

	// Saved while no poll waits: the next one answers at once with them.
	let saved = await save({ cpus: 4, memoryMib: 8192 });
	expect(await saved.json()).toEqual({
		resources: { host, saved: { cpus: 4, memoryMib: 8192 }, applied },
	});
	expect(await poll()).toEqual({ waiting: true, resources: { cpus: 4, memoryMib: 8192 } });
	// Saved while one waits: it is woken to hand them over, without waiting out its 20 seconds.
	let waiting = poll();
	await Bun.sleep(50);
	expect((await save({ memoryMib: 4096 })).status).toBe(200);
	expect(await waiting).toEqual({ waiting: true, resources: { memoryMib: 4096 } });
	// The connector applies them and says so on its next request, which the Machines page shows.
	let lowered = {
		cpus: 12,
		memoryMib: 4096,
		capped: true,
		agentProcessors: 1,
		agentMemoryMib: 3072,
	};
	waiting = poll({ ...CURRENT, ...resourcesHeaders({ host, applied: lowered }) });
	await Bun.sleep(50);
	expect((await listed())[0].resources).toEqual({
		host,
		saved: { memoryMib: 4096 },
		applied: lowered,
	});
	// Back to the defaults: the answer carries no limits.
	expect((await save({})).status).toBe(200);
	expect(await waiting).toEqual({ waiting: true });
	expect((await listed())[0].resources.saved).toEqual({});
	// A connection is told what is saved as it connects.
	await save({ cpus: 1 });
	expect((await connect()).resources).toEqual({ cpus: 1 });
	// One that can't hold its agents to them together says why, and a new reason alone is news.
	let say = (applied: object) =>
		request(
			"/connector/mcp",
			{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			undefined,
			opened.token,
			{
				...CURRENT,
				...resourcesHeaders({ host, applied: applied as typeof lowered }),
			},
		);
	for (let uncapped of ["not-service", "old-service"]) {
		let loose = { ...lowered, capped: false, uncapped };
		expect((await say(loose)).status).toBe(200);
		expect((await listed())[0].resources.applied).toEqual(loose);
	}

	// An older connector connecting again says nothing of its host, and the page asks to update it.
	expect(
		(await request(
			"/api/connector/connections",
			{ label: "Laptop", checkouts: [] },
			undefined,
			paired.machineToken,
		)).status,
	).toBe(200);
	expect((await listed())[0].resources).toBeNull();
	// Nobody else sees any of it.
	expect(await listed(bob.cookie)).toEqual([]);
});

test("the owner sizes each Planner and each build apart, by the named sizes its host could ever give, kept above lower limits for its connector to hold them to", async () => {
	let { alice, bob, request, pair } = await setup(undefined, {
		implementations: noBuilds,
	});
	let paired = await pair(alice.cookie);
	let listed = async (cookie = alice.cookie) =>
		(await (await request("/api/connector/machines", undefined, cookie)).json()).machines;
	let save = (limits: unknown, cookie = alice.cookie) =>
		request(`/api/connector/machines/${paired.machine}/resources`, limits, cookie);
	let host = { processors: 12, memoryMib: 31_890, multiVcpu: true };
	let applied = {
		cpus: 12,
		memoryMib: 27_648,
		capped: true,
		agentProcessors: 8,
		agentMemoryMib: 16_384,
		sizes: {
			planner: { processors: 8 as const, memoryMib: 16_384 },
			build: { processors: 8 as const, memoryMib: 16_384 },
		},
	};
	let reporting = { ...CURRENT, ...resourcesHeaders({ host, applied }) };
	let connect = async (headers = reporting) =>
		(await request(
			"/api/connector/connections",
			{ label: "Laptop", checkouts: [] },
			undefined,
			paired.machineToken,
			headers,
		)).json();
	let opened = await connect();
	expect((await listed())[0].resources).toEqual({ host, saved: {}, applied });
	let poll = (headers = reporting) =>
		request(
			"/connector/mcp",
			{
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "wait_for_work", arguments: {} },
			},
			undefined,
			opened.token,
			headers,
		).then(async answer => text(await answer.json()));

	// Only a named size whose memory, with its microVM's 1 GiB, the host could ever give.
	for (
		let limits of [
			{ planner: { processors: 8, memoryMib: 32_768 } },
			{ planner: { processors: 4, memoryMib: 4096 } },
			{ build: { processors: 16, memoryMib: 16_384 } },
		]
	) {
		let refused = await save(limits);
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({
			error: "resources-out-of-range",
			message:
				"This machine takes 1 to 12 CPUs and 2 to 31 GiB of memory, in whole GiB, Planners and builds sized Auto, Small, Medium, Large or X-Large, and 1 to 16 builds at once.",
		});
	}
	for (
		let limits of [
			{ planner: { processors: 2 } },
			{ planner: { processors: 2, memoryMib: 4096, name: "Medium" } },
			{ build: "Medium" },
			{ other: { processors: 2, memoryMib: 4096 } },
		]
	) {
		expect(await (await save(limits)).json()).toEqual({ error: "invalid-request" });
	}
	expect((await save({ planner: { processors: 2, memoryMib: 4096 } }, bob.cookie)).status).toBe(
		404,
	);

	// A size is kept above the limits saved beside it: its connector holds it to them.
	let sized = {
		cpus: 2,
		memoryMib: 4096,
		planner: { processors: 2, memoryMib: 4096 },
		build: { processors: 8, memoryMib: 16_384 },
	};
	expect(await (await save(sized)).json()).toEqual({
		resources: { host, saved: sized, applied },
	});
	expect(await poll()).toEqual({ waiting: true, resources: sized });
	// The connector applies them and says what each Planner and build gets, held to the limits.
	let held = {
		cpus: 2,
		memoryMib: 4096,
		capped: true,
		agentProcessors: 2,
		agentMemoryMib: 3072,
		sizes: {
			planner: { processors: 2 as const, memoryMib: 3072 },
			build: { processors: 2 as const, memoryMib: 3072 },
		},
	};
	let holding = { ...CURRENT, ...resourcesHeaders({ host, applied: held }) };
	let waiting = poll(holding);
	await Bun.sleep(50);
	expect((await listed())[0].resources).toEqual({ host, saved: sized, applied: held });
	// A save of the sizes alone wakes the poll, as a limit's does.
	expect((await save({ build: { processors: 1, memoryMib: 2048 } })).status).toBe(200);
	expect(await waiting).toEqual({
		waiting: true,
		resources: { build: { processors: 1, memoryMib: 2048 } },
	});
	expect((await connect()).resources).toEqual({ build: { processors: 1, memoryMib: 2048 } });

	// A connector from before sizes reports its limits alone, and its page says to update it.
	let { sizes: _, ...older } = held;
	await connect({ ...CURRENT, ...resourcesHeaders({ host, applied: older }) });
	expect((await listed())[0].resources.applied).toEqual(older);
	expect(await listed(bob.cookie)).toEqual([]);
});

test("the owner saves how many builds the machine runs at once, 1 to 16 or Auto, and its connector says how many it runs", async () => {
	let { alice, bob, request, pair } = await setup(undefined, {
		implementations: noBuilds,
	});
	let paired = await pair(alice.cookie);
	let listed = async (cookie = alice.cookie) =>
		(await (await request("/api/connector/machines", undefined, cookie)).json()).machines;
	let save = (limits: unknown, cookie = alice.cookie) =>
		request(`/api/connector/machines/${paired.machine}/resources`, limits, cookie);
	let host = { processors: 80, memoryMib: 644_096, multiVcpu: true };
	let applied = {
		cpus: 80,
		memoryMib: 623_616,
		capped: true,
		agentProcessors: 8,
		agentMemoryMib: 16_384,
		sizes: {
			planner: { processors: 8 as const, memoryMib: 16_384 },
			build: { processors: 8 as const, memoryMib: 16_384 },
		},
		builds: 10,
	};
	let reporting = { ...CURRENT, ...resourcesHeaders({ host, applied }) };
	let opened = await (await request(
		"/api/connector/connections",
		{ label: "Rack", checkouts: [] },
		undefined,
		paired.machineToken,
		reporting,
	)).json();
	// What Auto runs here, as its connector reports it.
	expect((await listed())[0].resources).toEqual({ host, saved: {}, applied });
	let poll = () =>
		request(
			"/connector/mcp",
			{
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "wait_for_work", arguments: {} },
			},
			undefined,
			opened.token,
			reporting,
		).then(async answer => text(await answer.json()));

	// Only a whole number of builds from 1 to 16.
	for (let builds of [0, 17, 64]) {
		let refused = await save({ builds });
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({
			error: "resources-out-of-range",
			message:
				"This machine takes 1 to 80 CPUs and 2 to 629 GiB of memory, in whole GiB, Planners and builds sized Auto, Small, Medium, Large, X-Large or 2X-Large, and 1 to 16 builds at once.",
		});
	}
	for (let builds of [2.5, "4", null]) {
		expect(await (await save({ builds })).json()).toEqual({ error: "invalid-request" });
	}
	expect((await save({ builds: 4 }, bob.cookie)).status).toBe(404);

	// Saved beside the limits and sizes, the connector hears it on its next poll.
	let saved = { cpus: 40, build: { processors: 4, memoryMib: 8192 }, builds: 4 };
	expect(await (await save(saved)).json()).toEqual({
		resources: { host, saved, applied },
	});
	expect(await poll()).toEqual({ waiting: true, resources: saved });
	// Left out, it is Auto again.
	expect(await (await save({ cpus: 40 })).json()).toEqual({
		resources: { host, saved: { cpus: 40 }, applied },
	});
	expect(await poll()).toEqual({ waiting: true, resources: { cpus: 40 } });
});

test("only a connector's own requests say what its machine has, a report storage can't keep fails no call, and a save just before a poll waits still reaches it", async () => {
	let { alice, request, pair, storage, runtime, documentId } = await setup(undefined, {
		implementations: noBuilds,
	});
	let paired = await pair(alice.cookie);
	let host = { processors: 12, memoryMib: 31_890, multiVcpu: false };
	let applied = {
		cpus: 12,
		memoryMib: 27_648,
		capped: true,
		agentProcessors: 1,
		agentMemoryMib: 16_384,
	};
	let reporting = { ...CURRENT, ...resourcesHeaders({ host, applied }) };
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

	// The owner saves after a poll read the machine and before it waits: it is not kept waiting.
	let get = storage.machines.get.bind(storage.machines);
	let between: (() => Promise<void>) | undefined;
	storage.machines.get = async (id: string) => {
		let found = await get(id);
		let step = between;
		between = undefined;
		await step?.();
		return found;
	};
	between = async () => {
		let saved = await request(
			`/api/connector/machines/${paired.machine}/resources`,
			{ cpus: 4 },
			alice.cookie,
		);
		expect(saved.status).toBe(200);
	};
	let answer = await call(opened.token, lowering, "wait_for_work");
	expect(text(await answer.json())).toEqual({ waiting: true, resources: { cpus: 4 } });
});

test("only a connector whose agents run in microVMs connects, and one that can't run them says why on the Machines page while it is away", async () => {
	let context = await setup();
	let { alice, bob, router, request, pair, tool } = context;
	let paired = await pair(alice.cookie);
	// It is away: what it says as it connects again is all Chopin hears of it.
	await tool(paired.token, "disconnect_workspace", {});
	let listed = async (cookie = alice.cookie) =>
		(await (await request("/api/connector/machines", undefined, cookie)).json()).machines;
	let connect = async (extra: Record<string, string>) => {
		let opened = new Request("https://chopin.test/api/connector/connections", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${paired.machineToken}`,
				[CONNECTOR_VERSION_HEADER]: "dev",
				...extra,
			},
			body: JSON.stringify({ repository: "org/repo", commit: "a".repeat(40), label: "Laptop" }),
		});
		return (await router.handle(opened, new URL(opened.url)))!;
	};
	let current = { [CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max) };
	// A connector from before microVMs ran agents in a process sandbox: it is told to update,
	// whatever it says of them.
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
		expect(body.message).toContain("runs agents outside a microVM");
		expect(body.message).toContain("chopin update");
	}
	// Kept on the machine, so the Machines page says why while it is away, and what to install.
	expect((await listed())[0].sandbox).toEqual({
		engine: "none",
		reason: "Its chopin runs agents outside a microVM.",
		fix: "chopin update 0.1.3",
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
	let [away] = await listed();
	expect(away.sandbox).toEqual({
		engine: "none",
		reason: "Your user can't read and write /dev/kvm.",
		fix: "sudo usermod -aG kvm $USER",
	});
	// One that runs them connects, says on which hypervisor, and clears what was kept.
	expect((await connect({ ...current, ...MICROVMS })).status).toBe(200);
	let [running] = await listed();
	expect(running.sandbox).toEqual({ engine: "nvx", hypervisor: "kvm" });
	expect((await storageOf(paired.machine))?.vmProblem).toBeUndefined();
	// So does a Windows machine's, which runs each agent in a Windows session of its own.
	expect((await connect({ ...current, [CONNECTOR_SANDBOX_HEADER]: "windows" })).status).toBe(200);
	expect((await listed())[0].sandbox).toEqual({ engine: "windows" });

	// A paired machine whose connector finds it can't run them tells Chopin before it exits.
	let capability = (body: unknown, token = paired.machineToken) =>
		request("/api/connector/capability", body, undefined, token, CURRENT);
	expect((await capability({ reason: "" })).status).toBe(409);
	expect((await capability({ reason: "x", extra: true })).status).toBe(409);
	expect(
		(await capability({ reason: "macOS has no hypervisor NVX can use." }, "chopin_m_nobody"))
			.status,
	)
		.toBe(401);
	let told = await capability({
		reason: "macOS has no hypervisor NVX can use.\u001b[31m",
	});
	expect(await told.json()).toEqual({ reported: true });
	expect((await storageOf(paired.machine))?.vmProblem).toEqual({
		reason: "macOS has no hypervisor NVX can use.",
	});
	// Nobody else sees any of it.
	expect(await listed(bob.cookie)).toEqual([]);

	async function storageOf(id: string) {
		return await context.storage.machines.get(id);
	}
});

test("an older connector is told to install a release that runs agents in microVMs, never an older one this server recommends", async () => {
	for (
		let [recommended, named] of [
			// What this server recommends speaks only protocol 7: the first that speaks 8 is named.
			["0.0.31", "0.0.32"],
			["0.0.31-rc.1", "0.0.32"],
			// A release that speaks 8, the first or a later one, is named as it is.
			["0.0.32", "0.0.32"],
			["0.1.3", "0.1.3"],
			// None recommended: `chopin update` installs the newest release.
			[undefined, undefined],
		] as const
	) {
		let context = await setup(undefined, { connectorVersion: recommended });
		let { alice, router, request, pair, tool } = context;
		let paired = await pair(alice.cookie);
		await tool(paired.token, "disconnect_workspace", {});
		let headers = (version: string, protocol: number) => ({
			"content-type": "application/json",
			authorization: `Bearer ${paired.machineToken}`,
			[CONNECTOR_VERSION_HEADER]: version,
			[CONNECTOR_PROTOCOL_HEADER]: String(protocol),
			...MICROVMS,
		});
		let ask = async (path: string, version: string, protocol: number) => {
			let asked = new Request(`https://chopin.test${path}`, {
				method: "POST",
				headers: headers(version, protocol),
				body: JSON.stringify({ repository: "org/repo", commit: "a".repeat(40), label: "Laptop" }),
			});
			return (await router.handle(asked, new URL(asked.url)))!;
		};
		let fix = named
			? `Run \`chopin update ${named}\`, then connect again.`
			: "Run `chopin update` to install the newest chopin, then connect again.";
		// chopin 0.0.31 speaks protocol 7, which this server takes no work from.
		let older = await ask("/api/connector/connections", "0.0.31", 7);
		expect(older.status).toBe(409);
		expect(await older.json()).toEqual({
			error: CONNECTOR_UPDATE_REQUIRED,
			message: "chopin 0.0.31 runs agents outside a microVM, and https://chopin.test runs each "
				+ `agent in its own NVX microVM. ${fix}`,
			protocol: CONNECTOR_PROTOCOLS,
			version: named ?? null,
		});
		// One older than the protocols this server speaks at all.
		let oldest = await ask("/api/connector/connections", "0.0.1", CONNECTOR_PROTOCOLS.min - 1);
		expect((await oldest.json()).message).toEndWith(fix);
		// The Machines page says the same while it is away.
		let [machine] = (await (await request("/api/connector/machines", undefined, alice.cookie))
			.json()).machines;
		expect(machine.sandbox).toEqual({
			engine: "none",
			reason: "Its chopin 0.0.31 runs agents outside a microVM.",
			fix: named ? `chopin update ${named}` : "chopin update",
		});
		// And `chopin update` without a version, which asks this server, installs it.
		expect((await (await request("/api/connector/version")).json()).version).toBe(named ?? null);
	}
});

test("a machine may forget the Planner disk of a document archived, gone or reset since, and keeps every other", async () => {
	let { alice, storage, document, documentId, request, pair } = await setup();
	let paired = await pair(alice.cookie);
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
	expect((await kept("all")).status).toBe(409);
	expect((await kept([documentId])).status).toBe(409);
});

test("an owner renames a paired machine, which chopin status then reads", async () => {
	let { alice, bob, request, pair } = await setup();
	let paired = await pair(alice.cookie);
	let rename = (label: unknown, cookie = alice.cookie) =>
		request(`/api/connector/machines/${paired.machine}/label`, { label }, cookie);
	expect((await rename("Build box", bob.cookie)).status).toBe(404);
	for (let label of ["", "   ", "a".repeat(65), "tab\there", 7]) {
		expect(await (await rename(label)).json()).toEqual({ error: "invalid-request" });
	}
	let renamed = await rename("  Build box  ");
	expect(await renamed.json()).toEqual({ label: "Build box" });
	let listed = await (await request("/api/connector/machines", undefined, alice.cookie)).json();
	expect(listed.machines).toMatchObject([{ id: paired.machine, label: "Build box" }]);
	let status = await request("/api/connector/machine", undefined, undefined, paired.machineToken);
	expect(await status.json()).toMatchObject({ label: "Build box" });
});

test("disconnecting a machine in the browser ends it with machine-revoked", async () => {
	let { alice, bob, request, pair, open } = await setup();
	let paired = await pair(alice.cookie);
	let listed = await (await request("/api/connector/machines", undefined, alice.cookie)).json();
	expect(listed.machines).toEqual([expect.objectContaining({
		id: paired.machine,
		label: "Laptop",
		repositories: ["org/repo"],
		autoRun: false,
		connected: true,
	})]);
	expect(JSON.stringify(listed)).not.toContain(paired.machineToken);
	expect((await (await request("/api/connector/machines", undefined, bob.cookie)).json()).machines)
		.toEqual([]);
	let foreign = await request(`/api/connector/machines/${paired.machine}/revoke`, {}, bob.cookie);
	expect(foreign.status).toBe(404);
	let revoked = await request(`/api/connector/machines/${paired.machine}/revoke`, {}, alice.cookie);
	expect(revoked.status).toBe(200);
	let refused = await request(
		"/connector/mcp",
		{ jsonrpc: "2.0", id: 1, method: "ping" },
		undefined,
		paired.token,
	);
	expect(refused.status).toBe(401);
	let reopened = await open(paired.machineToken);
	expect(reopened.status).toBe(401);
	expect((await reopened.json()).error).toBe("machine-revoked");
	expect(
		(await (await request("/api/connector/machines", undefined, alice.cookie)).json()).machines,
	)
		.toEqual([]);
});

test("the machine list reports the chopin release each connected machine runs", async () => {
	let { alice, request, pair } = await setup();
	// A source run sends no release version, so there is none to report.
	let paired = await pair(alice.cookie);
	let list = async () =>
		(await (await request("/api/connector/machines", undefined, alice.cookie)).json()).machines;
	expect(await list()).toEqual([expect.objectContaining({ id: paired.machine, version: null })]);
	await request(
		"/api/connector/connections",
		{ repository: "org/repo", commit: "a".repeat(40), label: "Laptop" },
		undefined,
		paired.machineToken,
		{ ...CURRENT, [CONNECTOR_VERSION_HEADER]: "0.1.2" },
	);
	expect(await list()).toEqual([expect.objectContaining({ id: paired.machine, version: "0.1.2" })]);
});

test("unpairing with the machine's own token revokes it", async () => {
	let { alice, request, pair, open } = await setup();
	let paired = await pair(alice.cookie);
	let unpaired = await request("/api/connector/machine/revoke", {}, undefined, paired.machineToken);
	expect(unpaired.status).toBe(200);
	let reopened = await open(paired.machineToken);
	expect((await reopened.json()).error).toBe("machine-revoked");
	let again = await request("/api/connector/machine/revoke", {}, undefined, paired.machineToken);
	expect(again.status).toBe(401);
	expect((await again.json()).error).toBe("machine-revoked");
});

test("a machine checks with its own token that Chopin still accepts it", async () => {
	let { alice, request, pair, checked } = await setup();
	let paired = await pair(alice.cookie);
	let before = checked.length;
	let accepted = await request("/api/connector/machine", undefined, undefined, paired.machineToken);
	expect(accepted.status).toBe(200);
	expect(await accepted.json()).toEqual({ id: paired.machine, label: "Laptop", login: "alice" });
	// The check is cheap: it never asks GitHub about a repository.
	expect(checked.length).toBe(before);
	await request("/api/connector/machine/revoke", {}, undefined, paired.machineToken);
	let revoked = await request("/api/connector/machine", undefined, undefined, paired.machineToken);
	expect(revoked.status).toBe(401);
	expect((await revoked.json()).error).toBe("machine-revoked");
});

test("a machine asks with its own token for a new one, which alone works from its first use", async () => {
	let { alice, request, pair, clock } = await setup();
	let paired = await pair(alice.cookie);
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

test("a connection a machine's replaced token opened ends, here and where another process replaced it", async () => {
	for (let elsewhere of [false, true]) {
		let { alice, request, pair, clock, storage, config } = await setup();
		let stolen = await pair(alice.cookie);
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
				origin: config.origin,
				clientId: config.clientId,
			});
			await other.authenticate(token);
		} else {
			let versioned = await request(
				"/api/connector/connections",
				{ repository: "org/repo", commit: "a".repeat(40), label: "Laptop" },
				undefined,
				stolen.machineToken,
				{ ...CURRENT, [CONNECTOR_VERSION_HEADER]: "0.1.2" },
			);
			expect(versioned.status).toBe(200);
			let connected = async () =>
				(await (await request("/api/connector/machines", undefined, alice.cookie)).json())
					.machines[0].version;
			expect(await connected()).toBe("0.1.2");
			expect((await request("/api/connector/machine", undefined, undefined, token)).status)
				.toBe(200);
			// Ended as the token was replaced, before anything used them.
			expect(await connected()).toBeNull();
		}
		expect(await ping(stolen.token)).toBe("connection-unavailable");
		let reopened = await request(
			"/api/connector/connections",
			{ repository: "org/repo", commit: "a".repeat(40), label: "Laptop" },
			undefined,
			token,
		);
		expect(reopened.status).toBe(200);
		expect(await ping((await reopened.json()).token)).toBe("ok");
	}
});

test("a poll that read the machine's token before it was replaced is answered with no work", async () => {
	let replace: (() => Promise<void>) | undefined;
	let offered: string | undefined;
	let { alice, request, pair, clock, tool, documentId } = await setup(undefined, {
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
	let stolen = await pair(alice.cookie);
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

test("a revoke whose machine token was replaced after it was read revokes nothing", async () => {
	let { alice, request, pair, clock, auth } = await setup();
	let paired = await pair(alice.cookie);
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
	expect(await auth.machines.revoke(found!.id, "alice", paired.machineToken)).toBe(false);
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
		key: new Uint8Array(32).fill(5),
		clock: () => new Date(),
	});
	let { app, revoked } = fakeApp();
	let context = await setup({ storage, lease }, { app, machineStores });
	let { alice, documentId, request, tool, pairPool, clock, auth, sessions, config } = context;
	let planners = new MachinePlanners({
		machines: auth.machines,
		sessions,
		storage,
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
	let ask = (token: string) => request("/api/connector/machine-store", {}, undefined, token);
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
		"machine database login": async () => {
			let before = await (await ask(stolen.machineToken)).json();
			return async () => {
				let role = new URL(before.url).username;
				expect(await server.accepts(role, before.password)).toBe(false);
			};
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
	"POST /api/connector/pairing-keys": "no machine token: a browser mints the key",
	"GET /api/connector/pairings/:id": "no machine token: a pairing has none yet",
	"POST /api/connector/pairings/:id/approve": "no machine token: a browser approves",
	"POST /api/connector/pairings/:id/claim": "no machine token: a pairing has none yet",
	"POST /api/connector/connections": "probe",
	"POST /api/connector/agent":
		"no machine token: the connection's, checked by `connector()` as it is used",
	"POST /api/connector/planner": "probe",
	"POST /api/connector/planner/kept": "writes nothing, and hands back only which disks may go",
	"POST /api/connector/planner/failure": "probe",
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
	"POST /api/connector/machines/:id/store/rotate": "no machine token: its owner's browser",
	"GET /api/connector/machines": "no machine token: a person's browser",
	"POST /api/connector/machines/:id/label": "no machine token: its owner's browser",
	"POST /api/connector/machines/:id/resources": "no machine token: its owner's browser",
	"POST /api/connector/machines/:id/revoke": "no machine token: its owner's browser",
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
		"function machineOf(request: Request) {\n"
			+ "\t\tlet machine = await machineRefusal(() => auth.machines.authenticate(bearer(request)));",
	);
	let storage = new MemoryStorage();
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let machineStores = new MachineStores({
		storage,
		server: new FakeMachineStoreServer(),
		key: new Uint8Array(32).fill(5),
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
			repositoryStores: {
				open: async () => ({ login: "r_login", url: "postgresql://r_login@db/x", password: "p" }),
				bind: async () => ({ login: "r_login", url: "postgresql://r_login@db/x", password: "p" }),
				held: async () => undefined,
				endSlot: async () => {},
				end: async (_machineId: string, login: string) => void ended.push(login),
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
		machineMay: storedMachineMay(storage.machines),
		github: auth.github,
		config,
	});
	let elsewhere = new Machines(storage, () => new Date(Date.now() + clock.offset), {
		key: new Uint8Array(32).fill(3),
		origin: "https://chopin.test",
		clientId: "test",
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
		let answer = await request(path, body, undefined, paired.machineToken);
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
		await runtime.plannerUsed(target, false, "alice");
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
				expect(launches.length).toBe(before + 1);
			},
		},
		"POST /api/connector/github-token": {
			"{repository, purpose: run, run}": async () => {
				let paired = await fresh();
				let { id } = await claimed(paired);
				let { status } = await raced(
					"/api/connector/github-token",
					{ repository: "org/repo", purpose: "run", run: id },
					paired,
				);
				expect(status).toBe(401);
				expect(revoked.length).toBeGreaterThan(0);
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
			"{problem}": async () => {
				let paired = await fresh();
				await request("/api/connector/machine-store", {}, undefined, paired.machineToken);
				await refused("/api/connector/machine-store", { problem: "No adapter." }, paired);
				expect((await storage.machineDatabases.get(paired.machine))?.connectorProblem)
					.toBeUndefined();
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
			"{planner, login}": async () => {
				let paired = await fresh();
				let { token: planner } = await plannerCredential(paired);
				ended.length = 0;
				await refused("/api/connector/repository-store", {
					planner,
					login: `r_${"a".repeat(40)}_${"b".repeat(16)}`,
				}, paired);
				expect(ended).toEqual(["r_login"]);
			},
			"{run}": async () => {
				let paired = await fresh();
				let { runToken } = await claimed(paired);
				ended.length = 0;
				await refused("/api/connector/repository-store", { run: runToken }, paired);
				expect(ended).toEqual(["r_login"]);
			},
			"{spare, repository}": async () => {
				ended.length = 0;
				// A pool machine runs no spare Planner, so no login is made for one.
				let answer = await raced("/api/connector/repository-store", {
					spare: "s1",
					repository: "org/repo",
				});
				expect({ status: answer.status, body: answer.body }).toMatchObject({
					status: 409,
					body: { error: "run-unknown" },
				});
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
	let { alice, request, pair, clock } = await setup();
	let paired = await pair(alice.cookie);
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

test("GitHub refusing a machine's authorization asks for pairing again", async () => {
	let { alice, request, pair, open, refresh, clock } = await setup();
	let paired = await pair(alice.cookie);
	refresh.refuse = true;
	clock.offset = 8 * 60 * 60 * 1000;
	let refused = await request(
		"/connector/mcp",
		{ jsonrpc: "2.0", id: 1, method: "ping" },
		undefined,
		paired.token,
	);
	expect(refused.status).toBe(401);
	expect((await refused.json()).error).toBe("machine-reauthorize");
	expect((await (await open(paired.machineToken)).json()).error).toBe("machine-reauthorize");
	let again = await request(
		"/connector/mcp",
		{ jsonrpc: "2.0", id: 2, method: "ping" },
		undefined,
		paired.token,
	);
	expect((await again.json()).error).toBe("machine-reauthorize");
	let listed = await (await request("/api/connector/machines", undefined, alice.cookie)).json();
	expect(listed.machines).toEqual([
		expect.objectContaining({ id: paired.machine, reauthorize: true, connected: false }),
	]);
});

test("a pairing completes only for the GitHub account that approved it", async () => {
	let { alice, request, authorized } = await setup();
	let pending = await (await request("/api/connector/pairings", {
		repository: "org/repo",
		commit: "a".repeat(40),
		label: "Laptop",
	})).json();
	await request(`/api/connector/pairings/${pending.id}/approve`, {}, alice.cookie);
	expect(await authorized(pending.id, "bob").catch(err => err.code)).toBe("pairing-forbidden");
	expect(
		await (await request(`/api/connector/pairings/${pending.id}/claim`, {
			secret: pending.secret,
		})).json(),
	).toEqual({ waiting: true });
});

const CHECKOUT = { repository: "org/repo", commit: "a".repeat(40), label: "Laptop" };
const REFUSED_KEY = { error: "pairing-key-invalid" };

test("a pairing key minted in the browser pairs a machine once, at once, with automatic work off", async () => {
	let { alice, request, mint, authorizeKeys, open, checked } = await setup();
	expect((await request("/api/connector/pairing-keys", {})).status).toBe(401);
	// The machine needs its own GitHub authorization, which the key carries from the browser.
	expect(await mint(alice.cookie)).toEqual({ authorize: "/auth/github/connector?key" });
	authorizeKeys("alice");
	let before = Date.now();
	let minted = await mint(alice.cookie);
	expect(minted.key).toMatch(/^chopin_k_[A-Za-z0-9_-]{43}$/);
	expect(minted.expiresAt).toBeGreaterThanOrEqual(before + 10 * 60_000);
	expect(minted.expiresAt).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
	expect(minted.expiresIn).toBe(10 * 60_000);

	let paired = await request("/api/connector/pairings", { ...CHECKOUT, key: minted.key });
	expect(paired.status).toBe(200);
	let { token } = await paired.json();
	expect(token).toMatch(/^chopin_m_/);
	// The repository was checked with the authorization the key carried, not the browser's.
	expect(checked).toEqual(["ghu_key_1"]);
	let listed = await (await request("/api/connector/machines", undefined, alice.cookie)).json();
	expect(listed.machines).toMatchObject([
		{ label: "Laptop", repositories: ["org/repo"], autoRun: false },
	]);
	expect((await open(token)).status).toBe(200);
	expect(checked.at(-1)).toBe("ghu_key_1");

	// Used once, it is refused, and the authorization went with it.
	let again = await request("/api/connector/pairings", { ...CHECKOUT, key: minted.key });
	expect(again.status).toBe(403);
	expect(await again.json()).toEqual(REFUSED_KEY);
	expect(await mint(alice.cookie)).toEqual({ authorize: "/auth/github/connector?key" });
});

test("a key minted with automatic work on pairs a machine with it on, as the pairing card's choice does", async () => {
	let { alice, request, authorizeKeys } = await setup();
	authorizeKeys("alice");
	let minted = await (await request("/api/connector/pairing-keys", { autoRun: true }, alice.cookie))
		.json();
	expect((await request("/api/connector/pairings", { ...CHECKOUT, key: minted.key })).status)
		.toBe(200);
	let listed = await (await request("/api/connector/machines", undefined, alice.cookie)).json();
	expect(listed.machines).toMatchObject([{ label: "Laptop", autoRun: true }]);
	let wrong = await request("/api/connector/pairing-keys", { autoRun: "yes" }, alice.cookie);
	expect(await wrong.json()).toEqual({ error: "invalid-request" });
});

test("two machines racing with one pairing key: exactly one pairs", async () => {
	let { alice, request, mint, authorizeKeys } = await setup();
	authorizeKeys("alice");
	let { key } = await mint(alice.cookie);
	let answers = await Promise.all(
		[1, 2].map(() => request("/api/connector/pairings", { ...CHECKOUT, key })),
	);
	expect(answers.map(answer => answer.status).sort()).toEqual([200, 403]);
	let listed = await (await request("/api/connector/machines", undefined, alice.cookie)).json();
	expect(listed.machines).toHaveLength(1);
});

test("an expired, replaced, malformed or unknown pairing key is refused alike", async () => {
	let { alice, request, mint, authorizeKeys, clock } = await setup();
	authorizeKeys("alice");
	let first = await mint(alice.cookie);
	let second = await mint(alice.cookie);
	let refused = async (key: string) => {
		let answer = await request("/api/connector/pairings", { label: "Laptop", key });
		return [answer.status, await answer.json()];
	};
	// Minting another revokes the one before it.
	expect(await refused(first.key)).toEqual([403, REFUSED_KEY]);
	expect(await refused("chopin_k_short")).toEqual([403, REFUSED_KEY]);
	expect(await refused(`chopin_k_${"A".repeat(43)}`)).toEqual([403, REFUSED_KEY]);
	clock.offset = 10 * 60_000 + 1;
	expect(await refused(second.key)).toEqual([403, REFUSED_KEY]);
	// No machine was paired by any of them.
	let listed = await (await request("/api/connector/machines", undefined, alice.cookie)).json();
	expect(listed.machines).toEqual([]);
});

test("a pairing key gives no more than the browser approval: push access, its own account", async () => {
	let { alice, bob, request, mint, authorizeKeys } = await setup();
	// Bob's GitHub authorization never lets Alice mint.
	authorizeKeys("bob");
	expect(await mint(alice.cookie)).toEqual({ authorize: "/auth/github/connector?key" });
	authorizeKeys("alice");
	let { key } = await mint(alice.cookie);
	// A checkout the account can't push to is refused, and the key is not spent on it.
	let readonly = await request("/api/connector/pairings", {
		...CHECKOUT,
		repository: "org/readonly",
		key,
	});
	expect(readonly.status).toBe(403);
	expect((await readonly.json()).error).toBe("repository-forbidden");
	expect((await request("/api/connector/pairings", { ...CHECKOUT, key })).status).toBe(200);
	// The machine is Alice's, not Bob's.
	let bobs = await (await request("/api/connector/machines", undefined, bob.cookie)).json();
	expect(bobs.machines).toEqual([]);
});

test("minting pairing keys is rate-limited per person", async () => {
	let { alice, bob, request, authorizeKeys, clock } = await setup();
	authorizeKeys("alice");
	authorizeKeys("bob");
	let mint = (cookie: string) => request("/api/connector/pairing-keys", {}, cookie);
	for (let index = 0; index < 10; index++) expect((await mint(alice.cookie)).status).toBe(200);
	let limited = await mint(alice.cookie);
	expect(limited.status).toBe(429);
	expect(await limited.json()).toEqual({ error: "pairing-key-rate-limited" });
	expect((await mint(bob.cookie)).status).toBe(200);
	clock.offset = 10 * 60_000;
	expect((await mint(alice.cookie)).status).toBe(200);
});

test("under AUTH_MODE=local a key needs no GitHub step and pairs with the owner's login", async () => {
	let { alice, request, mint, checked } = await setup(undefined, { durable: false });
	let { key } = await mint(alice.cookie);
	expect(key).toMatch(/^chopin_k_/);
	let paired = await request("/api/connector/pairings", { ...CHECKOUT, key });
	expect(paired.status).toBe(200);
	expect((await paired.json()).token).toMatch(/^chopin_m_/);
	expect(checked).toEqual(["token"]);
});

test("a pairing carries a confirmation code the page can show", async () => {
	let { alice, request } = await setup();
	let pending = await (await request("/api/connector/pairings", {
		repository: "org/repo",
		commit: "a".repeat(40),
		label: "Laptop",
	})).json();
	expect(pending.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
	expect(pending.url).not.toContain(pending.code);
	let shown =
		await (await request(`/api/connector/pairings/${pending.id}`, undefined, alice.cookie))
			.json();
	expect(shown.code).toBe(pending.code);
	expect(shown.documents).toBeUndefined();
	// Machines hold their own GitHub grant here, so the page can say Connect goes by way of GitHub.
	expect(shown.authorize).toBe(true);
});

test("expired pairing and connections cannot be revived by replay", () => {
	let now = 0;
	let connections = new Connections(() => now);
	let pending = connections.create({
		repository: "org/repo",
		commit: "a".repeat(40),
		label: "Laptop",
	});
	let result = connections.open(
		{ id: "machine", owner: "alice", login: "alice", autoRun: false },
		"Laptop",
		[{ repository: "org/repo", repositoryId: "repo", commit: "a".repeat(40) }],
	);
	now = 91_000;
	expect(() => connections.lookup(result.token)).toThrow("connection-unavailable");
	now = 301_000;
	expect(() => connections.claim(pending.id, pending.secret)).toThrow("pairing-expired");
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
	expect(connections.endedAt(older.id)).toBe(0);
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
	let { alice, request, pairPool, authorized } = context;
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

	// In range: pairing, claiming and connector calls all go through.
	let current = { ...headers("0.2.0", max), ...MICROVMS };
	let created = await request("/api/connector/pairings", source, undefined, undefined, current);
	expect(created.status).toBe(200);
	let pending = await created.json();
	await request(`/api/connector/pairings/${pending.id}/approve`, {}, alice.cookie);
	await authorized(pending.id, "alice");
	let claimed = await request(
		`/api/connector/pairings/${pending.id}/claim`,
		{ secret: pending.secret },
		undefined,
		undefined,
		current,
	);
	expect(claimed.status).toBe(200);
	let machine = (await claimed.json()).token;
	let opened = await request("/api/connector/connections", source, undefined, machine, current);
	expect(opened.status).toBe(200);
	let { token } = await opened.json();
	for (let protocol of [2, 5, 6]) {
		expect((await mcp(token, headers("0.2.0", protocol))).status).toBe(200);
	}

	// Too old or too new: each connector route refuses, even with a valid token, and says why.
	for (
		let [version, protocol, fix] of [
			// Both directions name the exact release this server recommends, a downgrade if need be.
			["0.0.1", min - 1, "Run `chopin update 0.1.3`"],
			["9.0.0", max + 1, "Run `chopin update 0.1.3`"],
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
				`/api/connector/pairings/${pending.id}/claim`,
				{ secret: pending.secret },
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
	// The pool machine takes it from the line and claims it.
	expect(text(await context.tool(paired.token, "wait_for_experiment", {}))).toEqual({ id });
	let { runToken } = text(await context.tool(paired.token, "claim_experiment", { id }));
	expect((await mcp(runToken, {})).status).toBe(200);
});

test("the connector versions this server wants are public", async () => {
	let { request } = await setup();
	let response = await request("/api/connector/version");
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ protocol: CONNECTOR_PROTOCOLS, version: "0.1.3" });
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
	expect(await (await token({ repository: "org/repo", run: id })).json()).toEqual({
		error: "invalid-request",
	});
});

test("a build's token goes only to the build's machine, for whoever asked for it", async () => {
	let { app } = fakeApp(new Set(["bob"]));
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { alice, request, pair } = await setup(undefined, {
		app,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pair(alice.cookie);
	builds.set("D bob-build", {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	builds.set("D alice-build", { repository: "org/repo", starter: "alice" });
	builds.set("D other-build", { repository: "org/repo", starter: "bob", machineId: "M_other" });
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
	expect(await token("alice-build", "D")).toMatchObject({
		error: "starter-cannot-push",
		message: "alice can't push to org/repo, so their run there gets no token.",
	});
});

test("a teammate's run gets no token once Chopin can't vouch for its starter, signed out", async () => {
	let members = new Map<string, boolean>();
	let { app } = fakeApp(new Set(["bob"]));
	app.memberOf = async (_organization, login) => members.get(login);
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { alice, bob, request, pair, sessions } = await setup(undefined, {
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
	let connection = await pair(alice.cookie);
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

test("a signed-out teammate's run gets a token only while an allowed team still has them", async () => {
	let members = new Map<string, boolean>();
	let asked: Array<[string, string, GitHubTeamIds | undefined]> = [];
	let { app } = fakeApp(new Set(["bob"]));
	app.memberOf = async (organization, login, team) => {
		asked.push([organization, login, team]);
		return members.get(login);
	};
	app.team = async () => ({ organizationId: 1001, teamId: 2001 });
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { alice, bob, request, pair, sessions } = await setup(undefined, {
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
	let connection = await pair(alice.cookie);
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

/** bob's investigation, claimed by alice's machine, which she shares; what her machine asks with. */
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
	return { id, claim, machine };
}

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
 * having vouched for him are over. bob's investigation runs on alice's shared machine; each row is
 * how bob stands with GitHub, how this Chopin admits people, and what is minted. Otherwise a
 * sign-in, an open Chopin, the list, or an organization the App says he is in vouches for him, and
 * nothing else does.
 */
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
				expect(early.token).toStartWith("chopin_mcp_");

				if (history === "signed out") await sessions.end(bob.id);
				if (history.startsWith("refused")) refusing.add("bob");
				if (history === "refused, then signed in") {
					expect(await sessions.forUser("bob")).toBeUndefined();
					expect(await auth.storage.githubRefusals.refusedAt("bob")).toBeDefined();
					refusing.delete("bob");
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
	let { alice, documentId, request, tool, pairPool, auth, runtime, storage, sessions, config } =
		await setup(undefined, {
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
	await runtime.plannerUsed(documentId, false, "alice");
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
	let { alice, request, pair, runtime } = await setup(undefined, {
		app,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pair(alice.cookie);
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
	runtime.buildEnded("D");
	await Bun.sleep(20);
	expect(revoked).toEqual([]);
	builds.delete("D build-1");
	runtime.buildEnded("D");
	expect(await revokedSoon(revoked, [token])).toEqual([token]);
});

test("an ask for a GitHub token that doesn't say what it is for gets none; without the App's key, no-grant", async () => {
	let { alice, request, pair } = await setup();
	let connection = await pair(alice.cookie);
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

test("a teammate's run or Planner reads its repository as its requester may, never with the machine owner's grant", async () => {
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
	// It starts from GitHub's default branch, never from alice's own checkout on her machine.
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
	// bob's Planner on alice's machine, whose credential names him, reads it as he may too.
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
	// GitHub no longer lets bob read it. alice, whose machine it is, still could: the launches are bob's.
	readers.delete("bob");
	expect(await reaches()).toBe(false);
	expect(await plannerReaches()).toBe(false);
});

test("what Chopin reads on GitHub for a teammate's launch it reads with the App, never with the owner's grant", async () => {
	let { app } = fakeApp(new Set(["bob"]));
	let { alice, pair, runtime } = await setup(undefined, { app });
	let connection = await pair(alice.cookie);
	let read = (requester: string) =>
		runtime.launchRead(connection.machine, requester, "org", "repo", async token => token);
	expect(await read("bob")).toMatch(/^ghs_/);
	expect(await read("alice")).toMatch(/^ghu_machine_/);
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
	expect(planner.token).toStartWith("chopin_mcp_");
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
		),
	).toEqual({ kind: "forbidden" });
	// The Planner stopped on the machine: its credential is gone, and so is the token's reach.
	await storage.plannerCredentials.deleteForMachine(connection.machine, documentId);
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
	let { alice, documentId, request, pair, runtime, storage, lease } = await setup(
		undefined,
		options,
	);
	let connection = await pair(alice.cookie);
	let other = await pair(alice.cookie);
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let runToken = runtime.connections.runToken(connection.id, documentId, id, 1, "implementation");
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

test("a build whose launch would be given no provider is refused before its agent starts, saying why, and one whose document ended is refused as ended", async () => {
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let answer: Pick<AiLaunchGrants, "withheld" | "ended"> = { withheld: [] };
	let credentials = {
		async launch() {
			return { launchId: "launch-1", launchToken: "chopin_launch_1", grants: [], ...answer };
		},
	} as unknown as AiCredentials;
	let { alice, documentId, request, pair, runtime } = await setup(undefined, {
		ai: () => credentials,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pair(alice.cookie);
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let runToken = runtime.connections.runToken(connection.id, documentId, id, 1, "implementation");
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
});

test("a build's MCP token acts as whoever asked for it, on the build's machine, until it ends", async () => {
	let builds = new Map<string, { repository: string; starter: string; machineId?: string }>();
	let { alice, documentId, request, pair, runtime, auth } = await setup(undefined, {
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pair(alice.cookie);
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let runToken = runtime.connections.runToken(connection.id, documentId, id, 1, "implementation");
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
	let { alice, documentId, request, pair, runtime, auth, clock } = await setup(undefined, {
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pair(alice.cookie);
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "bob",
		machineId: connection.machine,
	});
	let runToken = runtime.connections.runToken(connection.id, documentId, id, 1, "implementation");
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

test("a Planner's MCP call is made as the person whose live turn launch it carries, on its machine and document, and as nobody otherwise", async () => {
	let sessions = new Map<string, SessionLaunch>();
	let credentials = {
		sessionLaunch: async (token: string) => sessions.get(token),
	} as unknown as AiCredentials;
	let { alice, documentId, request, pair, runtime, storage, auth } = await setup(undefined, {
		ai: () => credentials,
	});
	let connection = await pair(alice.cookie);
	let credential = "chopin_p_" + "b".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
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
		userId: "bob",
		sessionId: "session-1",
		machineId: connection.machine,
		channelId: documentId,
	});
	sessions.set("chopin_launch_elsewhere", {
		userId: "bob",
		sessionId: "session-2",
		machineId: "another-machine",
		channelId: documentId,
	});
	// Bob's turn on Alice's machine: made as Bob, whose account pays for what it starts.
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

test("a Planner whose client runs its machine's own models, and so only its owner's turns, makes its MCP calls as its owner", async () => {
	let { alice, documentId, request, pair, runtime, storage, auth } = await setup();
	let connection = await pair(alice.cookie);
	let credential = "chopin_p_" + "c".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
	});
	let minted = await (await request(
		"/api/connector/mcp-token",
		{ planner: credential },
		undefined,
		connection.machineToken,
	)).json();
	let adapter = hosted(auth as never, undefined, { launchCaller: runtime.mcpCaller });
	let detach = attachLink(
		documentId,
		{ launchesAi: false, turnLaunches: false, machineId: connection.machine } as AgentLink,
	);
	try {
		let made = await adapter.caller(
			new Request("https://chopin.test/mcp", {
				headers: { authorization: `Bearer ${minted.token}` },
			}),
		);
		expect(made?.user.id).toBe("alice");
		expect(made?.launch?.unpaid).toBeUndefined();
	} finally {
		detach();
	}
});

async function storeSetup(origin?: string) {
	let storage = new MemoryStorage();
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let server = new FakeMachineStoreServer();
	let machineStores = new MachineStores({
		storage,
		server,
		key: new Uint8Array(32).fill(5),
		clock: () => new Date(),
	});
	let context = await setup({ storage, lease }, {
		machineStores,
		...(origin ? { origin } : {}),
	});
	return { ...context, server, machineStores };
}

test("a paired machine asks for its own database login and gets the same one each time", async () => {
	let { alice, bob, pair, request, server } = await storeSetup();
	let laptop = await pair(alice.cookie);
	let desk = await pair(bob.cookie);
	let ask = (token: string) => request("/api/connector/machine-store", {}, undefined, token);
	let first = await ask(laptop.machineToken);
	expect(first.status).toBe(200);
	expect(first.headers.get("cache-control")).toBe("no-store");
	let login = await first.json();
	let role = `m_${laptop.machine.replaceAll("-", "")}`;
	expect(login.url).toBe(`postgresql://${role}@db.example.com:5432/${role}?sslmode=verify-full`);
	expect(server.passwords.get(role)).toBe(login.password);
	expect(await (await ask(laptop.machineToken)).json()).toEqual(login);
	let theirs = await (await ask(desk.machineToken)).json();
	expect(theirs.url).not.toBe(login.url);
	expect(theirs.password).not.toBe(login.password);
	expect((await ask("chopin_m_" + "x".repeat(43))).status).toBe(401);
	let listed = await (await request("/api/connector/machines", undefined, alice.cookie)).json();
	expect(listed.machines.find((value: { id: string }) => value.id === laptop.machine).store)
		.toEqual({ state: "ready" });
});

test("a pool machine gets no database of its own, only the server its launches' logins name", async () => {
	let { auth, request, server } = await storeSetup();
	let { token } = await auth.machines.pairPool("pool-linux-1");
	let answer = await request("/api/connector/machine-store", {}, undefined, token);
	expect(answer.status).toBe(200);
	expect(await answer.json()).toEqual({
		url: "postgresql://db.example.com:5432/?sslmode=verify-full",
		repositoriesOnly: true,
	});
	expect(server.passwords.size).toBe(0);
});

test("a failed login is said on the Machines page and pairing still works", async () => {
	let { alice, pair, request, server } = await storeSetup();
	server.refuse = "a machine could still connect to the database template1";
	let laptop = await pair(alice.cookie);
	expect(laptop.token).toBeString();
	let refused = await request("/api/connector/machine-store", {}, undefined, laptop.machineToken);
	expect(refused.status).toBe(503);
	expect(await refused.json()).toEqual({
		error: "machine-store-unavailable",
		message: "a machine could still connect to the database template1",
	});
	let listed = await (await request("/api/connector/machines", undefined, alice.cookie)).json();
	expect(listed.machines[0].store).toEqual({
		state: "failed",
		reason: "a machine could still connect to the database template1",
	});
});

test("only a machine's owner rotates its login, and the old password stops working", async () => {
	let { alice, bob, pair, request, server } = await storeSetup();
	let laptop = await pair(alice.cookie);
	let ask = () => request("/api/connector/machine-store", {}, undefined, laptop.machineToken);
	let before = await (await ask()).json();
	let rotate = (cookie: string) =>
		request(`/api/connector/machines/${laptop.machine}/store/rotate`, {}, cookie);
	expect((await rotate(bob.cookie)).status).toBe(404);
	expect((await request(`/api/connector/machines/${laptop.machine}/store/rotate`, {})).status)
		.toBe(401);
	expect(await (await rotate(alice.cookie)).json()).toEqual({ rotated: true });
	let after = await (await ask()).json();
	let role = new URL(after.url).username;
	expect(after.password).not.toBe(before.password);
	expect(await server.accepts(role, before.password)).toBe(false);
	expect(await server.accepts(role, after.password)).toBe(true);
});

test("a machine whose token is replaced has its database password replaced too", async () => {
	let { alice, pair, request, server, clock } = await storeSetup();
	let laptop = await pair(alice.cookie);
	let ask = (token: string) => request("/api/connector/machine-store", {}, undefined, token);
	let before = await (await ask(laptop.machineToken)).json();
	clock.offset = 30_000;
	let { token } = await (await request(
		"/api/connector/machine/token",
		{},
		undefined,
		laptop.machineToken,
	)).json();
	expect((await request("/api/connector/machine", undefined, undefined, token)).status).toBe(200);
	let after = await (await ask(token)).json();
	let role = new URL(after.url).username;
	expect(after.password).not.toBe(before.password);
	expect(await server.accepts(role, before.password)).toBe(false);
	expect(await server.accepts(role, after.password)).toBe(true);
});

test("revoking or unpairing a machine turns its login off before Chopin answers", async () => {
	let { alice, pair, request, server } = await storeSetup();
	let laptop = await pair(alice.cookie);
	let desk = await pair(alice.cookie);
	let ask = (token: string) => request("/api/connector/machine-store", {}, undefined, token);
	let first = await (await ask(laptop.machineToken)).json();
	let second = await (await ask(desk.machineToken)).json();
	let revoked = await request(`/api/connector/machines/${laptop.machine}/revoke`, {}, alice.cookie);
	expect(revoked.status).toBe(200);
	expect(server.enabled.has(new URL(first.url).username)).toBe(false);
	expect((await ask(laptop.machineToken)).status).toBe(401);
	let unpaired = await request("/api/connector/machine/revoke", {}, undefined, desk.machineToken);
	expect(unpaired.status).toBe(200);
	expect(server.enabled.has(new URL(second.url).username)).toBe(false);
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

test("a revocation whose login stays on says so, and revoking again finishes it", async () => {
	let { alice, pair, request, server } = await storeSetup();
	let laptop = await pair(alice.cookie);
	let desk = await pair(alice.cookie);
	let ask = (token: string) => request("/api/connector/machine-store", {}, undefined, token);
	let role = new URL((await (await ask(laptop.machineToken)).json()).url).username;
	let deskRole = new URL((await (await ask(desk.machineToken)).json()).url).username;
	server.refuse = "Chopin couldn't reach the database server at db.example.com:5432";
	let revoke = () => request(`/api/connector/machines/${laptop.machine}/revoke`, {}, alice.cookie);
	let refused = await revoke();
	expect(refused.status).toBe(503);
	let said = await refused.json();
	expect(said.error).toBe("machine-store-unavailable");
	expect(said.message).toContain("couldn't turn off its database login");
	expect(said.message).toContain("db.example.com:5432");
	expect(server.enabled.has(role)).toBe(true);
	expect((await ask(laptop.machineToken)).status).toBe(401);
	let unpair = () => request("/api/connector/machine/revoke", {}, undefined, desk.machineToken);
	expect((await unpair()).status).toBe(503);
	delete server.refuse;
	expect((await revoke()).status).toBe(200);
	expect(server.enabled.has(role)).toBe(false);
	let unpaired = await unpair();
	expect(unpaired.status).toBe(401);
	expect((await unpaired.json()).error).toBe("machine-revoked");
	expect(server.enabled.has(deskRole)).toBe(false);
});

test("a machine revoked before its first login asks for one gets none", async () => {
	let { alice, pair, request, server } = await storeSetup();
	let laptop = await pair(alice.cookie);
	let role = `m_${laptop.machine.replaceAll("-", "")}`;
	let release!: () => void;
	server.provisioning = new Promise<void>(resolve => {
		release = resolve;
	});
	let asked = request("/api/connector/machine-store", {}, undefined, laptop.machineToken);
	let revoked = request(`/api/connector/machines/${laptop.machine}/revoke`, {}, alice.cookie);
	await Bun.sleep(5);
	release();
	expect((await asked).status).toBe(503);
	expect((await revoked).status).toBe(200);
	expect(server.calls).not.toContain(`provision ${role}`);
	expect(server.enabled.has(role)).toBe(false);
});

test("a setup problem the connector reports is kept for the Machines page until it reports none", async () => {
	let { alice, pair, request, storage } = await storeSetup();
	let laptop = await pair(alice.cookie);
	expect((await request("/api/connector/machine-store", {}, undefined, laptop.machineToken)).status)
		.toBe(200);
	let connect = (extra: Record<string, string>) =>
		request(
			"/api/connector/connections",
			{ repository: "org/repo", commit: "a".repeat(40), label: "Laptop" },
			undefined,
			laptop.machineToken,
			{ ...CURRENT, ...extra },
		);
	let listed = async () =>
		(await (await request("/api/connector/machines", undefined, alice.cookie)).json()).machines[0]
			.store;
	expect(
		(await connect({ [CONNECTOR_STORE_PROBLEM_HEADER]: "Couldn't install the adapter" })).status,
	)
		.toBe(200);
	expect((await storage.machineDatabases.get(laptop.machine))!.connectorProblem)
		.toBe("Couldn't install the adapter");
	expect(await listed()).toEqual({ state: "failed", reason: "Couldn't install the adapter" });
	expect((await connect({})).status).toBe(200);
	expect(await listed()).toEqual({ state: "ready" });
});

test("a setup problem reported before Chopin made any login is said on the Machines page", async () => {
	let { alice, pair, request, storage, tool } = await storeSetup("http://chopin.test");
	let laptop = await pair(alice.cookie);
	let asked = await request("/api/connector/machine-store", {}, undefined, laptop.machineToken);
	expect(asked.status).toBe(503);
	let refusal = (await asked.json()).message;
	expect(await storage.machineDatabases.get(laptop.machine)).toBeUndefined();
	let connect = () =>
		request(
			"/api/connector/connections",
			{ repository: "org/repo", commit: "a".repeat(40), label: "Laptop" },
			undefined,
			laptop.machineToken,
			{ ...CURRENT, [CONNECTOR_STORE_PROBLEM_HEADER]: refusal },
		);
	let listed = async () =>
		(await (await request("/api/connector/machines", undefined, alice.cookie)).json()).machines[0]
			.store;
	let connected = await connect();
	expect(connected.status).toBe(200);
	expect(await listed()).toEqual({ state: "failed", reason: refusal });
	await tool((await connected.json()).token, "disconnect_workspace", {});
	expect(await listed()).toEqual({ state: "failed", reason: refusal });
});

test("a setup problem a pairing reports is said on the Machines page before the machine connects", async () => {
	let { alice, pair, request } = await storeSetup();
	let laptop = await pair(alice.cookie);
	let report = (token: string, body: unknown) =>
		request("/api/connector/machine-store", body, undefined, token);
	let listed = async () =>
		(await (await request("/api/connector/machines", undefined, alice.cookie)).json()).machines[0]
			.store;
	expect((await report(laptop.machineToken, {})).status).toBe(200);
	expect(await listed()).toEqual({ state: "ready" });
	let problem = "its storage adapter couldn't be set up: EEXIST: file already exists";
	let reported = await report(laptop.machineToken, { problem });
	expect(reported.status).toBe(200);
	expect(await reported.json()).toEqual({ reported: true });
	expect(await listed()).toEqual({ state: "failed", reason: problem });
	expect((await report("chopin_m_" + "x".repeat(43), { problem })).status).toBe(401);
	expect((await report(laptop.machineToken, { problem: "" })).status).toBe(409);
	expect(await listed()).toEqual({ state: "failed", reason: problem });
});

test("without MACHINE_STORE_URL a machine is told there is no database login", async () => {
	let { alice, pair, request } = await setup();
	let laptop = await pair(alice.cookie);
	let asked = await request("/api/connector/machine-store", {}, undefined, laptop.machineToken);
	expect(asked.status).toBe(404);
	let listed = await (await request("/api/connector/machines", undefined, alice.cookie)).json();
	expect(listed.machines[0].store).toBeNull();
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
		storage,
		machineMay: storedMachineMay(storage.machines),
		server,
		key: new Uint8Array(32).fill(6),
		clock: () => new Date(),
		live: async () => undefined,
	});
	let { app } = fakeApp();
	let context = await setup({ storage, lease }, { repositoryStores, app });
	let planner = async (machineId: string, channelId: string) => {
		let credential = "chopin_p_" + crypto.randomUUID().replaceAll("-", "").padEnd(43, "q");
		await storage.plannerCredentials.put({
			digest: credentialDigest(credential),
			machineId,
			channelId,
			expiresAt: new Date(Date.now() + 900_000),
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
	expect(await storage.machines.spend(other.machine.id, new Date())).toBe(true);
	expect(await runtime.mcpCaller(mcpToken)).toBeUndefined();
	await refused(
		await request("/api/connector/mcp-token", { planner: ownCredential }, undefined, other.token),
	);
	await refused(await ask(other.token, { planner: ownCredential }));
});

test("a launch gets a login of its own to its repository's database, shown its own credential", async () => {
	let { alice, bob, documentId, document, pair, planner, ask, end, server } =
		await repositoryStoreSetup();
	let laptop = await pair(alice.cookie);
	let desk = await pair(bob.cookie);
	let credential = await planner(laptop.machine, documentId);
	let first = await ask(laptop.machineToken, { planner: credential });
	expect(first.status).toBe(200);
	expect(first.headers.get("cache-control")).toBe("no-store");
	let login = await first.json();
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
	// A document of another repository on the same machine: a login of its own, to that one alone.
	let other = await document("elsewhere");
	let theirs =
		await (await ask(laptop.machineToken, { planner: await planner(laptop.machine, other) }))
			.json();
	expect(theirs.url).toEndWith(`/${repositoryStoreName("elsewhere")}?sslmode=verify-full`);
	expect(server.admits(theirs.login, theirs.password, database, new Date())).toBe(false);
	expect(await (await end(laptop.machineToken, login.login)).json()).toEqual({ ended: true });
	expect(server.logins.has(login.login)).toBe(false);
	expect(server.admits(theirs.login, theirs.password, repositoryStoreName("elsewhere"), new Date()))
		.toBe(true);
	// A spare Planner of a repository the machine could run Planners in, by its own id.
	let spare = await ask(laptop.machineToken, {
		spare: "spare-0123456789ab",
		repository: "org/repo",
	});
	expect((await spare.json()).url).toEndWith(`/${database}?sslmode=verify-full`);
	// Never for a repository it couldn't run a Planner in.
	let refused = await ask(laptop.machineToken, {
		spare: "spare-ba9876543210",
		repository: "org/other",
	});
	expect(refused.ok).toBe(false);
	expect(server.logins.size).toBe(2);
	expect((await (await ask(laptop.machineToken, { run: "chopin_r_unknown" })).json()).error)
		.toBe("credential-invalid");
});

test("a Planner Chopin stopped on a machine gets its login back only with a credential issued since", async () => {
	let { alice, documentId, pair, planner, ask, server, storage, repositoryStores } =
		await repositoryStoreSetup();
	let laptop = await pair(alice.cookie);
	let before = await planner(laptop.machine, documentId);
	let login = await (await ask(laptop.machineToken, { planner: before })).json();
	// Chopin stops running it there: its credentials go, then its login.
	await storage.plannerCredentials.deleteForMachine(laptop.machine, documentId);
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

test("a spare Planner's login is checked again on every ask, and ends once the machine may no longer run Planners there", async () => {
	let { alice, pair, ask, server, app } = await repositoryStoreSetup();
	let laptop = await pair(alice.cookie);
	let spare = { spare: "spare-0123456789ab", repository: "org/repo" };
	let first = await (await ask(laptop.machineToken, spare)).json();
	expect(server.logins.has(first.login)).toBe(true);
	// Another repository can't renew it.
	let elsewhere = await ask(laptop.machineToken, { ...spare, repository: "org/other" });
	expect(elsewhere.ok).toBe(false);
	expect(server.logins.has(first.login)).toBe(false);
	let again = await (await ask(laptop.machineToken, spare)).json();
	// Chopin's App is taken off the repository: the renewal is refused, and the login ends.
	app.installation = async () => undefined;
	let refused = await ask(laptop.machineToken, spare);
	expect(refused.ok).toBe(false);
	expect(server.logins.has(again.login)).toBe(false);
});

test("a Planner of an archived document is refused its login in words no connector reads as an older Chopin", async () => {
	let { alice, documentId, pair, planner, ask, storage } = await repositoryStoreSetup();
	let laptop = await pair(alice.cookie);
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
	let { alice, documentId, pair, planner, ask, request, server } = await repositoryStoreSetup();
	let laptop = await pair(alice.cookie);
	let login =
		await (await ask(laptop.machineToken, { planner: await planner(laptop.machine, documentId) }))
			.json();
	expect(server.logins.has(login.login)).toBe(true);
	expect(
		(await request(`/api/connector/machines/${laptop.machine}/revoke`, {}, alice.cookie)).status,
	)
		.toBe(200);
	expect(server.logins.has(login.login)).toBe(false);
	expect((await ask(laptop.machineToken, { planner: "chopin_p_" + "z".repeat(43) })).ok).toBe(
		false,
	);
});

test("a connector that would run agents outside a microVM gets no login to a repository's database", async () => {
	let { alice, documentId, pair, planner, ask, server } = await repositoryStoreSetup();
	let laptop = await pair(alice.cookie);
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
			message: "chopin 0.0.30 runs agents outside a microVM, and https://chopin.test runs each "
				+ "agent in its own NVX microVM. Run `chopin update 0.1.3`, then connect again.",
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
	let { alice, documentId, request, pair, storage } = await setup();
	let connection = await pair(alice.cookie);
	let credential = "chopin_p_" + "c".repeat(43);
	await storage.plannerCredentials.put({
		digest: credentialDigest(credential),
		machineId: connection.machine,
		channelId: documentId,
		expiresAt: new Date(Date.now() + 900_000),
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
	expect((await (await ask(CURRENT)).json()).token).toStartWith("chopin_mcp_");
	expect((await (await ask(WINDOWS)).json()).token).toStartWith("chopin_mcp_");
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
	let { alice, documentId, request, pair, runtime } = await setup(undefined, {
		ai: () => credentials,
		implementations: () =>
			({
				build: async (document: string, id: string) => builds.get(`${document} ${id}`),
				going: async () => [],
				place: async () => {},
				connected: async () => {},
			}) as unknown as ImplementationConnector,
	});
	let connection = await pair(alice.cookie);
	let id = crypto.randomUUID();
	builds.set(`${documentId} ${id}`, {
		repository: "org/repo",
		starter: "alice",
		machineId: connection.machine,
	});
	let run = runtime.connections.runToken(connection.id, documentId, id, 1, "implementation");
	let ask = (headers: Record<string, string>) =>
		request("/api/connector/ai-launch", { run }, undefined, connection.machineToken, headers);
	await refusedOutsideMicrovms(ask);
	expect(launched).toEqual([]);
	await ask(CURRENT);
	expect(launched).toHaveLength(1);
	await ask(WINDOWS);
	expect(launched).toHaveLength(2);
});

test("a connector that would run agents outside a microVM is handed no database login", async () => {
	let { alice, pair, request, server } = await storeSetup();
	let laptop = await pair(alice.cookie);
	let ask = (headers: Record<string, string>) =>
		request("/api/connector/machine-store", {}, undefined, laptop.machineToken, headers);
	await refusedOutsideMicrovms(ask);
	expect(server.passwords.size).toBe(0);
	// Saying why its login couldn't be set up hands it nothing, so it may.
	let problem = await request(
		"/api/connector/machine-store",
		{ problem: "no room" },
		undefined,
		laptop.machineToken,
		UNSAID,
	);
	expect(problem.status).toBe(200);
	expect((await ask(CURRENT)).status).toBe(200);
	expect(server.passwords.size).toBe(1);
	expect((await ask(WINDOWS)).status).toBe(200);
});
