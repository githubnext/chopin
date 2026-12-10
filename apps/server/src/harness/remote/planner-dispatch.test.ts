import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { createHash, generateKeyPairSync, randomInt } from "node:crypto";
import { MICROVMS, WINDOWS_SESSIONS } from "../../testing/microvms";
import { testLease } from "../../storage/contract-support";
import { replacedToken } from "../../storage/machine-contract";
import { credentialDigest } from "../../experiments/mcp-token";
import {
	PROVIDER_SECRETS,
	providerWordsWithSecrets,
} from "../../chat/provider-secrets.test-fixtures";
import { AGENT_FEATURES, AGENT_VERSION, LINK_CLOSE } from "@chopin/agent-link";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_DRAINING_HEADER,
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_SNAPSHOT_KEYS_HEADER,
	CONNECTOR_UPDATE_REQUIRED,
	CONNECTOR_VERSION_HEADER,
	COPIER_ROLE,
	POOL_CHOICE,
	resourcesHeaders,
	SNAPSHOT_FORK_CAPABILITY,
} from "@chopin/protocol/connector";

import { Machines } from "../../auth/machines";
import {
	CONNECTOR_PROTOCOLS,
	PLANNER_PATIENCE_MS,
	POOL_PLANNER_YIELD_MS,
	POOL_RECOVERY_MS,
	POOL_RUNNER_MAX_LIFE_MS,
	POOL_RUNNER_RELEASE_MS,
	registerExperimentRoutes,
} from "../../experiments/routes";
import { runnerKey } from "../../experiments/runner-key";
import { signer, trustedKeys, verifySigned } from "../../experiments/pool-signed";
import type { AuthConfig } from "../../auth/config";
import { POOL_RUNNER_RECOVERY_MS } from "../../experiments/runner-machine";
import { Router } from "../../http/router";
import { linkAuth, linkServer, rawLink, upgradeRequest } from "../../testing/agent-link";
import { createHumanInput } from "../atomic/human-input";
import { hostInputRoom } from "../../testing/decisions";
import { notAttachedRefusal, startingRefusal } from "./attachments";
import { PLANNER_CREDENTIAL_REFUSED } from "./endpoint";
import { MachinePlanners, PLANNER_CREDENTIAL_MS } from "./machine-planners";
import { RepositoryStores } from "../../machine-store/repositories";
import { fakeAzure, fakeSnapshotStore } from "../../snapshot-store/fake-azure.test-fixtures";
import { SnapshotStore } from "../../snapshot-store/store";
import {
	localWrapper,
	memoryKeyId,
	snapshotKeyContext,
	SnapshotKeys,
	type SnapshotKeyWrapper,
} from "../../snapshot-store/data-keys";
import { FakeMachineStoreServer } from "../../machine-store/fake-server.test-fixtures";
import type { SnapshotMemory } from "../../storage/model";
import { AiCredentials } from "../../ai/credentials";
import { CATALOG_OWNER } from "../../ai/launches";
import { aiProxy } from "../../ai/proxy";
import { CREDENTIAL_PURPOSES } from "../../experiments/machine-may";
import { launchIssuers, registerIssuers } from "../../machine-issuers";
import { AI_LAUNCH_HEADER, AI_PROXY_PATH } from "@chopin/protocol/ai-credentials";
import { GUEST_PLANNER_OUTDATED } from "../../ai/payer";
import { createDocument } from "../../mcp/hosted";
import { createNewDocument } from "../../agent/new-documents";

import type { Caps } from "../../experiments/fair-share";
import type { GitHubApp } from "../../github/app";
import type { MachineStoreServer } from "../../machine-store/server";
import type { AiLaunchGrants } from "../../ai/credentials";
import type { CredentialPurpose } from "../../experiments/machine-may";
import type { RemotePlanner } from "./registry";
import type { AgentLink } from "./link";
import type { AuthenticatedSession } from "../../auth/session";
import type { NewDocumentDeps } from "../../agent/new-documents";

/** What a current connector, whose agents run in microVMs, sends with each request. */
const CONNECTOR = {
	[CONNECTOR_VERSION_HEADER]: "dev",
	[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
	// It keeps Chopin's snapshot keys in memory alone, as a pool machine with no swap on says.
	[CONNECTOR_SNAPSHOT_KEYS_HEADER]: "memory",
	...MICROVMS,
};

function snapshotTestKey() {
	return signer(
		generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
	);
}

const BASE_DIGEST = "b".repeat(64);
const BASE_CONTENT = {
	contentId: "base-" + "a".repeat(32),
	rawSha256: "1".repeat(64),
	compactSha256: "2".repeat(64),
};

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** What a turn on a closing runner is refused with, in these tests. */
const RUNNER_HELD = "This document's runner closes; its next turn starts on a fresh one.";

/**
 * The Planner credentials storage still keeps of `machineId` for `channelId`, once none is left or
 * after two seconds: ending a copy follows the pool's look at it, a moment later.
 */
async function copyEnded(
	storage: Awaited<ReturnType<typeof dispatchServer>>["storage"],
	machineId: string,
	channelId: string,
) {
	for (let tries = 0; tries < 40; tries++) {
		let left = await storage.plannerCredentials.forDocument(machineId, channelId, new Date());
		if (!left.length) return left;
		await Bun.sleep(50);
	}
	return storage.plannerCredentials.forDocument(machineId, channelId, new Date());
}

/**
 * A HARNESS=remote server whose pool machines run a linked document's Planner over the agent
 * connection.
 */
async function dispatchServer(
	/**
	 * `planners: false` is a server that runs no Planner on machines, as with AGENT=off; `ai` one that
	 * hands Planner sessions launches on people's AI accounts.
	 */
	{
		planners: runsPlanners = true,
		ai = false,
		sharedSetup,
		app,
		caps,
		graceMs = 300,
		operators,
		repositoryStores,
		storesServer,
		revalidateMs,
		encryptionKey,
		snapshotStore,
		snapshotKeyWrapper,
		copierSet,
		snapshotImages,
		snapshotHelper = true,
		snapshotBase = true,
		snapshotGuestBase,
		instructionGate = async () => {},
		snapshotNoticeWritable = () => true,
		releaseMs,
	}: {
		planners?: boolean;
		ai?: boolean;
		/** How long a Planner that detached cleanly keeps its hold (PLANNER_ATTACH_GRACE_MS). */
		graceMs?: number;
		/** False: links that take no AI launches don't share their machine's setup, as a deployment's. */
		sharedSetup?: false;
		/** The GitHub App launches' tokens are minted with. */
		app?: GitHubApp;
		/** What one person may run at once on a machine that isn't theirs; none unless said. */
		caps?: Caps;
		/** The logins of the people who manage the pool (CHOPIN_OPERATORS). */
		operators?: string[];
		/** Launches' logins to their repositories' databases, as a fake ends them. */
		repositoryStores?: Pick<RepositoryStores, "withdrawn" | "endSlot">;
		/** The database server launches' logins are made on, by Chopin's own `RepositoryStores`. */
		storesServer?: MachineStoreServer;
		/** How often an attached link is checked again (`linkServer`'s `revalidateEveryMs`). */
		revalidateMs?: number;
		/** SESSION_ENCRYPTION_KEY, which signs launches' MCP tokens. */
		encryptionKey?: Uint8Array;
		/** Where pool Planners keep their saved files (SNAPSHOT_STORE_URL). */
		snapshotStore?: SnapshotStore;
		/** What wraps documents' snapshot data keys, turning snapshot encryption on. */
		snapshotKeyWrapper?: SnapshotKeyWrapper;
		/** POOL_COPIER_SCALE_SET: the scale set whose machines, as they paired, copy forks. */
		copierSet?: string;
		snapshotImages?: AuthConfig["snapshotImages"];
		snapshotHelper?: boolean;
		snapshotBase?: boolean;
		/** The guest base the seeded base's builder signed, if any. */
		snapshotGuestBase?: string;
		/** Awaited before an automatic instruction is kept, as a slow store or delivery would be. */
		instructionGate?: () => Promise<void>;
		snapshotNoticeWritable?: () => boolean;
		/** POOL_RUNNER_RELEASE_MINUTES, in milliseconds. */
		releaseMs?: number;
	} = {},
) {
	let linked = await linkAuth();
	let { auth: testAuth, storage, sessions, cookies, channel } = linked;
	let auth = {
		...testAuth,
		config: { ...testAuth.config, ...(snapshotImages ? { snapshotImages } : {}) },
	};
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	/** Documents open in Chopin now, as `main.ts` says from its rooms; and how far the clock moved. */
	let open = new Set<string>();
	/** The documents whose Planner status was announced to their rooms, in order. */
	let announced: string[] = [];
	/** What was said in documents' Chats about their Planners, by document. */
	let notices: Array<[string, string]> = [];
	/** The ids of what was said in documents' Chats, which the server says each once. */
	let noticeIds = new Set<string>();
	/** Automatic instructions queued for a document's Planner, once per id, as the server keeps them. */
	let instructions: Array<[string, string]> = [];
	let instructionIds = new Set<string>();
	/**
	 * How far the server's clock is moved, and, while `at` is set, the instant it stands still at.
	 * `wall` steps the wall clock alone, with no time passing.
	 */
	let skew: { ms: number; at?: number; wall?: number } = { ms: 0 };
	let passed = () => (skew.at ?? Date.now()) + skew.ms;
	let clock = () => new Date(passed() + (skew.wall ?? 0));
	let machines!: Machines;
	let planners!: MachinePlanners;
	let stores: RepositoryStores | undefined;
	let server!: ReturnType<typeof linkServer>;
	let router!: Router;
	let runtime!: ReturnType<typeof registerExperimentRoutes>;
	/**
	 * One server process over the same storage: its machines' credentials, agent connection and
	 * routes, and everything they keep in memory. `restart()` starts another, as a deploy does.
	 */
	function start() {
		machines = new Machines(storage, () => new Date(), {
			key: new Uint8Array(32).fill(7),
			lease: () => lease,
		});
		planners = new MachinePlanners({
			machines,
			sessions,
			storage,
			lease: () => lease,
			github: auth.github,
			config: auth.config,
			// As main.ts wires it: every credential a machine is handed passes the routes' one gate.
			machineMay: (machine, purpose, documentId, requester) =>
				runtime.machineMay(machine, purpose, documentId, requester),
		});
		stores = storesServer && new RepositoryStores({
			writer: () => true,
			storage,
			lease: () => lease,
			server: storesServer,
			key: new Uint8Array(32).fill(5),
			clock: () => new Date(),
			live: async () => undefined,
			machineMay: (machine, purpose, documentId, requester) =>
				runtime.machineMay(machine, purpose, documentId, requester),
		});
		server = linkServer(
			auth,
			2_000,
			revalidateMs,
			graceMs,
			undefined,
			planners,
			{
				...sharedSetup === false ? { sharedSetup } : {},
				// As main.ts wires it: a Planner on a pool runner that closes takes no new turn.
				turnHeld: async (channelId, start) => {
					if (!snapshotImages) {
						return await runtime?.runnerTurnHeld(channelId)
							? RUNNER_HELD
							: undefined;
					}
					let admitted = await runtime?.runnerTurnStart(channelId, start);
					return typeof admitted === "string" ? RUNNER_HELD : admitted;
				},
				snapshotStart: (id, machineId) => runtime.runnerSnapshotStart(id, machineId),
				snapshotFlushed: (id, machineId, chain, report, job, late) =>
					runtime.runnerSnapshotFlushed(id, machineId, chain, report, job, late),
				...(snapshotImages
					? { saving: (id: string, machineId: string) => runtime.runnerSaving(id, machineId) }
					: {}),
			},
		);
		cleanups.push(server.stop);
		router = new Router();
		runtime = registerExperimentRoutes(
			router,
			{
				...auth,
				clock,
				machines,
				config: {
					...auth.config,
					...operators ? { operators: new Set(operators) } : {},
					...encryptionKey ? { encryptionKey } : {},
					...copierSet
						? {
							poolAttestation: {
								tenant: "00000000-0000-0000-0000-000000000000",
								audience: "https://management.azure.com/",
								resources: [copierSet],
								principals: new Set<string>(),
								identities: new Set<string>(),
								copierSet,
							},
						}
						: {},
				},
			} as never,
			{
				lease: () => lease,
				// Time passing as this harness moves it, which also times its runners' waits.
				monotonic: passed,
				changed: () => {},
				context: async () => ({ source: "# Context", revision: 0 }),
				...runsPlanners ? { planners } : {},
				...ai ? { ai: () => ({}) as never } : {},
				...app ? { app } : {},
				...caps ? { caps } : {},
				...releaseMs ? { poolRunnerReleaseMs: releaseMs } : {},
				...repositoryStores ? { repositoryStores: repositoryStores as RepositoryStores } : {},
				...stores ? { repositoryStores: stores } : {},
				...snapshotStore ? { snapshotStore } : {},
				...snapshotKeyWrapper
					? { snapshotKeys: new SnapshotKeys(snapshotKeyWrapper, storage.machines) }
					: {},
				attachments: () => server.attachments,
				documentFocused: id => open.has(id),
				plannerStatus: id => announced.push(id),
				plannerNotice: (id, text) => notices.push([id, text]),
				plannerInstruction: async (id, instruction) => {
					await instructionGate();
					if (instructionIds.has(instruction.id)) return;
					instructionIds.add(instruction.id);
					instructions.push([id, instruction.text]);
				},
				snapshotNotice: async (id, { id: noticeId, text }) => {
					if (!snapshotNoticeWritable()) return false;
					if (noticeIds.has(noticeId)) return true;
					noticeIds.add(noticeId);
					notices.push([id, text]);
					return true;
				},
				// No builds run anywhere; only the Planner poll is exercised, and a build a test puts in
				// the line waits there (`builds`), as no machine is given it.
				implementations: () =>
					({
						poolBuild: async (_document: string, id: string) => builds.get(id),
						placePool: async () => false,
						poll: async () => ({ offers: [], busy: false }),
						going: async () => [],
						place: async () => {},
						connected: async () => {},
						busy: async () => false,
						disconnected: async () => {},
						revoked: async () => {},
						sweep: async () => {},
						call: async () => ({}),
					}) as never,
			},
		);
		server.attachments.onChange(channelId => runtime.plannerChanged(channelId));
	}
	start();
	/** Builds a test put in the line, by id, as the sweep reads them. */
	let builds = new Map<string, { state: "queued"; connectionId: string }>();
	// As main.ts wires them: a login that ends releases what it holds, and a Planner held through a
	// login delegated from a requester's sign-in ends with their last one.
	linked.revocations.add(id => server.attachments.sessionRevoked(id));
	linked.revocations.add(id => planners.signInEnded(id));
	/** The server process ends and another starts: every machine connects again, as its connector does. */
	async function restart() {
		await server.stop();
		start();
	}

	async function send(
		path: string,
		options: { body?: unknown; bearer?: string; login?: string; headers?: Record<string, string> },
		signal?: AbortSignal,
	) {
		let url = `${auth.config.origin}${path}`;
		let response = await router.handle(
			new Request(url, {
				method: options.body === undefined ? "GET" : "POST",
				headers: {
					"content-type": "application/json",
					...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
					...(options.login
						? { cookie: cookies.get(options.login)!, origin: auth.config.origin }
						: {}),
					...options.headers,
				},
				...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
				...(signal ? { signal } : {}),
			}),
			new URL(url),
		);
		return response!;
	}
	async function pairedSnapshotMachine(
		label: string,
		publicKey: string,
		resourceId?: string,
		scaleSet?: string,
	) {
		let vmId = crypto.randomUUID();
		let resource = resourceId ?? `/test/machines/${vmId}`;
		let now = new Date();
		let expiry = new Date(+now + 60_000);
		let pairNonce = String(randomInt(1_000_000_000, 5_000_000_000));
		let keyNonce = String(randomInt(5_000_000_000, 10_000_000_000));
		// The pool's scaler maps the VM for pairing, with its own live token.
		let scaler = crypto.getRandomValues(new Uint8Array(32));
		await storage.pool.createScalerToken({
			id: crypto.randomUUID(),
			digest: scaler,
			name: "scaler",
			createdBy: channel.createdBy,
			createdAt: now,
		});
		expect(await storage.machines.registerPoolVm(scaler, resource, vmId, now, scaleSet)).toBe(true);
		let paired = await machines.pairPool(label, resource, {
			vmId,
			challenge: {
				nonce: pairNonce,
				purpose: "pair",
				payload: "test",
				expiresAt: expiry,
				documentExpiresAt: expiry,
			},
		});
		let challenge = {
			nonce: keyNonce,
			purpose: "register-key" as const,
			payload: "test",
			machineId: paired.machine.id,
			issuedAt: now,
			expiresAt: expiry,
		};
		expect(await storage.machines.reservePoolImageChallenge(challenge, now)).toBe("reserved");
		expect(
			await storage.machines.bindPoolImageKey(paired.machine, vmId, publicKey, {
				...challenge,
				documentExpiresAt: expiry,
			}, now),
		).toBe(true);
		return paired;
	}
	async function seedSnapshotBase(guestBase?: string) {
		let key = snapshotTestKey();
		let { machine } = await pairedSnapshotMachine("test-builder", key.publicKey);
		let now = new Date();
		let builder = {
			id: crypto.randomUUID(),
			baseId: crypto.randomUUID(),
			machineId: machine.id,
			repositoryId: channel.repositoryId,
			repositoryOwner: channel.repositoryOwner,
			repositoryName: channel.repositoryName,
			commit: "b".repeat(40),
			os: "linux" as const,
			image: "test-image",
			keyId: key.keyId,
			leasedAt: now,
			expiresAt: new Date(+now + 60_000),
		};
		expect(await storage.machines.leaseBuilder(lease, builder, now, machine.tokenHash)).toBe(true);
		expect(
			await storage.machines.recordBase(
				lease,
				{
					...builder,
					id: builder.baseId,
					builderLease: builder.id,
					kind: "blueprint",
					digest: BASE_DIGEST,
					...(guestBase === undefined ? {} : { guestBase }),
					...BASE_CONTENT,
					recordedAt: now,
				},
				now,
				machine.tokenHash,
			),
		).toBe("recorded");
	}
	/**
	 * A pool machine an operator paired, owned by nobody, connected as a pool VM's connector does:
	 * with no checkout, saying its OS and size.
	 */
	async function machine(
		label: string,
		connector: {
			plannerCommand?: boolean;
			/** The chopin release it says it runs. */
			version?: string;
			noSnapshotHelper?: true;
			/** What else it says on every request, such as its host's size. */
			headers?: Record<string, string>;
			/** The VM it paired as, by its VM's attestation, where not a test name of its own. */
			resourceId?: string;
			/** The scale set the pool's scaler said that VM belongs to as it mapped it. */
			scaleSet?: string;
		} = {},
	) {
		let helper = snapshotImages && snapshotHelper && !connector.noSnapshotHelper
			? snapshotTestKey()
			: undefined;
		let identity = helper
			? await pairedSnapshotMachine(
				label,
				helper.publicKey,
				connector.resourceId,
				connector.scaleSet,
			)
			: await machines.pairPool(label);
		let { machine, token } = identity;
		/** What Chopin answered the connection made last. */
		let registered: Record<string, unknown> = {};
		/** `chopin connect` on the machine: a connection of its own, as after a restart. */
		async function connect() {
			let opened = await send("/api/connector/connections", {
				bearer: token,
				body: { label: "score", checkouts: [] },
				headers: {
					...CONNECTOR,
					[CONNECTOR_CAPABILITIES_HEADER]: snapshotImages
						? "os:linux,arch:x64,size:8,image:test-image"
						: "os:linux,arch:x64,size:8",
					[CONNECTOR_VERSION_HEADER]: connector.version ?? "dev",
					...(connector.plannerCommand ?? true ? { [CONNECTOR_PLANNER_COMMAND_HEADER]: "1" } : {}),
					...connector.headers,
				},
			});
			expect(opened.status).toBe(200);
			registered = await opened.json();
			return registered.token as string;
		}
		let connection = await connect();
		/** The limits the connection was last told its machine's agents run under, as `poll` hears them. */
		let told: unknown;
		/**
		 * One `wait_for_work` long poll on the connection: with `planners`, the Planner poll a
		 * protocol 4 connector makes naming the documents whose Planners it runs. A poll with no
		 * change gives up after `waitMs`. The limits every answer to a pool machine carries are kept
		 * apart, in `told`, from what it answers.
		 */
		async function poll(planners?: string[], waitMs = 300, leaving?: string[], held?: string[]) {
			let response = await send("/connector/mcp", {
				bearer: connection,
				headers: { ...CONNECTOR, ...connector.headers },
				body: {
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "wait_for_work",
						arguments: planners
							? { planners, ...leaving ? { leaving } : {}, ...held ? { held } : {} }
							: {},
					},
				},
			}, AbortSignal.timeout(waitMs));
			let answer = await response.json();
			// A connection Chopin refuses outright answers with the HTTP error, not a tool result.
			if (answer.error) return { error: answer.error as string };
			let result = answer.result;
			let text = result.content[0].text as string;
			if (result.isError) return { error: text };
			let { resources, ...answered } = JSON.parse(text);
			told = resources;
			return answered;
		}
		/** One tool call on the connection, as its connector makes, with what it answered. */
		async function call(name: string, args: Record<string, unknown> = {}) {
			let response = await send("/connector/mcp", {
				bearer: connection,
				headers: { ...CONNECTOR, ...connector.headers },
				body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } },
			}, AbortSignal.timeout(300));
			let result = (await response.json()).result;
			let text = result.content[0].text as string;
			return result.isError ? { error: text } : JSON.parse(text);
		}
		/** The Planner credential the connector asks for before it starts a backend. */
		async function credential(document = channel.id) {
			let issued = await send("/api/connector/planner", {
				bearer: token,
				headers: CONNECTOR,
				body: { document },
			});
			expect(issued.status).toBe(200);
			return (await issued.json()).token as string;
		}
		/** The backend the connector starts: a credential for the document, then a link that attaches. */
		async function backend(feature?: string, document = channel.id) {
			let raw = await rawLink(server.url, await credential(document), feature);
			raw.send({ type: "attach", version: AGENT_VERSION, document });
			return raw;
		}
		/** What the connector tells Chopin about its Planner backend's failing to start. */
		async function report(body: unknown) {
			return send("/api/connector/planner/failure", {
				bearer: token,
				headers: CONNECTOR,
				body,
			});
		}
		let disconnect = () =>
			send("/connector/mcp", {
				bearer: connection,
				headers: CONNECTOR,
				body: {
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "disconnect_workspace", arguments: {} },
				},
			});
		/** Its VM is lost: its connection ends without its connector's goodbye, as one that expires. */
		let lose = async () => {
			for (let value of runtime.connections.machine(machine.id)) {
				await runtime.connections.revoke(value.id);
			}
		};
		let connectionId = runtime.connections.lookup(connection).connection.id;
		let reconnect = async () => {
			connection = await connect();
		};
		return {
			id: machine.id,
			token,
			helper,
			connectionId,
			registered: () => registered,
			poll,
			told: () => told,
			call,
			credential,
			backend,
			report,
			disconnect,
			lose,
			reconnect,
		};
	}
	/** Where the document's work runs, as `login` reads it: read-only. */
	let choice = async (login: string) =>
		(await send(`/api/documents/${channel.id}/machine`, { login })).json();
	/** Open the document and send its Planner a message. */
	let visit = async (id = channel.id) => {
		open.add(id);
		await runtime.plannerAsked(id, "chat-send");
	};
	let url = expect.stringContaining(`https://chopin.test/`);
	if (snapshotImages && snapshotStore && snapshotBase) await seedSnapshotBase(snapshotGuestBase);
	return {
		...linked,
		auth,
		// The current process's: another after `restart()`.
		get machines() {
			return machines;
		},
		get planners() {
			return planners;
		},
		get server() {
			return server;
		},
		get runtime() {
			return runtime;
		},
		get repositoryStores() {
			return stores;
		},
		restart,
		open,
		announced,
		notices,
		noticeIds,
		instructions,
		builds,
		skew,
		send,
		machine,
		choice,
		visit,
		url,
	};
}

/**
 * Chopin's GitHub App, installed on octo-org/score: it mints one token at a time, says everyone but
 * the viewer can push there, and reads the repository as each person may.
 */
function teamApp() {
	let minted: string[] = [];
	let revoked: string[] = [];
	let app: GitHubApp = {
		installation: async (owner, name) =>
			`${owner}/${name}` === "octo-org/score"
				? {
					id: "7",
					suspended: false,
					permissions: { contents: "write", pull_requests: "write", metadata: "read" },
				}
				: undefined,
		token: async (_installation, _name, permissions) => {
			minted.push(`ghs_${minted.length + 1}`);
			return { token: minted.at(-1)!, expiresAt: Date.now() + 3_600_000, permissions };
		},
		writeToken: async (_installation, _repository, permissions) => {
			minted.push(`ghs_${minted.length + 1}`);
			return { token: minted.at(-1)!, expiresAt: Date.now() + 3_600_000, permissions };
		},
		repositoryNumber: async () => 4321,
		revoke: async token => void revoked.push(token),
		account: async (_token, login) =>
			login.endsWith("[bot]")
				? { login, id: 900, nodeId: "BOT" }
				: { login, id: 1, nodeId: `U_${login}` },
		canPush: async (_token, _owner, _name, login) => login !== "viewer",
		repositoryFor: async (_token, owner, name, person) => ({
			id: "R_score",
			owner,
			name,
			fullName: `${owner}/${name}`,
			private: true,
			url: `https://github.test/${owner}/${name}`,
			defaultBranch: "main",
			permissions: { pull: true, push: person.login !== "viewer", admin: false },
		}),
		memberOf: async () => undefined,
	};
	return { app, minted, revoked };
}

/** The status an agent connection's upgrade gets with `credential`: 101 when it opens. */
async function upgrade(url: string, credential: string) {
	let response = await upgradeRequest(url, { authorization: `Bearer ${credential}` });
	return response.status;
}

/** What a connector says when its backend exited before attaching `attempts` times in a row. */
function failing(document: string, attempts: number, reason = "unsafe-checkout: refused") {
	return { document, failure: { attempts, how: "exit 1", reason, at: Date.now() } };
}

describe("a Planner whose sessions run on people's AI accounts in Chopin", () => {
	it("is said so to its machine, in each Planner credential and in the versions a connector reads first, only where Chopin hands them launches", async () => {
		for (let ai of [true, false]) {
			let { machine, send, channel, visit } = await dispatchServer({ ai });
			let laptop = await machine("laptop");
			// Someone uses the document, and the pool machine leases itself to it as it polls.
			await visit();
			await laptop.poll([]);
			let issued = await send("/api/connector/planner", {
				bearer: laptop.token,
				headers: CONNECTOR,
				body: { document: channel.id },
			});
			expect(issued.status).toBe(200);
			expect((await issued.json()).ai, String(ai)).toBe(ai ? "chopin" : undefined);
			let versions = await (await send("/api/connector/version", {})).json();
			expect(versions.ai, String(ai)).toBe(ai ? "chopin" : undefined);
		}
	});
});

describe("a Planner backend that keeps failing to start", () => {
	it("is told to the document's people from the second launch in a row, and goes once the Planner attaches", async () => {
		let { machine, visit, runtime, channel, server } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		await laptop.poll([]);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "Chopin pool",
			machineId: laptop.id,
			pool: true,
		});

		// One launch that exited is a transient failure: the document still just says starting, and
		// counts the launch it waits on, the second.
		expect((await laptop.report(failing(channel.id, 1))).status).toBe(200);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "Chopin pool",
			machineId: laptop.id,
			pool: true,
			attempt: 2,
		});

		// The second in a row is not. What the backend printed stays on the machine: the document's
		// people read only its kind and how it ended. Its AI account refused, theirs to fix, it keeps
		// its machine, which no other would fix it on.
		let printed = "Error: 401 Unauthorized: the API key ~/src/score's settings name was refused";
		let before = Date.now();
		expect(await (await laptop.report(failing(channel.id, 2, printed))).json())
			.toEqual({ recorded: true });
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "Chopin pool",
			machineId: laptop.id,
			pool: true,
			attempt: 3,
			failure: {
				attempts: 2,
				reason: "Its AI provider refused the sign-in or key it was given (exit 1). The machine's "
					+ "log has the details",
				at: expect.any(String),
				code: "auth",
			},
		});
		let { failure } = (await runtime.plannerStarting(channel.id))!;
		// The time is the server's own, so a connector's clock cannot skew what people read.
		expect(Date.parse(failure!.at)).toBeGreaterThanOrEqual(before);

		// It attaches at last; once it lets go and the grace period ends, nothing old is told.
		let link = await laptop.backend();
		await link.next("attached");
		link.send({ type: "detach" });
		for (let deadline = Date.now() + 4_000; server.attachments.holding(channel.id);) {
			if (Date.now() > deadline) throw new Error("the Planner was never released");
			await Bun.sleep(50);
		}
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "Chopin pool",
			machineId: laptop.id,
			pool: true,
		});
	});

	it("may carry what the backend and its launcher last printed, where Chopin takes it: for the server's log alone, never its people", async () => {
		let { machine, visit, runtime, channel, send } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		await laptop.poll([]);
		// Each credential says this Chopin takes them; an older one refuses a failure with lines.
		let issued = await send("/api/connector/planner", {
			bearer: laptop.token,
			headers: CONNECTOR,
			body: { document: channel.id },
		});
		expect((await issued.json()).takesLines).toBe(true);
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		try {
			let withLines = (lines: unknown) => {
				let report = failing(channel.id, 1, "other");
				return { ...report, failure: { ...report.failure, lines } };
			};
			// Only in their shape and bounds, each one plain line.
			for (
				let bad of [
					[{ source: "stderr", text: "x" }],
					[{ source: "backend", text: "one\rchopin: FORGED" }],
				]
			) {
				let refused = await laptop.report(withLines(bad));
				expect({ status: refused.status, body: await refused.json() })
					.toMatchObject({ status: 400, body: { error: "invalid-request" } });
			}
			// A token the connector should have masked is masked again before the log.
			let lines = [
				{ source: "launcher", text: `{"error":{"message":"Configuration parse error at line 3"}}` },
				{ source: "backend", text: `Authorization: Bearer ${"b".repeat(24)} refused` },
			];
			expect(await (await laptop.report(withLines(lines))).json()).toEqual({ recorded: true });
			expect(JSON.stringify(await runtime.plannerStarting(channel.id))).not.toContain(
				"Configuration",
			);
			let logged = warned.mock.calls.map(call => call.join(" "))
				.filter(said => said.includes("what it last printed"));
			expect(logged).toEqual([
				`chopin: the Planner of document ${channel.id} on machine ${laptop.id} failed to start; `
				+ "what it last printed:\n"
				+ `  launcher: {"error":{"message":"Configuration parse error at line 3"}}\n`
				+ "  backend: Authorization: Bearer [redacted] refused",
			]);
		} finally {
			warned.mockRestore();
		}
	});

	it("goes when the connector says its backend stays up, or the machine stops being asked for the document", async () => {
		let { machine, visit, runtime, channel } = await dispatchServer();
		let headers: Record<string, string> = {};
		let laptop = await machine("laptop", { headers });
		await visit();
		await laptop.poll([]);
		// Its AI provider's quota, the person's to fix: it keeps its machine and says why.
		await laptop.report(failing(channel.id, 3, "quota"));
		expect((await runtime.plannerStarting(channel.id))?.failure?.attempts).toBe(3);
		// A launch that stays up: no failure to report any more.
		expect(await (await laptop.report({ document: channel.id })).json())
			.toEqual({ recorded: true });
		expect((await runtime.plannerStarting(channel.id))?.failure).toBeUndefined();

		// A failure of the laptop does not follow the document to the desk, once the laptop drains.
		await laptop.report(failing(channel.id, 2, "quota"));
		let desk = await machine("desk");
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await laptop.poll([channel.id])).toMatchObject({ planners: [] });
		await desk.poll([]);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "Chopin pool",
			machineId: desk.id,
			pool: true,
		});
	});

	it("is taken only from a machine Chopin asked to run the document's Planner, for its people to read", async () => {
		let { machine, visit, runtime, channel, send } = await dispatchServer();
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		let box = await machine("build-box");
		await visit();
		await laptop.poll([]);

		// Not asked: the line placed it on the laptop, so no other machine may.
		for (let other of [desk, box]) {
			let answer = await other.report(failing(channel.id, 4, "not for you"));
			expect(answer.status).toBe(200);
			expect(await answer.json()).toEqual({ recorded: false });
		}
		expect((await runtime.plannerStarting(channel.id))?.failure).toBeUndefined();

		// Nor anyone who is not a paired machine.
		let stranger = await send("/api/connector/planner/failure", {
			bearer: `chopin_m_${"x".repeat(43)}`,
			headers: CONNECTOR,
			body: failing(channel.id, 2),
		});
		expect(stranger.status).toBe(401);
		expect((await runtime.plannerStarting(channel.id))?.failure).toBeUndefined();
	});

	it("is told from the machine's own launches when its connector cannot say why, with what to update", async () => {
		let { machine, visit, runtime, channel } = await dispatchServer();
		// chopin 0.0.22 asks for a credential before each launch of its backend, as every release does,
		// and has no way to report that the backend exited before it attached.
		let laptop = await machine("laptop", { version: "0.0.22" });
		await visit();
		await laptop.poll([]);
		await laptop.credential();
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "Chopin pool",
			machineId: laptop.id,
			pool: true,
		});
		// The second credential means the first launch is over, and it never attached.
		await laptop.credential();
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "Chopin pool",
			machineId: laptop.id,
			pool: true,
			attempt: 2,
		});
		// The third: two launches in a row exited, as a connector that could say so would have told.
		await laptop.credential();
		let starting = (await runtime.plannerStarting(channel.id))!;
		expect(starting).toMatchObject({ attempt: 3, failure: { attempts: 2 } });
		expect(starting.failure!.reason).toBe(
			"It started and stopped again before it connected. It runs chopin 0.0.22, "
				+ "which can't say why: make its image again with the newest chopin",
		);
		expect(Date.parse(starting.failure!.at)).toBeGreaterThan(0);
		// The people of the document are told it as they are told a connector's own report.
		expect(starting.failure!.code).toBe("image-outdated");
		let refused = startingRefusal(starting.failure);
		expect(refused.reason).toBe("cant-start");
		expect(refused.message).toStartWith(
			"This session can't start: it started and stopped again before it connected.",
		);
	});

	it("never tells the document's people a line the backend printed, only its kind, whatever it echoes", async () => {
		let { machine, visit, runtime, channel, notices } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		await laptop.poll([]);
		let warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			for (let [shape, words] of Object.entries(providerWordsWithSecrets())) {
				// As a connector before 0.0.63 sends the line itself.
				await laptop.report(failing(channel.id, 2, words.slice(0, 2000)));
				let { failure } = (await runtime.plannerStarting(channel.id))!;
				expect({ shape, reason: failure!.reason }).toEqual({
					shape,
					reason: "Its AI provider refused the sign-in or key it was given (exit 1). The "
						+ "machine's log has the details",
				});
				let told = JSON.stringify(failure) + startingRefusal(failure).message;
				for (let secret of PROVIDER_SECRETS) {
					expect({ shape, leaked: told.includes(secret) }).toEqual({ shape, leaked: false });
				}
			}
			// A program it can't find says so, from the line or from how it ended. That is the
			// machine's to fix: its runner closes at once, and its Chat says why it moved.
			await laptop.report(failing(channel.id, 2, "bash: atomic-acp: command not found"));
			expect(notices.at(-1)).toEqual([
				channel.id,
				"This session stopped before it connected to its machine, so it moved to another "
				+ "one. Its program wasn't found (exit 1). The machine's log has the details.",
			]);
		} finally {
			warn.mockRestore();
		}
	});

	it("is told from the machine's own launches without asking a current connector to update", async () => {
		let { machine, visit, runtime, channel } = await dispatchServer();
		let laptop = await machine("laptop", { version: "0.0.26" });
		await visit();
		await laptop.poll([]);
		for (let launch = 0; launch < 3; launch++) await laptop.credential();
		let reason = (await runtime.plannerStarting(channel.id))!.failure!.reason;
		expect(reason).toBe("It started and stopped again before it connected");
		// What the connector itself reports is more than this, and is what is told instead.
		await laptop.report({
			document: channel.id,
			failure: { attempts: 3, how: "exit 2", reason: "rate-limited", at: Date.now() },
		});
		expect((await runtime.plannerStarting(channel.id))!.failure).toEqual({
			attempts: 3,
			reason:
				"Its AI provider's rate limit was reached (exit 2). The machine's log has the details",
			at: expect.any(String),
			code: "rate-limited",
		});
	});

	it("goes once the Planner attaches, and a launch that attached is not counted against the next", async () => {
		let { machine, visit, runtime, channel, server } = await dispatchServer();
		let laptop = await machine("laptop", { version: "0.0.22" });
		await visit();
		await laptop.poll([]);
		await laptop.credential();
		await laptop.credential();
		let link = await laptop.backend();
		await link.next("attached");
		// While attached its credentials are renewed and nothing is told.
		await laptop.credential();
		await laptop.credential();
		expect(await runtime.plannerStarting(channel.id)).toBeUndefined();
		link.send({ type: "detach" });
		for (let deadline = Date.now() + 4_000; server.attachments.holding(channel.id);) {
			if (Date.now() > deadline) throw new Error("the Planner was never released");
			await Bun.sleep(50);
		}
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "Chopin pool",
			machineId: laptop.id,
			pool: true,
		});
	});

	it("says a machine that was asked and has not answered is not answering, once it has had its time", async () => {
		let { machine, visit, runtime, channel, skew, announced } = await dispatchServer();
		let old = await machine("old-box", { version: "0.0.22" });
		await visit();
		await old.poll([]);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "Chopin pool",
			machineId: old.id,
			pool: true,
		});
		// Within its time, it is only connecting, and a sweep says nothing new.
		skew.ms += PLANNER_PATIENCE_MS - 1_000;
		announced.length = 0;
		await runtime.sweep();
		expect(announced).toEqual([]);
		expect((await runtime.plannerStarting(channel.id))?.failure).toBeUndefined();

		// Past it, the people of the document are told, and the sweep announces it once.
		skew.ms += 2_000;
		await runtime.sweep();
		await runtime.sweep();
		expect(announced).toEqual([channel.id]);
		let starting = (await runtime.plannerStarting(channel.id))!;
		expect(starting.failure).toEqual({
			attempts: 0,
			reason: "It hasn't answered yet. It runs chopin 0.0.22, which can't say why: "
				+ "make its image again with the newest chopin",
			at: expect.any(String),
			code: "image-outdated",
		});

		// One that started its backend and has none attached says so instead.
		await old.credential();
		expect((await runtime.plannerStarting(channel.id))!.failure).toMatchObject({
			attempts: 0,
			reason: expect.stringContaining("It started but hasn't connected yet."),
		});
	});

	it("runs its patience on time, not the wall clock: a step of the wall clock says nothing early", async () => {
		let { machine, visit, runtime, channel, skew, announced } = await dispatchServer();
		let old = await machine("old-box", { version: "0.0.22" });
		await visit();
		await old.poll([]);
		await runtime.plannerStarting(channel.id);
		// The wall clock jumps ten minutes on, five times its patience, with no time passing: it is
		// still only connecting.
		skew.wall = 5 * PLANNER_PATIENCE_MS;
		await runtime.sweep();
		expect((await runtime.plannerStarting(channel.id))?.failure).toBeUndefined();
		// Past its time, it is told as before.
		skew.ms += PLANNER_PATIENCE_MS + 1_000;
		announced.length = 0;
		await runtime.sweep();
		expect(announced).toContain(channel.id);
		expect((await runtime.plannerStarting(channel.id))?.failure?.code).toBe("image-outdated");
	});

	it("does not run its patience out for a machine that is not the one asked, or for one that attached", async () => {
		let { machine, visit, runtime, channel, skew } = await dispatchServer();
		let headers: Record<string, string> = {};
		let laptop = await machine("laptop", { headers });
		await visit();
		await laptop.poll([]);
		await runtime.plannerStarting(channel.id);
		skew.ms += PLANNER_PATIENCE_MS + 1_000;
		expect((await runtime.plannerStarting(channel.id))?.failure?.attempts).toBe(0);
		// The laptop drains, so the document moves to the desk: it has not waited at all yet.
		let desk = await machine("desk");
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		await laptop.poll([channel.id]);
		await desk.poll([]);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "Chopin pool",
			machineId: desk.id,
			pool: true,
		});
	});

	it("is what an @chopin request is told while the Planner cannot start, instead of to try again in a moment", () => {
		expect(startingRefusal()).toEqual({
			reason: "still-starting",
			message: "This session is still starting, so this message wasn't sent. Send it again in a "
				+ "moment.",
		});
		// How often it was tried is never said, whether it was or the machine has not answered.
		for (let attempts of [0, 2]) {
			expect(
				startingRefusal({
					attempts,
					reason: "Its program wasn't found (exit 127). The machine's log has the details",
					at: "2026-11-04T02:00:00.000Z",
					code: "not-found",
				}),
			).toEqual({
				reason: "cant-start",
				message: "This session can't start: its program wasn't found (exit 127). The machine's "
					+ "log has the details, so this message wasn't sent. Send it again to try once more.",
			});
		}
		// A message clears a stall, so sending again tries again.
		expect(
			startingRefusal({
				attempts: 2,
				reason: "It didn't start on 2 machines in a row",
				at: "2026-11-04T02:00:00.000Z",
				code: "start-stalled",
			}),
		).toEqual({
			reason: "start-stalled",
			message: "This session didn't start on 2 machines in a row, so this message wasn't sent. "
				+ "Send it again to try once more.",
		});
		// Held back by the pool's start breaker, sending again changes nothing: it says to wait.
		expect(
			startingRefusal({
				attempts: 3,
				reason: "Several sessions in a row failed to start",
				at: "2026-11-04T02:00:00.000Z",
				code: "pool-start-paused",
			}),
		).toEqual({
			reason: "pool-start-paused",
			message: "Chopin paused new sessions after several in a row failed to start, so this "
				+ "message wasn't sent. Send it again once this session is running.",
		});
		expect(startingRefusal(undefined, 2)).toEqual({
			reason: "waiting",
			message: "This session is waiting for a machine, 2nd in line, so this message wasn't sent. "
				+ "Send it again once it's running.",
		});
		expect(notAttachedRefusal("u", "r", true)).toEqual({
			reason: "no-machine",
			message: "No machine for this session yet, so this message wasn't sent. Ask whoever runs "
				+ "this Chopin server to add runners.",
		});
		expect(notAttachedRefusal("u", "r")).toMatchObject({ reason: "no-client" });
	});

	it("keeps what is told short and plain", async () => {
		let { machine, visit, runtime, channel } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		await laptop.poll([]);
		// Each a failure the person fixes (their AI account), so the machine keeps it and says why.
		await laptop.report(
			failing(channel.id, 2, `\u001b[31m401 Unauthorized ${"x".repeat(1_500)}\u0007\r\nend`),
		);
		let reason = (await runtime.plannerStarting(channel.id))!.failure!.reason;
		expect(reason).toBe(
			"Its AI provider refused the sign-in or key it was given (exit 1). The machine's log has "
				+ "the details",
		);
		// It says how it ended, as a signal too.
		await laptop.report({
			document: channel.id,
			failure: { attempts: 2, how: "signal SIGKILL", reason: "quota", at: Date.now() },
		});
		expect((await runtime.plannerStarting(channel.id))!.failure).toEqual({
			attempts: 2,
			reason: "Its AI provider's quota or usage limit was reached (signal SIGKILL). The "
				+ "machine's log has the details",
			at: expect.any(String),
			code: "quota",
		});
		// How it ended is told only as an exit code or a signal.
		await laptop.report({
			document: channel.id,
			failure: {
				attempts: 2,
				how: "exit 1: Bearer gho_secretvalue1234567890",
				reason: "quota",
				at: Date.now(),
			},
		});
		expect((await runtime.plannerStarting(channel.id))!.failure!.reason)
			.toBe(
				"Its AI provider's quota or usage limit was reached. The machine's log has the details",
			);
		// Malformed ones are refused.
		for (
			let body of [{ document: channel.id, failure: { attempts: 0, how: "x", at: 1 } }, {
				failure: {},
			}]
		) {
			expect((await laptop.report(body)).status).toBe(400);
		}
	});
});

describe("a document's Planner on the machine the line placed it on", () => {
	it("holds the poll of a machine that names the Planner it's assigned as held, stopped for good there, as it holds one that names it running", async () => {
		let { machine, visit, channel, url } = await dispatchServer();
		let laptop = await machine("laptop");
		// The connection's answer says this Chopin takes `held`, which an older one refuses.
		expect(laptop.registered().takesHeld).toBe(true);
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		// Stopped for good there and still assigned: named as held, the poll waits.
		expect(await laptop.poll([], 300, undefined, [channel.id])).toEqual({ waiting: true });
		// Left out of both, it's answered at once with what Chopin assigns.
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
	});

	it("stops the Planner on a draining machine and waits for another request", async () => {
		let { machine, visit, choice, channel, server, url, runtime } = await dispatchServer();
		let headers: Record<string, string> = {};
		let laptop = await machine("laptop", { headers });
		let desk = await machine("desk");
		// Nobody uses the document: no machine runs its Planner.
		expect(await laptop.poll([])).toEqual({ waiting: true });

		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let onPool = { machine: null, label: "Chopin pool", pool: true };
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: "Chopin pool", ...onPool });
		// Nothing changed for a connector already running it, or for the machine it isn't on.
		expect(await laptop.poll([channel.id])).toEqual({ waiting: true });
		expect(await desk.poll([])).toEqual({ waiting: true });

		let first = await laptop.backend();
		await first.next("attached");
		expect((await choice("member")).planner)
			.toEqual({ state: "attached", login: "member", ...onPool });

		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await laptop.poll([channel.id])).toMatchObject({ kind: "planners", planners: [] });
		expect(await desk.poll([])).toEqual({ waiting: true });
		await runtime.plannerAsked(channel.id, "chat-send", "U_member");
		expect(await desk.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await first.next("refused")).toMatchObject({ code: "access-revoked" });
		expect((await first.closed).code).toBe(LINK_CLOSE.forbidden);
		let second = await desk.backend();
		await second.next("attached");
		expect(server.attachments.holder(channel.id)).toBe("member");
	});

	it("tells a machine running a deleted document's Planner who deleted it, and then to forget its disk", async () => {
		let { machine, visit, channel, server, storage, runtime, send, url } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let link = await laptop.backend();
		await link.next("attached");
		let kept = async () =>
			(await send("/api/connector/planner/kept", {
				bearer: laptop.token,
				headers: CONNECTOR,
				body: { documents: [{ id: channel.id }] },
			})).json();
		expect(await kept()).toEqual({ forget: [], reset: [] });

		// As main.ts deletes it: its Planner's link ends, every row goes, then machines hear.
		await server.attachments.documentEnded(channel.id);
		expect(await link.next("refused")).toMatchObject({ code: "document-archived" });
		let deleted = await storage.channels.delete({
			id: channel.id,
			lease: await testLease(storage),
		});
		runtime.documentsDeleted(deleted, "ana");
		expect(await laptop.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: {
				[channel.id]: "ana deleted this document, so laptop stopped running its Planner.",
			},
		});
		// Once its Planner has exited, the connector asks, and is told its disk may go.
		expect(await kept()).toEqual({ forget: [channel.id], reset: [] });
		expect(await laptop.poll([])).toEqual({ waiting: true });
	});

	it("tells the machine a renamed document's current address, once", async () => {
		let { machine, visit, channel, storage } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		let told = await laptop.poll([]);
		expect(told.planners[0].url).toEndWith(`/${channel.slug}`);
		let renamed = await storage.channels.rename({
			id: channel.id,
			title: "Renamed document",
			now: new Date(),
		});
		expect(renamed.channel.slug).not.toBe(channel.slug);
		// The same document, so a connector running it hears only its new address.
		expect(await laptop.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [{
				id: channel.id,
				url: expect.stringMatching(new RegExp(`/${renamed.channel.slug}$`)),
			}],
		});
		expect(await laptop.poll([channel.id])).toEqual({ waiting: true });
	});

	it("tells a machine why it stopped running a Planner even after its backend left by itself", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, url } = dispatch;
		let headers: Record<string, string> = {};
		let laptop = await machine("laptop", { headers });
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		// The laptop drains, and its idle Planner moves; its backend exits before the answer lands, so
		// its next poll already leaves the document out.
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		await desk.poll([]);
		// It gives up on the poll that would have told it: that answer never lands, so the next tells it.
		givesUpNextPoll(dispatch.machines);
		await laptop.poll([], 20);
		expect(await laptop.poll([], 300)).toEqual({
			kind: "planners",
			planners: [],
			stopped: {
				[channel.id]:
					"Chopin moved this session off its machine. Its next reply starts on another one.",
			},
			yielded: [channel.id],
		});
		// Told once.
		expect(await laptop.poll([], 50)).toEqual({ waiting: true });
	});

	it("keeps why a machine's Planner stopped for its new token when its old one was replaced as a poll answered", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, storage, runtime, send, url } = dispatch;
		let laptop = await machine("laptop");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let deleted = await storage.channels.delete({
			id: channel.id,
			lease: await testLease(storage),
		});
		runtime.documentsDeleted(deleted, "ana");
		// Another server process, a minute on, replaces the laptop's token as this one's poll goes on.
		let elsewhere = new Machines(storage, () => new Date(Date.now() + 60_000), {
			key: new Uint8Array(32).fill(7),
		});
		let issued = await elsewhere.issueToken(await elsewhere.current(laptop.id));
		if (!("token" in issued)) throw new Error("no new token");
		let current = dispatch.machines.current.bind(dispatch.machines);
		dispatch.machines.current = async (id: string) => {
			dispatch.machines.current = current;
			let found = await current(id);
			await elsewhere.authenticate(issued.token);
			return found;
		};
		expect(await laptop.poll([channel.id])).toEqual({
			error: "connection-unavailable: connection-unavailable",
		});
		// The connector registers again with the token it has now, and is told then.
		let opened = await send("/api/connector/connections", {
			bearer: issued.token,
			body: { label: "score", checkouts: [] },
			headers: {
				...CONNECTOR,
				[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8",
				[CONNECTOR_PLANNER_COMMAND_HEADER]: "1",
			},
		});
		expect(opened.status).toBe(200);
		let response = await send("/connector/mcp", {
			bearer: (await opened.json()).token,
			headers: CONNECTOR,
			body: {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "wait_for_work", arguments: { planners: [channel.id] } },
			},
		}, AbortSignal.timeout(300));
		// The limits of its size, which every answer to a pool machine carries, are set aside.
		let { resources: _resources, ...answered } = JSON.parse(
			(await response.json()).result.content[0].text,
		);
		expect(answered).toEqual({
			kind: "planners",
			planners: [],
			stopped: {
				[channel.id]: "ana deleted this document, so laptop stopped running its Planner.",
			},
		});
	});

	it("refuses a credential past its 15 minutes, and one never issued, saying to read the renewed one", async () => {
		let { machine, visit, server, channel, url } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let credential = await laptop.credential();
		// Storage judges a credential on its own clock, past the credential's 15 minutes now.
		setSystemTime(new Date(Date.now() + PLANNER_CREDENTIAL_MS + 1_000));
		try {
			for (let token of [credential, `chopin_p_${"z".repeat(43)}`]) {
				let refused = await upgradeRequest(server.url, { authorization: `Bearer ${token}` });
				expect(refused.status).toBe(401);
				expect(await refused.text()).toBe(PLANNER_CREDENTIAL_REFUSED);
			}
		} finally {
			setSystemTime();
		}
		expect(server.attachments.attached(channel.id)).toBe(false);
	});

	it("withdraws a machine's credential once it is no longer asked, so it never attaches later", async () => {
		let { machine, visit, open, runtime, channel, server, url, skew } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		// The laptop's backend has its credential, and has yet to attach when nobody uses the
		// document any more.
		let credential = await laptop.credential();
		open.delete(channel.id);
		skew.ms += POOL_RUNNER_RELEASE_MS.windows + 1_000;
		await runtime.sweep();
		expect(await laptop.poll([channel.id])).toMatchObject({ kind: "planners", planners: [] });
		expect(await upgrade(server.url, credential)).toBe(401);
		expect(server.attachments.attached(channel.id)).toBe(false);
	});

	it("asks a machine for the Planner of a document in any repository, and says which in its credential", async () => {
		let { machine, visit, send, storage, url } = await dispatchServer();
		let notes = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_notes",
			repositoryOwner: "octo-org",
			repositoryName: "notes",
			title: "Notes document",
			createdBy: "U_member",
			now: new Date(),
		});
		let laptop = await machine("laptop");
		await visit(notes.id);
		expect(await laptop.poll([])).toEqual({ kind: "planners", planners: [{ id: notes.id, url }] });
		// Its credential says which repository's checkout the Planner runs in.
		let issued = await send("/api/connector/planner", {
			bearer: laptop.token,
			headers: CONNECTOR,
			body: { document: notes.id },
		});
		expect(issued.status).toBe(200);
		expect((await issued.json()).document).toMatchObject({
			id: notes.id,
			repository: "octo-org/notes",
		});
	});

	it("never asks a machine without a Planner command", async () => {
		let { machine, visit, choice } = await dispatchServer();
		let plain = await machine("plain", { plannerCommand: false });
		await visit();
		expect(await plain.poll([])).toEqual({ waiting: true });
		expect((await choice("member")).planner.state).not.toBe("starting");
	});

	it("says in each Planner credential when a writer last reset the Planner, so its disk from before goes", async () => {
		let { machine, send, channel, storage, visit } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		await laptop.poll([]);
		let asked = async () =>
			(await send("/api/connector/planner", {
				bearer: laptop.token,
				headers: CONNECTOR,
				body: { document: channel.id },
			})).json();
		expect((await asked()).reset).toBeUndefined();
		let at = new Date("2026-03-04T05:06:07.008Z");
		await storage.channels.markPlannerReset(channel.id, at);
		expect((await asked()).reset).toBe(at.getTime());
	});

	it("issues no Planner credential to a connector that would run its backend outside a microVM", async () => {
		let dispatch = await dispatchServer();
		let { send, channel } = dispatch;
		let laptop = await dispatch.machine("laptop");
		await dispatch.visit();
		await laptop.poll([]);
		let issue = spyOn(dispatch.planners, "issue");
		let ask = (headers: Record<string, string>) =>
			send("/api/connector/planner", {
				bearer: laptop.token,
				headers,
				body: { document: channel.id },
			});
		// chopin 0.0.30, from before microVMs, is told what its image needs, whatever it says of its agents.
		let older = await ask({
			...CONNECTOR,
			[CONNECTOR_VERSION_HEADER]: "0.0.30",
			[CONNECTOR_PROTOCOL_HEADER]: "7",
		});
		expect(older.status).toBe(409);
		let told = await older.json();
		expect(told.error).toBe(CONNECTOR_UPDATE_REQUIRED);
		expect(told.message).toStartWith("chopin 0.0.30 runs agents outside a sandbox of their own");
		let olderWindows = await ask({
			[CONNECTOR_VERSION_HEADER]: "0.0.30",
			[CONNECTOR_PROTOCOL_HEADER]: "7",
			...WINDOWS_SESSIONS,
		});
		expect(olderWindows.status).toBe(409);
		expect((await olderWindows.json()).error).toBe(CONNECTOR_UPDATE_REQUIRED);
		// A current one that doesn't say its agents run in microVMs is refused.
		let unsaid = await ask({
			[CONNECTOR_VERSION_HEADER]: "dev",
			[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
		});
		expect(unsaid.status).toBe(409);
		expect((await unsaid.json()).error).toBe("microvm-required");
		expect(issue).not.toHaveBeenCalled();
		expect((await ask(CONNECTOR)).status).toBe(200);
		expect(issue).toHaveBeenCalledTimes(1);
		// A current Windows connector runs each agent apart too, in a session of its own.
		let windows = await ask({
			[CONNECTOR_VERSION_HEADER]: "dev",
			[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
			...WINDOWS_SESSIONS,
		});
		expect(windows.status).toBe(200);
		expect(issue).toHaveBeenCalledTimes(2);
	});

	it("stops the Planner when its machine is lost or an operator revokes it", async () => {
		let { machine, visit, channel, server, send, runtime } = await dispatchServer({
			operators: ["member"],
		});
		let laptop = await machine("laptop");
		await visit();
		expect((await laptop.poll([])).planners).toHaveLength(1);
		let link = await laptop.backend();
		await link.next("attached");
		await laptop.lose();
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(server.attachments.attached(channel.id)).toBe(false);

		let desk = await machine("desk");
		await runtime.plannerAsked(channel.id, "chat-send", "U_member");
		expect((await desk.poll([])).planners).toHaveLength(1);
		link = await desk.backend();
		await link.next("attached");
		let revoked = await send(`/api/pool/machines/${desk.id}/revoke`, {
			login: "member",
			body: {},
		});
		expect(revoked.status).toBe(200);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
	});
});

describe("a document's Planner, placed by the line", () => {
	it("runs on the first machine that takes it from the line, once someone uses the document", async () => {
		let { machine, visit, choice, channel, runtime, url } = await dispatchServer();
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		// Nobody has opened it yet, so no machine runs its Planner.
		expect(await desk.poll([])).toEqual({ waiting: true });
		expect(await runtime.plannerStarting(channel.id)).toBeUndefined();

		await visit();
		expect(await desk.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await laptop.poll([])).toEqual({ waiting: true });
		let onPool = { machine: null, label: "Chopin pool", pool: true };
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: "Chopin pool", ...onPool });
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "Chopin pool",
			machineId: desk.id,
			pool: true,
		});

		let link = await desk.backend();
		await link.next("attached");
		expect((await choice("member")).planner)
			.toEqual({ state: "attached", login: "member", ...onPool });
		expect(await runtime.plannerStarting(channel.id)).toBeUndefined();
	});

	it("after a restart, starts a Planner nowhere else until the machine that ran it keeps it or its copy has ended", async () => {
		let { machine, visit, channel, url, restart, skew, storage } = await dispatchServer();
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		// Its backend holds a live credential there.
		await laptop.credential();
		// The server starts again; the desk connects and polls first.
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// The laptop comes back: it keeps it.
		await laptop.reconnect();
		expect(await laptop.poll([], 300)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// Again, and this time it never comes back: once its time is up, its copy there is ended (its
		// credential goes), and only then does the desk start it.
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		skew.ms += POOL_RECOVERY_MS + 1_000;
		expect(await desk.poll([], 300)).toMatchObject({ planners: [{ id: channel.id, url }] });
		expect(
			await storage.plannerCredentials.forDocument(
				laptop.id,
				channel.id,
				new Date(Date.now() + skew.ms),
			),
		).toEqual([]);
	});

	it("after a restart, waits its full time for the machine that ran it even when storage's clock runs behind this process's", async () => {
		let { machine, visit, channel, url, restart, skew, storage } = await dispatchServer();
		// Storage's clock, the database's, ten minutes behind this process's: Planner credentials are
		// stamped by it, while the wait for a machine to come back is this process's own.
		(storage as { now?: () => Promise<Date> }).now = async () =>
			new Date(Date.now() + skew.ms - 10 * 60_000);
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		await laptop.credential();
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// The laptop comes back within the wait: it keeps it, its copy there never ended, and the desk
		// starts nothing.
		skew.ms += POOL_RECOVERY_MS - 10_000;
		await laptop.reconnect();
		expect(await laptop.poll([], 300)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		expect(
			await storage.plannerCredentials.forDocument(
				laptop.id,
				channel.id,
				await (storage as { now?: () => Promise<Date> }).now!(),
			),
		)
			.toHaveLength(1);
	});

	it("after a restart, waits no longer than its time for a machine that never comes back even when storage's clock runs ahead of this process's", async () => {
		let { machine, visit, channel, url, restart, skew, storage } = await dispatchServer();
		let storedNow = () => new Date(Date.now() + skew.ms + 10 * 60_000);
		(storage as { now?: () => Promise<Date> }).now = async () => storedNow();
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		// A restored Planner credential whose machine holds no runner lease in storage for this
		// document: the runner sweep cannot end it, so only claimPool's own recovery wait applies.
		let issuedAt = new Date(storedNow().getTime() - 1_000);
		expect(
			await storage.plannerCredentials.put({
				digest: crypto.getRandomValues(new Uint8Array(32)),
				machineId: laptop.id,
				channelId: channel.id,
				requester: "U_member",
				createdAt: issuedAt,
				expiresAt: new Date(issuedAt.getTime() + PLANNER_CREDENTIAL_MS),
			}),
		).toBe(true);
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// Still within its wait by this process's clock: the desk keeps waiting.
		skew.ms += POOL_RECOVERY_MS - 10_000;
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// Its time is up by this process's clock: its copy there is ended, and the desk starts it.
		skew.ms += 11_000;
		expect(await desk.poll([], 300)).toMatchObject({ planners: [{ id: channel.id, url }] });
		expect(
			await storage.plannerCredentials.forDocument(laptop.id, channel.id, storedNow()),
		)
			.toEqual([]);
	});

	it("after a restart, ends the copy on a machine that came back only after its time even when storage's clock runs ahead of this process's", async () => {
		let { machine, visit, channel, restart, skew, storage } = await dispatchServer();
		let storedNow = () => new Date(Date.now() + skew.ms + 10 * 60_000);
		(storage as { now?: () => Promise<Date> }).now = async () => storedNow();
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		let issuedAt = new Date(storedNow().getTime() - 1_000);
		expect(
			await storage.plannerCredentials.put({
				digest: crypto.getRandomValues(new Uint8Array(32)),
				machineId: laptop.id,
				channelId: channel.id,
				requester: "U_member",
				createdAt: issuedAt,
				expiresAt: new Date(issuedAt.getTime() + PLANNER_CREDENTIAL_MS),
			}),
		).toBe(true);
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// Past its wait by this process's clock (though still minutes early by storage's), the laptop
		// comes back: its copy is ended rather than adopted.
		skew.ms += POOL_RECOVERY_MS + 1_000;
		await laptop.reconnect();
		await laptop.poll([channel.id], 300);
		expect(await copyEnded(storage, laptop.id, channel.id)).toEqual([]);
	});

	it("after a restart, a recovered Planner whose machine never comes back keeps its place in line even when storage's clock runs ahead of this process's", async () => {
		let { machine, visit, channel, url, restart, skew, storage } = await dispatchServer();
		let storedNow = () => new Date(Date.now() + skew.ms + 10 * 60_000);
		(storage as { now?: () => Promise<Date> }).now = async () => storedNow();
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		let issuedAt = new Date(storedNow().getTime() - 1_000);
		expect(
			await storage.plannerCredentials.put({
				digest: crypto.getRandomValues(new Uint8Array(32)),
				machineId: laptop.id,
				channelId: channel.id,
				requester: "U_member",
				createdAt: issuedAt,
				expiresAt: new Date(issuedAt.getTime() + PLANNER_CREDENTIAL_MS),
			}),
		).toBe(true);
		let later = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: channel.repositoryId,
			repositoryOwner: channel.repositoryOwner,
			repositoryName: channel.repositoryName,
			title: "Later document",
			createdBy: "U_member",
			now: new Date(),
		});
		await restart();
		await desk.reconnect();
		await visit();
		// Confirm recovery ran at restart time, then disconnect the spare before another document asks.
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		await desk.disconnect();
		skew.ms += 10_000;
		await visit(later.id);
		// Past the recovery wait, one machine comes back: the recovered Planner kept its earlier place
		// in line (stamped on this process's clock, not storage's future clock) and goes first.
		skew.ms += POOL_RECOVERY_MS;
		await desk.reconnect();
		expect(await desk.poll([], 300)).toMatchObject({ planners: [{ id: channel.id, url }] });
		expect(
			await storage.plannerCredentials.forDocument(laptop.id, channel.id, storedNow()),
		)
			.toEqual([]);
	});

	it("after a restart, finds a Planner credential issued a moment before it started, in the millisecond storage's clock still reads", async () => {
		let { machine, visit, channel, url, restart, skew, storage } = await dispatchServer();
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		await laptop.credential();
		let [issued] = await storage.plannerCredentials.forDocument(laptop.id, channel.id, new Date());
		let stamped = issued!.expiresAt.getTime() - PLANNER_CREDENTIAL_MS;
		// The next process starts a part of a millisecond after the credential was issued, and the pool
		// first looks half a millisecond later, while storage's clock, which reads whole milliseconds,
		// still reads the one the credential was stamped in.
		let monotonic = 1_000;
		let elapsed = spyOn(performance, "now").mockImplementation(() => monotonic);
		let stored = storage as { now?: () => Promise<Date> };
		stored.now = async () => new Date(stamped);
		try {
			await restart();
			monotonic += 0.5;
			await desk.reconnect();
			await visit();
			// The laptop's Planner is the earlier process's: within its time, the desk starts nothing.
			expect(await desk.poll([], 50)).toEqual({ waiting: true });
		} finally {
			elapsed.mockRestore();
			stored.now = async () => new Date();
		}
		// It comes back only after its time, still running it: its copy there is ended first.
		skew.ms += POOL_RECOVERY_MS + 1_000;
		await laptop.reconnect();
		await laptop.poll([channel.id], 300);
		expect(await copyEnded(storage, laptop.id, channel.id)).toEqual([]);
	});

	it("after a restart, ends the copy on a machine that came back only after its time, even when the pool first hears of it then", async () => {
		let { machine, visit, channel, url, restart, skew, storage } = await dispatchServer();
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		await laptop.credential();
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// Nothing asks the pool again until the laptop is back, only after its time ran out: it may
		// have run on unheard meanwhile, so its copy there ends first, as if it hadn't come back.
		skew.ms += POOL_RECOVERY_MS + 1_000;
		await laptop.reconnect();
		await laptop.poll([channel.id], 300);
		expect(await copyEnded(storage, laptop.id, channel.id)).toEqual([]);
	});

	it("after a restart, adopts on a machine that came back within its time even when the pool first hears of it after the time", async () => {
		let { machine, visit, channel, url, restart, skew, storage } = await dispatchServer();
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		await laptop.credential();
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// The laptop is back within the wait, and the pool next looks only after it: it keeps it.
		skew.ms += POOL_RECOVERY_MS - 10_000;
		await laptop.reconnect();
		skew.ms += 20_000;
		// It still runs it there: nothing changes for it.
		expect(await laptop.poll([channel.id], 300)).toEqual({ waiting: true });
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		expect(
			await storage.plannerCredentials.forDocument(laptop.id, channel.id, new Date()),
		).toHaveLength(1);
	});

	it("after a restart, counts a machine back at the very end of its time as late, and ends its copy there", async () => {
		let { machine, visit, channel, url, restart, skew, storage } = await dispatchServer();
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		await laptop.credential();
		await restart();
		// The server's clock stands still from here, so the laptop is back exactly as its wait ends;
		// storage's keeps going, as the database's does, so what it issued is read as before.
		(storage as { now?: () => Promise<Date> }).now = async () => new Date();
		skew.at = Date.now();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		skew.ms += POOL_RECOVERY_MS;
		await laptop.reconnect();
		await laptop.poll([channel.id], 300);
		expect(await copyEnded(storage, laptop.id, channel.id)).toEqual([]);
	});

	it("after a restart, ends the copy on a machine back within its time that left and came back only after it", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, url, restart, skew, storage } = dispatch;
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		await laptop.credential();
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// Back within its time, it leaves again before the pool looks, and is back only after its time:
		// what it ran was unheard across the end of the wait, so its copy there ends first.
		skew.ms += POOL_RECOVERY_MS - 10_000;
		await laptop.reconnect();
		await laptop.disconnect();
		// Its connection gone before it comes back.
		for (
			let tries = 0;
			dispatch.runtime.connections.machine(laptop.id).length && tries < 100;
			tries++
		) {
			await Bun.sleep(10);
		}
		expect(dispatch.runtime.connections.machine(laptop.id)).toEqual([]);
		skew.ms += 20_000;
		await laptop.reconnect();
		await laptop.poll([channel.id], 300);
		expect(await copyEnded(storage, laptop.id, channel.id)).toEqual([]);
	});

	it("after a restart, counts no connection refused as it opened as the machine's return, and ends its copy on a later one after its time", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, url, restart, skew, storage } = dispatch;
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		await laptop.credential();
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// Within its time, a connection whose token was replaced as it opened is refused: the machine
		// wasn't back then.
		skew.ms += POOL_RECOVERY_MS - 10_000;
		// Storage no longer knows the token it opened with: the token was replaced meanwhile. Only the
		// laptop's check is answered so, whatever else asks meanwhile.
		let current = dispatch.machines.current.bind(dispatch.machines);
		let refused = false;
		spyOn(dispatch.machines, "current").mockImplementation(async id => {
			if (id !== laptop.id || refused) return current(id);
			refused = true;
			return undefined as unknown as Awaited<ReturnType<typeof current>>;
		});
		await expect(laptop.reconnect()).rejects.toThrow();
		skew.ms += 20_000;
		await laptop.reconnect();
		await laptop.poll([channel.id], 300);
		expect(await copyEnded(storage, laptop.id, channel.id)).toEqual([]);
	});

	it("after a restart, counts a connection still being accepted as no return yet, not a late one", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, url, restart, skew, storage } = dispatch;
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		await laptop.credential();
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// Within its time the laptop's connection opens, and while it is still being accepted the pool
		// looks: the laptop isn't back yet, nor late, so nothing of its Planner ends.
		skew.ms += POOL_RECOVERY_MS - 10_000;
		let checking = Promise.withResolvers<void>();
		let accepted = Promise.withResolvers<void>();
		let current = dispatch.machines.current.bind(dispatch.machines);
		let held = false;
		spyOn(dispatch.machines, "current").mockImplementation(async id => {
			if (id === laptop.id && !held) {
				held = true;
				checking.resolve();
				await accepted.promise;
			}
			return current(id);
		});
		let reconnecting = laptop.reconnect();
		await checking.promise;
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		accepted.resolve();
		await reconnecting;
		expect(await laptop.poll([channel.id], 300)).toEqual({ waiting: true });
		expect(await storage.plannerCredentials.forDocument(laptop.id, channel.id, new Date()))
			.toHaveLength(1);
	});

	it("after a restart, a connection still being accepted borrows nothing from an accepted one that ended, and the copy ends once its time is up", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, url, restart, skew, storage } = dispatch;
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		await laptop.credential();
		// Only the Planner's link says where it ran: storage keeps no runner lease for it.
		let pool = storage.machines.pool.bind(storage.machines);
		spyOn(storage.machines, "pool").mockImplementation(async () =>
			(await pool()).map(({ lease: _lease, ...machine }) => machine)
		);
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// Back within its time, the laptop opens a second connection; while that one is being
		// accepted, the first ends.
		skew.ms += POOL_RECOVERY_MS - 10_000;
		await laptop.reconnect();
		let first = dispatch.runtime.connections.machine(laptop.id)[0]!;
		let checking = Promise.withResolvers<void>();
		let accepted = Promise.withResolvers<void>();
		let current = dispatch.machines.current.bind(dispatch.machines);
		let held = false;
		spyOn(dispatch.machines, "current").mockImplementation(async id => {
			if (id === laptop.id && !held) {
				held = true;
				checking.resolve();
				await accepted.promise;
			}
			return current(id);
		});
		let reconnecting = laptop.reconnect();
		await checking.promise;
		await dispatch.runtime.connections.revoke(first.id);
		// Past its time, with no accepted connection since the first ended, its copy there ends.
		skew.ms += 20_000;
		await desk.poll([], 300);
		expect(await copyEnded(storage, laptop.id, channel.id)).toEqual([]);
		accepted.resolve();
		await reconnecting;
	});

	it("after a restart, counts no connection that failed after its token check as the machine's return, and ends the copy once its time is up", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, url, restart, skew, storage } = dispatch;
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		await laptop.credential();
		// Only the Planner's link says where it ran: storage keeps no runner lease for it.
		let pool = storage.machines.pool.bind(storage.machines);
		spyOn(storage.machines, "pool").mockImplementation(async () =>
			(await pool()).map(({ lease: _lease, ...machine }) => machine)
		);
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// Within its time, the laptop's connection passes its token check and then fails, the
		// machine's last-seen time not written: the connector gets no token, so it isn't back.
		skew.ms += POOL_RECOVERY_MS - 10_000;
		let seen = dispatch.machines.seen.bind(dispatch.machines);
		let failed = false;
		spyOn(dispatch.machines, "seen").mockImplementation(async value => {
			if (value.id !== laptop.id || failed) return seen(value);
			failed = true;
			throw new Error("storage didn't answer");
		});
		await expect(laptop.reconnect()).rejects.toThrow();
		expect(await storage.plannerCredentials.forDocument(laptop.id, channel.id, new Date()))
			.toHaveLength(1);
		skew.ms += 20_000;
		await desk.poll([], 300);
		expect(await copyEnded(storage, laptop.id, channel.id)).toEqual([]);
	});

	it("after a restart, counts no connection refused as its answer goes out as the machine's return, and ends the copy once its time is up", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, url, restart, skew, storage } = dispatch;
		let laptop = await machine("laptop");
		let desk = await machine("desk");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		await laptop.credential();
		// Only the Planner's link says where it ran: storage keeps no runner lease for it.
		let pool = storage.machines.pool.bind(storage.machines);
		spyOn(storage.machines, "pool").mockImplementation(async () =>
			(await pool()).map(({ lease: _lease, ...machine }) => machine)
		);
		await restart();
		await desk.reconnect();
		await visit();
		expect(await desk.poll([], 50)).toEqual({ waiting: true });
		// Within its time, the laptop's connection passes the route's own token check, and its
		// token is found replaced as the answer goes out: the connector gets no token.
		skew.ms += POOL_RECOVERY_MS - 10_000;
		let current = dispatch.machines.current.bind(dispatch.machines);
		let checks = 0;
		spyOn(dispatch.machines, "current").mockImplementation(async id =>
			id === laptop.id && ++checks === 2
				? undefined as unknown as Awaited<ReturnType<typeof current>>
				: current(id)
		);
		await expect(laptop.reconnect()).rejects.toThrow();
		expect(checks).toBe(2);
		expect(await storage.plannerCredentials.forDocument(laptop.id, channel.id, new Date()))
			.toHaveLength(1);
		skew.ms += 20_000;
		await desk.poll([], 300);
		expect(await copyEnded(storage, laptop.id, channel.id)).toEqual([]);
	});

	it("runs nowhere while no machine can run Planners", async () => {
		let { machine, visit, choice, channel, runtime } = await dispatchServer();
		let plain = await machine("plain", { plannerCommand: false });
		let rivals = await machine("rival-box", { plannerCommand: false });
		await visit();
		expect(await plain.poll([])).toEqual({ waiting: true });
		expect(await rivals.poll([])).toEqual({ waiting: true });
		expect((await choice("member")).planner.state).not.toBe("starting");
		expect((await runtime.plannerStarting(channel.id))?.machineId).not.toBe(plain.id);
	});

	it("doesn't replace a reader's lost runner until someone sends a message", async () => {
		let { machine, visit, choice, channel, server, url, runtime } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let first = await laptop.backend();
		await first.next("attached");

		// Other machines connect: the Planner stays where it is.
		let desk = await machine("desk");
		let tower = await machine("tower");
		expect(await desk.poll([])).toEqual({ waiting: true });
		expect(await tower.poll([])).toEqual({ waiting: true });
		expect(await laptop.poll([channel.id])).toEqual({ waiting: true });
		expect(server.attachments.holding(channel.id)?.machineId).toBe(laptop.id);

		await laptop.lose();
		expect(await first.next("refused")).toMatchObject({ code: "access-revoked" });
		await runtime.plannerSeen(channel.id);
		expect(await desk.poll([])).toEqual({ waiting: true });
		expect(await tower.poll([])).toEqual({ waiting: true });
		await runtime.plannerAsked(channel.id, "chat-send", "U_member");
		expect(await desk.poll([], 1_000)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(await tower.poll([])).toEqual({ waiting: true });
		let second = await desk.backend();
		await second.next("attached");
		expect((await choice("member")).planner)
			.toEqual({
				state: "attached",
				login: "member",
				machine: null,
				label: "Chopin pool",
				pool: true,
			});
	});

	/**
	 * A Planner on a pool machine, attached and running a session, on a document nobody has open. Its
	 * client says whether each turn's files are saved (`portable-idle`).
	 */
	async function unwatched() {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, server, runtime, open } = dispatch;
		let laptop = await machine("laptop");
		await visit();
		await laptop.poll([]);
		let link = await laptop.backend(AGENT_FEATURES.portableIdle);
		await link.next("attached");
		let room = await hostInputRoom();
		cleanups.push(room.close);
		let planner: RemotePlanner = {
			channelId: channel.id,
			isolated: false,
			humanInput: report => createHumanInput(room.room, report),
		};
		let started = link.next("start").then(start => {
			link.send({ type: "started", session: start.session });
		});
		let session = await server.links.at(-1)!.startSession("planner-session", planner);
		cleanups.push(() => session.doDestroy?.());
		await started;
		open.delete(channel.id);
		await runtime.sweep();
		/** Lets `ms` go by on the server's clock with nobody viewing, and whether it still runs. */
		let idle = async (ms: number) => {
			dispatch.skew.ms += ms;
			await runtime.sweep();
			let answer = await laptop.poll([channel.id]);
			return "waiting" in answer;
		};
		return { ...dispatch, laptop, link, room, session, idle };
	}

	it("keeps the Planner while it waits on a question, and stops it once that has been answered for a while", async () => {
		let { link, room, session, idle } = await unwatched();
		let turn = session.doPromptTurn({ prompt: "ship it", skills: [], tools: [], emit: () => {} });
		let { turn: id } = await link.next("turn");
		await turn;
		link.send({
			type: "input-request",
			request: "ship",
			session: "planner-session",
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		let [card] = await room.cards(1);
		expect(await idle(POOL_RUNNER_RELEASE_MS.windows + 60_000)).toBe(true);
		expect(await idle(POOL_RUNNER_RELEASE_MS.windows * 4)).toBe(true);
		expect(room.plan.records.get(card!.id)?.status).toBe("open");

		await room.answer(card!.id, [0]);
		expect(await link.next("input-result")).toMatchObject({ status: "answered", value: true });
		// Its turn ends, and its files are saved.
		link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
		link.send({
			type: "flushed",
			session: "planner-session",
			turn: id,
			flushed: true,
			snapshot: "snap-1",
			omitted: [],
		});
		await Bun.sleep(50);
		expect(await idle(POOL_RUNNER_RELEASE_MS.windows - 1_000)).toBe(true);
		expect(await idle(2_000)).toBe(false);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
	});

	it("keeps the Planner through a reply that runs past the idle threshold, and counts idle time only from its end", async () => {
		let { link, session, idle } = await unwatched();
		let turn = session.doPromptTurn({
			prompt: "outline the plan",
			skills: [],
			tools: [],
			emit: () => {},
		});
		let { turn: id } = await link.next("turn");
		await turn;
		expect(await idle(POOL_RUNNER_RELEASE_MS.windows + 60_000)).toBe(true);
		expect(await idle(POOL_RUNNER_RELEASE_MS.windows * 4)).toBe(true);

		link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
		link.send({
			type: "flushed",
			session: "planner-session",
			turn: id,
			flushed: true,
			snapshot: "snap-1",
			omitted: [],
		});
		await Bun.sleep(50);
		expect(await idle(POOL_RUNNER_RELEASE_MS.windows - 1_000)).toBe(true);
		expect(await idle(2_000)).toBe(false);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
	});

	it("never stops an unused Planner whose last turn's files aren't known saved, however long it is idle", async () => {
		let { link, session, idle } = await unwatched();
		let turn = session.doPromptTurn({ prompt: "outline", skills: [], tools: [], emit: () => {} });
		let { turn: id } = await link.next("turn");
		await turn;
		link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
		await Bun.sleep(50);
		// Its client never says whether that turn is saved: it is kept, however long nobody uses it.
		for (let hour = 0; hour < 6; hour++) expect(await idle(60 * 60_000)).toBe(true);
	});

	it("includes a machine's restored/parked holds in plannerDocuments after a server restart even when inUse is empty", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, url, restart } = dispatch;
		let laptop = await machine("laptop");
		await visit();
		await laptop.poll([]);
		let link = await laptop.backend("resumable-sessions");
		await link.next("attached");
		let room = await hostInputRoom();
		cleanups.push(room.close);
		let planner: RemotePlanner = {
			channelId: channel.id,
			isolated: false,
			humanInput: report => createHumanInput(room.room, report),
		};
		let started = link.next("start").then(start => {
			link.send({ type: "started", session: start.session });
		});
		let session = await dispatch.server.links.at(-1)!.startSession("planner-session", planner);
		cleanups.push(() => session.doDestroy?.());
		await started;
		link.send({
			type: "input-request",
			request: "ship",
			session: "planner-session",
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		await room.cards(1);

		// Cut and restore holds in a fresh server process WITHOUT calling a new Planner request
		// so process-local `inUse` is empty.
		dispatch.server.attachments.shutdown();
		let frozen = dispatch.server.attachments.freeze(10_000);
		await restart();
		await dispatch.server.attachments.restore(
			frozen.map(row => ({ ...row, fencing: 1 })),
		);
		expect(dispatch.server.attachments.parkedForMachine(laptop.id)).toEqual([channel.id]);

		await laptop.reconnect();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
	});

	it("reads the channels a machine's poll may offer together, not one read per document", async () => {
		let { machine, visit, channel, url, storage } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		let get = storage.channels.get.bind(storage.channels);
		let getMany = storage.channels.getMany.bind(storage.channels);
		let reads = { one: 0, together: 0 };
		storage.channels.get = (async (id: string) => {
			if ((new Error().stack ?? "").includes("plannerDocuments")) reads.one++;
			return get(id);
		}) as never;
		storage.channels.getMany = (async (ids: readonly string[]) => {
			if ((new Error().stack ?? "").includes("plannerDocuments")) reads.together++;
			return getMany(ids);
		}) as never;
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(reads.one).toBe(0);
		expect(reads.together).toBeGreaterThan(0);
	});

	it("drops a parked Planner whose hold ends while plannerDocuments reads its channel", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, restart, storage } = dispatch;
		let laptop = await machine("laptop");
		await visit();
		await laptop.poll([]);
		let link = await laptop.backend("resumable-sessions");
		await link.next("attached");
		let room = await hostInputRoom();
		cleanups.push(room.close);
		let planner: RemotePlanner = {
			channelId: channel.id,
			isolated: false,
			humanInput: report => createHumanInput(room.room, report),
		};
		let started = link.next("start").then(start => {
			link.send({ type: "started", session: start.session });
		});
		let session = await dispatch.server.links.at(-1)!.startSession("planner-session", planner);
		cleanups.push(() => session.doDestroy?.());
		await started;
		link.send({
			type: "input-request",
			request: "ship",
			session: "planner-session",
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		await room.cards(1);

		dispatch.server.attachments.shutdown();
		let frozen = dispatch.server.attachments.freeze(10_000);
		await storage.plannerCredentials.deleteExpired(new Date(Date.now() + 86_400_000));
		await restart();
		await laptop.reconnect();
		// Let recoverPool/claimPool finish while no holds or credentials exist so inUse is empty
		// and parkedForMachine() is the sole source for plannerDocuments().
		expect(await laptop.poll([], 50)).toEqual({ waiting: true });
		await dispatch.server.attachments.restore(
			frozen.map(row => ({ ...row, fencing: 1 })),
		);
		expect(dispatch.server.attachments.parkedForMachine(laptop.id)).toEqual([channel.id]);

		let origGetMany = storage.channels.getMany.bind(storage.channels);
		let release!: () => void;
		let gate = new Promise<void>(resolve => {
			release = resolve;
		});
		let reached!: () => void;
		let held = new Promise<void>(resolve => {
			reached = resolve;
		});
		let armed = true;
		storage.channels.getMany = (async (ids: readonly string[]) => {
			if (
				armed && ids.includes(channel.id) && (new Error().stack ?? "").includes("plannerDocuments")
			) {
				armed = false;
				reached();
				await gate;
			}
			return origGetMany(ids);
		}) as never;

		// Ensure inUse is empty by letting the test reach the parkedForMachine() loop directly
		// (clear stored plannerCredentials before restart so claimPool does not populate inUse).
		let polled = laptop.poll([], 200);
		await held;
		await dispatch.server.attachments.stopMachine(channel.id, laptop.id, "stopped");
		expect(dispatch.server.attachments.parkedForMachine(laptop.id)).toEqual([]);
		expect(dispatch.server.attachments.holding(channel.id)).toBeUndefined();
		release();
		let answer = await polled;
		expect(answer).toEqual({ waiting: true });
	});

	it("doesn't offer a parked Planner whose document is archived after the poll read its channel", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, restart, storage } = dispatch;
		let laptop = await machine("laptop");
		await visit();
		await laptop.poll([]);
		let link = await laptop.backend("resumable-sessions");
		await link.next("attached");
		let room = await hostInputRoom();
		cleanups.push(room.close);
		let planner: RemotePlanner = {
			channelId: channel.id,
			isolated: false,
			humanInput: report => createHumanInput(room.room, report),
		};
		let started = link.next("start").then(start => {
			link.send({ type: "started", session: start.session });
		});
		let session = await dispatch.server.links.at(-1)!.startSession("planner-session", planner);
		cleanups.push(() => session.doDestroy?.());
		await started;
		link.send({
			type: "input-request",
			request: "ship",
			session: "planner-session",
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		await room.cards(1);

		dispatch.server.attachments.shutdown();
		let frozen = dispatch.server.attachments.freeze(10_000);
		await storage.plannerCredentials.deleteExpired(new Date(Date.now() + 86_400_000));
		await restart();
		await laptop.reconnect();
		// Only the restored hold names the machine: nothing placed or told it.
		expect(await laptop.poll([], 50)).toEqual({ waiting: true });
		await dispatch.server.attachments.restore(
			frozen.map(row => ({ ...row, fencing: 1 })),
		);
		expect(dispatch.server.attachments.parkedForMachine(laptop.id)).toEqual([channel.id]);

		// The poll reads the channels it may offer, the document still active, and is then slow.
		let origGetMany = storage.channels.getMany.bind(storage.channels);
		let release!: () => void;
		let gate = new Promise<void>(resolve => {
			release = resolve;
		});
		let reached!: () => void;
		let held = new Promise<void>(resolve => {
			reached = resolve;
		});
		let armed = true;
		storage.channels.getMany = (async (ids: readonly string[]) => {
			let read = await origGetMany(ids);
			if (
				armed && ids.includes(channel.id) && (new Error().stack ?? "").includes("plannerDocuments")
			) {
				armed = false;
				reached();
				await gate;
			}
			return read;
		}) as never;

		let polled = laptop.poll([], 200);
		await held;
		// The document is archived; its hold ends later, behind the document's other work.
		await storage.channels.archive({
			id: channel.id,
			lease: await testLease(storage),
			now: new Date(),
		});
		dispatch.runtime.documentArchived(channel.id);
		release();
		let answer = await polled;
		expect(answer.planners ?? []).toEqual([]);
	});

	it("drops a parked Planner whose hold ends during the poll's final connector lookup", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, restart, storage } = dispatch;
		let laptop = await machine("laptop");
		await visit();
		await laptop.poll([]);
		let link = await laptop.backend("resumable-sessions");
		await link.next("attached");
		let room = await hostInputRoom();
		cleanups.push(room.close);
		let planner: RemotePlanner = {
			channelId: channel.id,
			isolated: false,
			humanInput: report => createHumanInput(room.room, report),
		};
		let started = link.next("start").then(start => {
			link.send({ type: "started", session: start.session });
		});
		let session = await dispatch.server.links.at(-1)!.startSession("planner-session", planner);
		cleanups.push(() => session.doDestroy?.());
		await started;
		link.send({
			type: "input-request",
			request: "ship",
			session: "planner-session",
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		await room.cards(1);

		dispatch.server.attachments.shutdown();
		let frozen = dispatch.server.attachments.freeze(10_000);
		await storage.plannerCredentials.deleteExpired(new Date(Date.now() + 86_400_000));
		await restart();
		await laptop.reconnect();
		expect(await laptop.poll([], 50)).toEqual({ waiting: true });
		await dispatch.server.attachments.restore(
			frozen.map(row => ({ ...row, fencing: 1 })),
		);
		expect(dispatch.server.attachments.parkedForMachine(laptop.id)).toEqual([channel.id]);

		let origChannelGetMany = storage.channels.getMany.bind(storage.channels);
		let origMachineGet = storage.machines.get.bind(storage.machines);
		let sawPlannerDocs = false;
		storage.channels.getMany = (async (ids: readonly string[]) => {
			if (ids.includes(channel.id) && (new Error().stack ?? "").includes("plannerDocuments")) {
				sawPlannerDocs = true;
			}
			return origChannelGetMany(ids);
		}) as never;
		let release!: () => void;
		let gate = new Promise<void>(resolve => {
			release = resolve;
		});
		let reached!: () => void;
		let held = new Promise<void>(resolve => {
			reached = resolve;
		});
		let armed = true;
		storage.machines.get = (async (id: string) => {
			if (
				armed && sawPlannerDocs && id === laptop.id
				&& (new Error().stack ?? "").includes("connector")
			) {
				armed = false;
				reached();
				await gate;
			}
			return origMachineGet(id);
		}) as never;

		let polled = laptop.poll([], 200);
		await held;
		await dispatch.server.attachments.stopMachine(channel.id, laptop.id, "stopped");
		expect(dispatch.server.attachments.parkedForMachine(laptop.id)).toEqual([]);
		expect(dispatch.server.attachments.holding(channel.id)).toBeUndefined();
		release();
		let answer = await polled;
		expect(answer).toEqual({ waiting: true });
	});
});

describe("a pool machine running a person's Planner", () => {
	it("starts a Planner only while its requester is signed in to Chopin, as a guest launch", async () => {
		let { machine, visit, channel, send, signOut } = await dispatchServer();
		let box = await machine("build-box");
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners" });
		let ask = () =>
			send("/api/connector/planner", {
				bearer: box.token,
				headers: CONNECTOR,
				body: { document: channel.id },
			});
		// The connector runs it apart from everything else on the machine.
		expect(await (await ask()).json()).toMatchObject({ guest: true });
		// Without member's own sign-in there is nothing to hold it with.
		await signOut("member");
		let refused = await ask();
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({
			error: "requester-sign-in-required",
			message: "@member isn't signed in to Chopin now, so their Planner can't run on this machine. "
				+ "They can sign in again at https://chopin.test.",
		});
	});

	it("hands out no Planner credential when its requester signs out, of that browser or everywhere, while it is asked for", async () => {
		for (let how of ["browser", "everywhere"] as const) {
			let dispatch = await dispatchServer();
			let { machine, visit, channel, send, sessions, storage, signOut } = dispatch;
			let box = await machine("build-box");
			await visit();
			expect(await box.poll([])).toMatchObject({ kind: "planners" });
			// Their sign-in was found and their access checked; then, before the credential is saved,
			// they sign out.
			let issue = dispatch.planners.issue.bind(dispatch.planners);
			spyOn(dispatch.planners, "issue").mockImplementation(async (...args) => {
				if (how === "everywhere") await sessions.signOutEverywhere(args[2]);
				else await signOut("member");
				return issue(...args);
			});
			let refused = await send("/api/connector/planner", {
				bearer: box.token,
				headers: CONNECTOR,
				body: { document: channel.id },
			});
			expect({ how, status: refused.status }).toEqual({ how, status: 409 });
			expect((await refused.json()).error).toBe("requester-sign-in-required");
			let kept = await storage.plannerCredentials.forDocument(box.id, channel.id, new Date());
			expect(kept).toEqual([]);
		}
	});

	it("gives a Planner tokens for its requester while it runs there, and none once it is withdrawn", async () => {
		let { app, minted, revoked } = teamApp();
		let { machine, visit, channel, send } = await dispatchServer({ app });
		let headers: Record<string, string> = {};
		let box = await machine("build-box", { headers });
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners" });
		await box.credential();
		let token = () =>
			send("/api/connector/github-token", {
				bearer: box.token,
				headers: CONNECTOR,
				body: { repository: "octo-org/score", purpose: "planner", document: channel.id },
			});
		expect(await (await token()).json()).toMatchObject({
			token: "ghs_1",
			starter: { login: "member" },
		});
		// build-box drains: it no longer runs the idle Planner. A renewal racing its stop gets no
		// token.
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await box.poll([channel.id])).toMatchObject({ planners: [] });
		let renewed = await token();
		expect(renewed.status).toBe(409);
		expect(await renewed.json()).toMatchObject({ error: "run-unknown" });
		// Nor does its connector get a credential for it meanwhile.
		let credential = await send("/api/connector/planner", {
			bearer: box.token,
			headers: CONNECTOR,
			body: { document: channel.id },
		});
		expect(credential.status).toBe(409);
		expect(await credential.json()).toMatchObject({ error: "run-unknown" });
		expect(minted).toEqual(["ghs_1"]);
		for (let deadline = Date.now() + 2_000; !revoked.includes("ghs_1");) {
			expect(Date.now()).toBeLessThan(deadline);
			await Bun.sleep(20);
		}
	});

	it("gives no credential for a Planner withdrawn before its connector asked for one", async () => {
		let { machine, visit, channel, send } = await dispatchServer();
		let headers: Record<string, string> = {};
		let box = await machine("build-box", { headers });
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners" });
		// build-box drains before the connector's first credential request lands.
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await box.poll([channel.id])).toMatchObject({ planners: [] });
		let asked = await send("/api/connector/planner", {
			bearer: box.token,
			headers: CONNECTOR,
			body: { document: channel.id },
		});
		expect(asked.status).toBe(409);
		expect(await asked.json()).toMatchObject({ error: "run-unknown" });
	});

	it("ends a Planner with its requester's last sign-in, rather than hold their token", async () => {
		let { machine, visit, channel, server, signOut, storage, sessions } = await dispatchServer();
		let box = await machine("build-box");
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners" });
		let link = await box.backend();
		await link.next("attached");
		expect(server.attachments.holding(channel.id)?.userId).toBe("U_member");
		// The login member's Planner is held through, delegated from member's own sign-in.
		let login = (await storage.channels.readAgent(channel.id, new Date()))?.agent?.ownerSessionId;
		expect(login && sessions.isLive(login)).toBe(true);
		await signOut("member");
		expect(await link.next("refused")).toMatchObject({ code: expect.any(String) });
		expect(sessions.isLive(login!)).toBe(false);
		expect(server.attachments.holder(channel.id)).toBeUndefined();
	});

	it("ends a Planner's copy on a machine Chopin takes it from: its link, credential and tokens", async () => {
		let { app, revoked } = teamApp();
		let { machine, visit, channel, send, server, runtime } = await dispatchServer({ app });
		let box = await machine("build-box");
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners" });
		let credential = await box.credential();
		let link = await rawLink(server.url, credential);
		link.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
		await link.next("attached");
		let token = (await (await send("/api/connector/github-token", {
			bearer: box.token,
			headers: CONNECTOR,
			body: { repository: "octo-org/score", purpose: "planner", document: channel.id },
		})).json()).token as string;
		await runtime.endLaunchCopy(box.id, {
			kind: "planner",
			id: `planner:${channel.id}`,
			documentId: channel.id,
		});
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(server.attachments.holder(channel.id)).toBeUndefined();
		expect(await upgrade(server.url, credential)).toBe(401);
		for (let deadline = Date.now() + 2_000; !revoked.includes(token);) {
			expect(Date.now()).toBeLessThan(deadline);
			await Bun.sleep(20);
		}
	});

	it("ends a Planner's hold on a machine Chopin takes it from, though it detached and its grace runs on", async () => {
		let { machine, visit, channel, server, runtime } = await dispatchServer({
			graceMs: 60_000,
		});
		let box = await machine("build-box");
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners" });
		let link = await box.backend();
		await link.next("attached");
		link.send({ type: "detach" });
		for (let deadline = Date.now() + 2_000; server.attachments.holding(channel.id)?.attached;) {
			expect(Date.now()).toBeLessThan(deadline);
			await Bun.sleep(20);
		}
		// Held through its grace, which would keep the next machine waiting a minute.
		expect(server.attachments.holder(channel.id)).toBe("member");
		await runtime.endLaunchCopy(box.id, {
			kind: "planner",
			id: `planner:${channel.id}`,
			documentId: channel.id,
		});
		expect(server.attachments.holder(channel.id)).toBeUndefined();
	});

	it("never lets a Planner run on its machine's own AI setup", async () => {
		let { machine, visit, server, channel } = await dispatchServer({ sharedSetup: false });
		let box = await machine("build-box");
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners" });
		// A client that takes no launches would run every turn on the machine's own models or keys.
		let link = await box.backend();
		expect(await link.next("refused")).toMatchObject({
			code: "unsupported-version",
			message: GUEST_PLANNER_OUTDATED,
		});
		expect(server.attachments.holder(channel.id)).toBeUndefined();
	});

	it("finds a machine that connects after the document was opened", async () => {
		let { machine, visit, channel, url } = await dispatchServer();
		await visit();
		let box = await machine("build-box");
		expect(await box.poll([], 1_000)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
	});

	it("stops an idle Planner when its machine drains, and tells the machine why", async () => {
		let { machine, visit, channel, url } = await dispatchServer();
		let headers: Record<string, string> = {};
		let box = await machine("build-box", { headers });
		await visit();
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let link = await box.backend();
		await link.next("attached");

		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await box.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: {
				[channel.id]:
					"Chopin moved this session off its machine. Its next reply starts on another one.",
			},
			yielded: [channel.id],
		});
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
	});

	/**
	 * The pool machine build-box runs the member's document's Planner, attached with a live session.
	 * `headers`: what build-box's connector says on every request, which a test may change.
	 */
	async function attachedOnPool(headers: Record<string, string> = {}) {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, server } = dispatch;
		let box = await machine("build-box", { headers });
		await visit();
		await box.poll([]);
		let link = await box.backend();
		await link.next("attached");
		let room = await hostInputRoom();
		cleanups.push(room.close);
		let planner: RemotePlanner = {
			channelId: channel.id,
			isolated: false,
			humanInput: report => createHumanInput(room.room, report),
		};
		let started = link.next("start").then(start => {
			link.send({ type: "started", session: start.session });
		});
		let session = await server.links.at(-1)!.startSession("planner-session", planner);
		cleanups.push(() => session.doDestroy?.());
		await started;
		/** What build-box is told about the document's Planner after a sweep. */
		let afterSweep = async () => {
			await dispatch.runtime.sweep();
			return box.poll([channel.id]);
		};
		let stillRuns = async () => "waiting" in await afterSweep();
		return { ...dispatch, box, link, room, session, afterSweep, stillRuns };
	}

	it("keeps it through an open question when its machine stops draining meanwhile, and stops nothing later", async () => {
		let headers: Record<string, string> = {};
		let { link, room, stillRuns } = await attachedOnPool(headers);
		link.send({
			type: "input-request",
			request: "ship",
			session: "planner-session",
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		let [card] = await room.cards(1);
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await stillRuns()).toBe(true);
		// It takes new work again before the question is answered: nothing is stopped later.
		delete headers[CONNECTOR_DRAINING_HEADER];
		expect(await stillRuns()).toBe(true);
		await room.answer(card!.id, [0]);
		expect(await link.next("input-result")).toMatchObject({ status: "answered", value: true });
		expect(await stillRuns()).toBe(true);
	});
});

/**
 * The next poll's connector gives up on it before Chopin has answered, as one whose backend just
 * left by itself does: reading its machine takes longer than the poll waits.
 */
function givesUpNextPoll(machines: Machines) {
	let current = machines.current.bind(machines);
	machines.current = async (id: string) => {
		machines.current = current;
		await Bun.sleep(100);
		return current(id);
	};
}

/**
 * A Planner turn on `link`, in a new session, cut short: its session is destroyed while it runs, so
 * the client never ends it or says whether it saved.
 */
async function cutShortTurn(
	server: { links: AgentLink[] },
	link: Awaited<ReturnType<typeof rawLink>>,
	document: string,
) {
	let started = link.next("start").then(start => {
		link.send({ type: "started", session: start.session });
	});
	let session = await server.links.at(-1)!.startSession("planner-next", {
		channelId: document,
		isolated: false,
	});
	await started;
	let turn = session.doPromptTurn({ prompt: "go on", skills: [], tools: [], emit: () => {} });
	await link.next("turn");
	await session.doDestroy?.();
	await Promise.resolve(turn).catch(() => undefined);
	await Bun.sleep(50);
}

/**
 * A background job's turn on `link`, in an isolated session of its own, run to its end, then said
 * to be saved or not (`saved`).
 */
async function ranBackgroundJob(
	server: { links: AgentLink[] },
	link: Awaited<ReturnType<typeof rawLink>>,
	document: string,
	saved: boolean,
) {
	let started = link.next("start").then(start => {
		link.send({ type: "started", session: start.session });
	});
	let session = await server.links.at(-1)!.startSession("job-session", {
		channelId: document,
		isolated: true,
	});
	await started;
	let turn = session.doPromptTurn({ prompt: "summarize", skills: [], tools: [], emit: () => {} });
	let { turn: id } = await link.next("turn");
	link.send({ type: "turn-end", session: "job-session", turn: id, status: "finished" });
	await turn;
	await session.doDestroy?.();
	link.send({
		type: "flushed",
		session: "job-session",
		turn: id,
		flushed: saved,
		...(saved ? { snapshot: null } : { omitted: [{ reason: "uncaptured" }] }),
	});
	await Bun.sleep(50);
}

/**
 * `box`'s backend for a document, offering `portable-idle`, once it has run one turn to its end and
 * said whether what the turn left is saved (`saved`): idle, and portable only when saved. With
 * `background`, it first said the turn wasn't saved while its background work still ran, as a
 * client whose session was destroyed then does, and `saved` is its later word for the same turn.
 */
async function ranOneTurn(
	server: { links: AgentLink[] },
	box: {
		backend(feature?: string, document?: string): Promise<Awaited<ReturnType<typeof rawLink>>>;
	},
	document: string,
	saved: boolean,
	background = false,
) {
	let link = await box.backend(AGENT_FEATURES.portableIdle, document);
	await link.next("attached");
	let started = link.next("start").then(start => {
		link.send({ type: "started", session: start.session });
	});
	let session = await server.links.at(-1)!.startSession("planner-session", {
		channelId: document,
		isolated: false,
	});
	cleanups.push(() => session.doDestroy?.());
	await started;
	let turn = session.doPromptTurn({
		prompt: "outline the plan",
		skills: [],
		tools: [],
		emit: () => {},
	});
	let { turn: id } = await link.next("turn");
	link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
	await turn;
	if (background) {
		link.send({
			type: "flushed",
			session: "planner-session",
			turn: id,
			flushed: false,
			omitted: [{ reason: "background-work" }],
		});
	}
	link.send({
		type: "flushed",
		session: "planner-session",
		turn: id,
		flushed: saved,
		...(saved ? { snapshot: null } : { omitted: [{ reason: "uncaptured" }] }),
	});
	// The frame lands before what follows asks about it.
	await Bun.sleep(50);
	return link;
}

/**
 * Saved point `source` published again as generation `generation`, as the engine writes a restore
 * (Atomic's `withoutLineage`): the source's content, with no attestation, since no checkpoint produced
 * it, and `rolledBackFromGeneration` naming the generation it restored.
 */
function restoredManifest<M extends { attestation: unknown }>(
	source: M,
	fields: { generation: number; snapshotId: string; rolledBackFromGeneration: number },
): Omit<M, "attestation"> & typeof fields {
	let { attestation: _attestation, ...content } = source;
	return { ...content, ...fields };
}

describe("the pool", () => {
	/** Two pool machines, connected, and a document whose creator, member, has no machine. */
	async function pooled(caps?: Caps, more: Parameters<typeof dispatchServer>[0] = {}) {
		let dispatch = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			...caps ? { caps } : {},
			...more,
		});
		let headers = {
			[CONNECTOR_CAPABILITIES_HEADER]: more.snapshotImages
				? "os:linux,arch:x64,size:8,image:test-image"
				: "os:linux,arch:x64,size:8",
		};
		let first = await dispatch.machine("pool-1", {
			headers,
		});
		let second = await dispatch.machine("pool-2", {
			headers,
		});
		return { ...dispatch, first, second };
	}

	it("runs the Planner of a document whose creator has no machine on one pool machine at a time", async () => {
		let { first, second, visit, channel, url, runtime } = await pooled();
		await visit();
		let asked = [await first.poll([]), await second.poll([])];
		// Exactly one pool machine was given it: whichever polled first.
		expect(asked).toEqual([{ kind: "planners", planners: [{ id: channel.id, url }] }, {
			waiting: true,
		}]);
		expect((await runtime.plannerStarting(channel.id))?.machineId).toBe(first.id);
		// The other is never told to run it while the first can.
		expect(await second.poll([])).toEqual({ waiting: true });
		// Every answer tells each the limits of the size it was made at, whatever its host.
		expect([first.told(), second.told()]).toEqual([
			{ cpus: 8, memoryMib: 28_672 },
			{ cpus: 8, memoryMib: 28_672 },
		]);
	});

	/** What a pool machine's connector asks for its document's Planner, as `machine`. */
	function asks(send: Awaited<ReturnType<typeof pooled>>["send"], document: string) {
		let ask = (machine: { token: string }, path: string, body: unknown) =>
			send(path, { bearer: machine.token, headers: CONNECTOR, body });
		return {
			planner: (machine: { token: string }) => ask(machine, "/api/connector/planner", { document }),
			github: (machine: { token: string }) =>
				ask(machine, "/api/connector/github-token", {
					repository: "octo-org/score",
					purpose: "planner",
					document,
				}),
		};
	}

	it("gives a pool machine's launches credentials only while it is their document's runner, and none once it is spent", async () => {
		let { first, second, visit, channel, url, storage, send, server, runtime } = await pooled();
		await visit();
		// The line leases the machine that polls first as the document's runner, and places its
		// Planner there.
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect((await runtime.leasedRunner(first.id))?.key).toBe(runnerKey(channel.id, "U_member"));
		let { planner, github } = asks(send, channel.id);
		let credential = await first.credential();
		expect((await github(first)).status).toBe(200);
		// The other is a spare: nothing of the document's.
		expect((await planner(second)).status).toBe(409);
		expect((await github(second)).status).toBe(409);
		// Spent, whatever else is left of its copy there: nothing more, not even a re-attach.
		expect(await storage.machines.spend(await testLease(storage), first.id, new Date())).toBe(true);
		let refused = await planner(first);
		expect(refused.status).toBe(409);
		expect((await refused.json()).error).toBe("run-unknown");
		expect((await github(first)).status).toBe(409);
		await expect(rawLink(server.url, credential)).rejects.toThrow("raw link failed");
	});

	it("keeps repeated snapshot waits out of the start breaker without extending a runner's deadline", async () => {
		let world = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: fakeSnapshotStore(),
			snapshotBase: false,
		});
		let { machine, channel, runtime, visit, send, skew } = world;
		for (let i = 0; i < 5; i++) {
			await visit();
			let runner = await machine(`pool-restore-${i}`, { headers: CONNECTOR });
			expect(await runner.poll([])).toMatchObject({
				kind: "planners",
				planners: [{ id: channel.id }],
			});
			let planner = await runner.credential();
			let reported = await send("/api/connector/snapshot-store/status", {
				bearer: runner.token,
				headers: CONNECTOR,
				body: { planner, state: "base-unavailable" },
			});
			expect(reported.status, `${i}: ${await reported.text()}`).toBe(204);
			expect(await runtime.runnerStatus(channel.id)).toMatchObject({
				reason: "restoring-snapshots",
			});
			skew.ms += 10 * 60_000 + 1;
			let demand = await (await send("/api/pool/demand", { login: "member" })).json();
			expect(demand.startBreaker).toEqual({ state: "closed" });
			expect(runtime.runnerState(runner.id).closeWhy).toBe("start-deadline");
			expect((await runtime.plannerStarting(channel.id))?.failure?.code).not.toBe("start-stalled");
			skew.ms = 0;
		}
	});

	for (let asker of ["its person", "another person"] as const) {
		it(`keeps a Planner whose restore missed its start ahead of a later ask by ${asker}`, async () => {
			let world = await dispatchServer({
				app: teamApp().app,
				operators: ["member"],
				caps: { planners: 1, runs: 2 },
				snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
				snapshotStore: fakeSnapshotStore(),
				snapshotBase: false,
			});
			let { machine, channel, runtime, visit, send, skew, storage } = world;
			await visit();
			let notes = await storage.channels.create({
				id: crypto.randomUUID(),
				repositoryId: channel.repositoryId,
				repositoryOwner: channel.repositoryOwner,
				repositoryName: channel.repositoryName,
				title: "Notes document",
				createdBy: "U_member",
				now: new Date(),
			});
			skew.ms += 1_000;
			await runtime.plannerAsked(
				notes.id,
				"chat-send",
				asker === "its person" ? "U_member" : "U_rival",
			);
			let runner = await machine("pool-restore", { headers: CONNECTOR });
			expect(await runner.poll([])).toMatchObject({ planners: [{ id: channel.id }] });
			let planner = await runner.credential();
			let reported = await send("/api/connector/snapshot-store/status", {
				bearer: runner.token,
				headers: CONNECTOR,
				body: { planner, state: "base-unavailable" },
			});
			expect(reported.status).toBe(204);
			// Its restore can't reach the store before its start deadline: Chopin starts it again,
			// where it stood in line and with its person's turn, ahead of the ask that came after it.
			skew.ms += 10 * 60_000 + 1;
			await send("/api/pool/demand", { login: "member" });
			expect(runtime.runnerState(runner.id).closeWhy).toBe("start-deadline");
			expect(await runtime.plannerStarting(channel.id)).toMatchObject({ waiting: 1 });
			expect(await runtime.plannerStarting(notes.id)).toMatchObject({ waiting: 2 });
		});
	}

	it("says once a day in a document that Chopin can't reach its saved files, however often its machine reports it", async () => {
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: fakeSnapshotStore(),
		});
		let { first, channel, visit, send, notices, noticeIds, skew } = world;
		// The server's clock at noon, UTC, three days before this host's day: its day is its own, and
		// the test doesn't run into the next one.
		let noon = (Math.floor(Date.now() / 86_400_000) - 3) * 86_400_000 + 43_200_000;
		skew.ms = noon - Date.now();
		let day = new Date(noon).toISOString().slice(0, 10);
		await visit();
		await first.poll([]);
		let planner = await first.credential();
		let unreachable = async () => {
			let reported = await send("/api/connector/snapshot-store/status", {
				bearer: first.token,
				headers: CONNECTOR,
				body: { planner, state: "store-unavailable" },
			});
			expect(reported.status, await reported.text()).toBe(204);
			await Bun.sleep(20);
		};
		await unreachable();
		await unreachable();
		await unreachable();
		expect(notices).toEqual([[
			channel.id,
			"Chopin can't reach this session's saved files right now. It keeps unsaved files on the current machine while it retries.",
		]]);
		// Said once per document and day, by the server's clock: the next day's is another line.
		expect([...noticeIds].filter(id => id.startsWith("snapshot-store-unavailable:"))).toEqual([
			`snapshot-store-unavailable:${channel.id}:${day}`,
		]);
	});

	it("tells a Planner woken from its repository's base, once per wake, that setup didn't run for newer commits", async () => {
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: fakeSnapshotStore(),
		});
		let { first, second, channel, visit, send, instructions, skew } = world;
		let built = "b".repeat(40);
		let head = "c".repeat(40);
		await visit();
		await first.poll([]);
		let planner = await first.credential();
		let status = (body: object) =>
			send("/api/connector/snapshot-store/status", {
				bearer: first.token,
				headers: CONNECTOR,
				body: { planner, ...body },
			});
		let wake = () =>
			send("/api/connector/snapshot-store", {
				bearer: first.token,
				headers: CONNECTOR,
				body: { planner },
			});
		// No base was granted yet: a claimed one says nothing.
		expect((await status({ state: "ready", baseCommit: built, head })).status).toBe(204);
		expect(instructions).toEqual([]);
		let granted = await wake();
		expect((await granted.json()).base.commit).toBe(built);
		// Another base than the one granted says nothing either.
		expect((await status({ state: "ready", baseCommit: "d".repeat(40), head })).status).toBe(204);
		expect(instructions).toEqual([]);
		expect((await status({ state: "ready", baseCommit: built, head })).status).toBe(204);
		expect((await status({ state: "ready", baseCommit: built, head })).status).toBe(204);
		for (let i = 0; i < 20 && !instructions.length; i++) await Bun.sleep(5);
		expect(instructions).toEqual([[channel.id, expect.stringContaining(`built at ${built}`)]]);
		expect(instructions[0]![1]).toContain(`now points at ${head}`);
		// A grant renewed for the same wake doesn't arm it again.
		await wake();
		expect((await status({ state: "ready", baseCommit: built, head })).status).toBe(204);
		await Bun.sleep(20);
		expect(instructions).toHaveLength(1);
		// A later wake on another machine is told again.
		await first.disconnect();
		// A runner whose Planner never attached waits 2 minutes for its machine to come back.
		skew.ms += 2 * 60_000 + 1;
		await visit();
		expect(await second.poll([])).toMatchObject({ planners: [{ id: channel.id }] });
		let secondPlanner = await second.credential();
		let ask = (path: string, body: object) =>
			send(path, {
				bearer: second.token,
				headers: CONNECTOR,
				body: { planner: secondPlanner, ...body },
			});
		expect((await ask("/api/connector/snapshot-store", {})).status).toBe(200);
		expect(
			(await ask("/api/connector/snapshot-store/status", {
				state: "ready",
				baseCommit: built,
				head,
			}))
				.status,
		).toBe(204);
		for (let i = 0; i < 20 && instructions.length < 2; i++) await Bun.sleep(5);
		expect(instructions).toHaveLength(2);
		// Only with both commits, only once ready, and only when they differ.
		for (
			let body of [
				{ state: "ready", baseCommit: built },
				{ state: "restoring", baseCommit: built, head },
				{ state: "ready", baseCommit: built, head: built },
				{ state: "ready", baseCommit: "not-a-commit", head },
			]
		) {
			let refused = await status(body);
			expect(refused.status, JSON.stringify(body)).toBe(400);
			expect((await refused.json()).error).toBe("invalid-request");
		}
	});

	it("answers a Planner's ready report at once, however long its note takes to keep", async () => {
		let release!: () => void;
		let slow = new Promise<void>(resolve => {
			release = resolve;
		});
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: fakeSnapshotStore(),
			instructionGate: () => slow,
		});
		let { first, visit, send, instructions } = world;
		await visit();
		await first.poll([]);
		let planner = await first.credential();
		let ask = (path: string, body: object) =>
			send(path, { bearer: first.token, headers: CONNECTOR, body: { planner, ...body } });
		await ask("/api/connector/snapshot-store", {});
		let ready = ask("/api/connector/snapshot-store/status", {
			state: "ready",
			baseCommit: "b".repeat(40),
			head: "c".repeat(40),
		});
		let answered = await Promise.race([
			ready.then(answer => answer.status),
			Bun.sleep(1_000).then(() => "late"),
		]);
		expect(answered).toBe(204);
		// The pool's lock is free for the next report meanwhile.
		let next = await Promise.race([
			ask("/api/connector/snapshot-store/status", { state: "ready" }).then(answer => answer.status),
			Bun.sleep(1_000).then(() => "late"),
		]);
		expect(next).toBe(204);
		expect(instructions).toEqual([]);
		release();
		for (let i = 0; i < 20 && !instructions.length; i++) await Bun.sleep(5);
		expect(instructions).toHaveLength(1);
	});

	it("a configured store hands out no document credential while snapshot images are off", async () => {
		let { first, visit, send } = await pooled(undefined, { snapshotStore: fakeSnapshotStore() });
		await visit();
		await first.poll([]);
		let refused = await send("/api/connector/snapshot-store", {
			bearer: first.token,
			headers: CONNECTOR,
			body: { planner: await first.credential() },
		});
		expect(refused.status).toBe(404);
	});

	for (
		let cause of ["no store", "unreachable store", "no helper key", "no base", "Windows"] as const
	) {
		it(`keeps legacy saves when a Planner launches with ${cause}`, async () => {
			let unreachable = cause === "unreachable store";
			let available = !unreachable;
			let azure = fakeAzure();
			let store = new SnapshotStore({
				url: "https://chopinsnap.blob.core.windows.net/snapshots",
				account: "chopinsnap",
				container: "snapshots",
			}, {
				fetch: (url, init) =>
					available ? azure.fetch(url, init) : Promise.resolve(new Response(null, { status: 503 })),
			});
			let world = await dispatchServer({
				app: teamApp().app,
				operators: ["member"],
				snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
				...(cause === "no store" ? {} : { snapshotStore: store }),
				snapshotHelper: cause !== "no helper key",
				snapshotBase: cause !== "no base",
			});
			let { machine, visit, channel, send, notices, storage, server, skew } = world;
			if (cause === "Windows") {
				await storage.channels.setNeeds({ id: channel.id, needs: ["os:windows"] });
			}
			let headers = cause === "Windows"
				? {
					...WINDOWS_SESSIONS,
					[CONNECTOR_CAPABILITIES_HEADER]: "os:windows,arch:x64,size:8,image:test-image",
				}
				: CONNECTOR;
			let first = await machine("pool-legacy", { headers });
			await visit();
			expect(await first.poll([])).toMatchObject({ kind: "planners" });
			let grant = () =>
				first.credential().then(planner =>
					send("/api/connector/snapshot-store", {
						bearer: first.token,
						headers,
						body: { planner },
					})
				);
			expect((await grant()).ok).toBe(false);
			await ranOneTurn(server, first, channel.id, true);
			expect((await storage.machines.get(first.id))?.plannerSaved).toBe(true);
			if (unreachable) {
				available = true;
				let refused = await grant();
				expect(refused.status).toBe(409);
				expect((await refused.json()).error).toBe("snapshot-launch-legacy");
			}
			await first.poll([channel.id], 50);
			skew.ms +=
				(cause === "Windows" ? POOL_RUNNER_RELEASE_MS.windows : POOL_RUNNER_RELEASE_MS.linux)
				+ 1_000;
			expect(await first.poll([channel.id], 300)).toMatchObject({ yielded: [channel.id] });
			expect(notices).toEqual([]);
		});
	}

	it("starts a Planner whose machine names no pool image from a plain clone, and says how to label it", async () => {
		let world = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: fakeSnapshotStore(),
			snapshotBase: false,
		});
		let { machine, channel, visit, send } = world;
		let headers = { ...CONNECTOR, [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" };
		await visit();
		let runner = await machine("pool-imageless", { headers });
		expect(await runner.poll([])).toMatchObject({
			kind: "planners",
			planners: [{ id: channel.id }],
		});
		let wake = await send("/api/connector/snapshot-store", {
			bearer: runner.token,
			headers,
			body: { planner: await runner.credential() },
		});
		expect(wake.status).toBe(409);
		let answer = await wake.json();
		expect(answer).toEqual({
			error: "snapshot-launch-legacy",
			message:
				"This pool machine reports no single `image:` label, so Chopin has no base for it. The "
				+ "Planner starts without snapshot images, from a plain clone. Label its pool image with "
				+ "`chopin init --capability image:VERSION`.",
		});
	});

	it("asks for its repository's base when a Planner wakes before one is recorded", async () => {
		let world = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: fakeSnapshotStore(),
			snapshotBase: false,
		});
		let { machine, channel, visit, send } = world;
		await visit();
		let runner = await machine("pool-first", { headers: CONNECTOR });
		expect(await runner.poll([])).toMatchObject({
			kind: "planners",
			planners: [{ id: channel.id }],
		});
		let planner = await runner.credential();
		let wake = await send("/api/connector/snapshot-store", {
			bearer: runner.token,
			headers: CONNECTOR,
			body: { planner },
		});
		expect(wake.status).toBe(503);
		expect(wake.headers.get("retry-after")).toBe("30");
		expect(await wake.json()).toMatchObject({
			error: "snapshot-base-unavailable",
			message: expect.stringContaining("A build of one is queued or running"),
		});
		// The build of its base waits for a builder of its OS and pool image, as the scaler sees it.
		let demand = await (await send("/api/pool/demand", { login: "member" })).json();
		expect(demand.unplaceable).toEqual([
			expect.objectContaining({
				count: 1,
				reason: "no-capable-connected",
				needs: expect.arrayContaining(["os:linux"]),
			}),
		]);
	});

	it("records a waking Planner's ask for its base, so a push to its repository builds the base again", async () => {
		let world = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: fakeSnapshotStore(),
			snapshotBase: false,
		});
		let { machine, channel, visit, send, auth } = world;
		await visit();
		let runner = await machine("pool-first", { headers: CONNECTOR });
		await runner.poll([]);
		let wake = await send("/api/connector/snapshot-store", {
			bearer: runner.token,
			headers: CONNECTOR,
			body: { planner: await runner.credential() },
		});
		expect(wake.status).toBe(503);
		let asks = () =>
			auth.storage.machines.baseAsks(new Date(), 7 * 24 * 60 * 60_000, channel.repositoryId);
		for (let tries = 0; (await asks()).length === 0 && tries < 100; tries++) await Bun.sleep(5);
		expect(await asks()).toEqual([
			expect.objectContaining({
				repositoryId: channel.repositoryId,
				os: "linux",
				repositoryOwner: "octo-org",
				repositoryName: "score",
			}),
		]);
		expect(
			await world.runtime!.recordBasePush(
				{ id: channel.repositoryId, owner: "octo-org", name: "score" },
				`${"a".repeat(40)}..${"b".repeat(40)}@1765000000`,
			),
		).toBe(1);
	});

	it("keeps a legacy unsaved turn unsaved and gives the existing notice on loss", async () => {
		let { first, visit, channel, server, storage, notices, skew } = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
		});
		await visit();
		await first.poll([]);
		let link = await ranOneTurn(server, first, channel.id, false);
		expect((await storage.machines.get(first.id))?.plannerSaved).toBe(false);
		await first.poll([channel.id], 50);
		skew.ms += POOL_RUNNER_RELEASE_MS.linux + 1_000;
		expect(await first.poll([channel.id], 50)).toEqual({ waiting: true });
		link.socket.close();
		await link.closed;
		await first.lose();
		expect(notices).toEqual([[
			channel.id,
			"This session's machine stopped before the last reply's file changes were saved. Its conversation is kept.",
		]]);
	});

	it("keeps what a snapshot Planner said it couldn't save, never lets it go for being idle, and shows operators why its runner stays", async () => {
		let { first, visit, send, channel, server, storage, notices, skew, runtime } = await pooled(
			undefined,
			{
				snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
				snapshotStore: fakeSnapshotStore(),
			},
		);
		await visit();
		await first.poll([]);
		let granted = await send("/api/connector/snapshot-store", {
			bearer: first.token,
			headers: CONNECTOR,
			body: { planner: await first.credential() },
		});
		expect(granted.status).toBe(200);
		let link = await ranOneTurn(server, first, channel.id, false);
		let turn = (await storage.machines.get(first.id))?.plannerTurnId;
		let aFile = [{ reason: "uncommitted", path: "a.ts", bytes: 12 }];
		// Its last word on its own latest turn replaces the earlier one.
		link.send({
			type: "flushed",
			session: "planner-session",
			turn,
			flushed: false,
			omitted: aFile,
		});
		let stored = async () => (await storage.machines.get(first.id))?.plannerUnsaved;
		for (let i = 0; i < 40 && (await stored())?.[0]?.path !== "a.ts"; i++) await Bun.sleep(5);
		expect(await stored()).toEqual(aFile);
		await first.poll([channel.id], 50);
		// Idle for hours, it keeps its runner: nothing it hadn't saved is dropped, and operators see
		// why the runner stays.
		for (let hour = 0; hour < 6; hour++) {
			skew.ms += 60 * 60_000;
			await runtime.sweep();
			await first.poll([channel.id], 50).catch(() => {});
		}
		let demand = await (await send("/api/pool/demand", { login: "member" })).json();
		await Bun.sleep(20);
		expect(notices).toEqual([]);
		expect(server.attachments.attached(channel.id)).toBe(true);
		expect(demand.machines.find((value: { id: string }) => value.id === first.id))
			.toMatchObject({ leased: true, closing: false, spent: false, unsavedPlanner: true });
		let machines = await (await send("/api/pool/machines", { login: "member" })).json();
		expect(machines.find((value: { id: string }) => value.id === first.id))
			.toMatchObject({ unsavedPlanner: true });
	});

	it("grants the leased helper a signed wake record and a read-only base credential", async () => {
		let signing = snapshotTestKey();
		let { first, visit, send, channel, server, storage } = await pooled(undefined, {
			snapshotImages: { signing, openssl: "openssl" },
			snapshotStore: fakeSnapshotStore(),
		});
		await visit();
		await first.poll([]);
		let granted = await send("/api/connector/snapshot-store", {
			bearer: first.token,
			headers: CONNECTOR,
			body: { planner: await first.credential() },
		});
		expect(granted.status).toBe(200);
		let body = await granted.json();
		let keys = trustedKeys([signing.publicKey]);
		let at = Date.now();
		let wake = verifySigned(body.record, keys, "record", at);
		expect(wake.expiresAt - at).toBeLessThanOrEqual(300_000);
		expect(wake.fields).toEqual({
			document: channel.id,
			generation: 0,
			digest: BASE_DIGEST,
			helperKeyId: first.helper!.keyId,
		});
		expect(verifySigned(body.base.record, keys, "record", at).fields).toEqual({
			baseId: body.base.id,
			digest: BASE_DIGEST,
			helperKeyId: first.helper!.keyId,
		});
		expect(new URLSearchParams(body.base.credential.sas).get("sp")).toBe("r");
		expect(body.base).toMatchObject(BASE_CONTENT);
		// The commit its builder built it from, so the connector can tell how far the branch moved.
		expect(body.base.commit).toBe("b".repeat(40));
		await ranOneTurn(server, first, channel.id, true);
		expect((await storage.machines.get(first.id))?.plannerSaved).toBe(false);
	});

	it("hands each wake of a chain, from its base on, the guest base its base's builder signed", async () => {
		let signing = snapshotTestKey();
		let store = fakeSnapshotStore();
		let guestBase = "ab".repeat(32);
		let world = await pooled(undefined, {
			snapshotImages: { signing, openssl: "openssl" },
			snapshotStore: store,
			snapshotGuestBase: guestBase,
		});
		let keys = trustedKeys([signing.publicKey]);
		let { grant, digest, record } = await savePoolImage(world, store.objects);
		expect(verifySigned(record, keys, "record", Date.now()).fields).toEqual({
			document: world.channel.id,
			generation: 0,
			digest: BASE_DIGEST,
			helperKeyId: world.first.helper!.keyId,
			guestBase,
		});
		// The next machine wakes the saved generation from the same base: the same guest base.
		await world.second.poll([]);
		let wake = await grant(world.second);
		expect(wake.status).toBe(200);
		expect(verifySigned((await wake.json()).record, keys, "record", Date.now()).fields).toEqual({
			document: world.channel.id,
			generation: 1,
			digest,
			helperKeyId: world.second.helper!.keyId,
			guestBase,
		});
	});

	for (let firstSave of ["late", "failed", "read slowly"] as const) {
		it(`records the next checkpoint when the earlier upload is ${firstSave}`, async () => {
			let signing = snapshotTestKey();
			let store = fakeSnapshotStore();
			let { first, channel, server, visit, send, storage } = await pooled(undefined, {
				snapshotImages: { signing, openssl: "openssl" },
				snapshotStore: store,
			});
			let grant = () =>
				first.credential().then(planner =>
					send("/api/connector/snapshot-store", {
						bearer: first.token,
						headers: CONNECTOR,
						body: { planner },
					})
				);
			let fetchRecord = async () => {
				let response = await grant();
				expect(response.status).toBe(200);
				let body = await response.json();
				return verifySigned(body.record, trustedKeys([signing.publicKey]), "record", Date.now())
					.fields;
			};
			await visit();
			await first.poll([]);
			let initial = await grant();
			expect(initial.status).toBe(200);
			let { chain, base } = await initial.json();
			let link = await first.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			let opening = link.next("start").then(start =>
				link.send({ type: "started", session: start.session })
			);
			let session = await server.links.at(-1)!.startSession("planner-session", {
				channelId: channel.id,
				isolated: false,
			});
			await opening;
			let firstTurn = session.doPromptTurn({
				prompt: "before",
				skills: [],
				tools: [],
				emit: () => {},
			});
			let { turn: before } = await link.next("turn");
			link.send({ type: "turn-end", session: "planner-session", turn: before, status: "finished" });
			await firstTurn;
			await session.doDestroy?.();
			let nextOpening = link.next("start").then(start =>
				link.send({ type: "started", session: start.session })
			);
			let nextSession = await server.links.at(-1)!.startSession("planner-next", {
				channelId: channel.id,
				isolated: false,
			});
			await nextOpening;
			let secondTurn = nextSession.doPromptTurn({
				prompt: "after",
				skills: [],
				tools: [],
				emit: () => {},
			});
			let { turn: after } = await link.next("turn");
			let saved = (turn: string, generation: number, digest: string) => {
				let snapshotId = "snap-" + String(generation).repeat(32);
				let attestation = first.helper!.sign("checkpoint", Date.now() + 60_000, {
					document: channel.id,
					chain,
					baseId: base.id,
					generation,
					digest,
					turn,
				});
				store.objects.set(
					`manifests/${snapshotId}.json`,
					JSON.stringify(savedManifest({ chain, generation, snapshotId, attestation }, base)),
				);
				link.send({
					type: "flushed",
					session: turn === after ? "planner-next" : "planner-session",
					turn,
					generation,
					flushed: true,
					snapshot: snapshotId,
					attestation,
				});
			};
			saved("turn-not-issued-here", 1, "f".repeat(64));
			await Bun.sleep(25);
			expect(await fetchRecord()).toMatchObject({ generation: 0 });
			// The first generation's manifest answers only after the second's report came in.
			let slow = Promise.withResolvers<void>();
			if (firstSave === "read slowly") {
				store.waits.set(`manifests/snap-${"1".repeat(32)}.json`, slow.promise);
			}
			if (firstSave === "late") {
				saved(before, 1, "b".repeat(64));
				await Bun.sleep(25);
				expect(await fetchRecord()).toMatchObject({ generation: 1, digest: "b".repeat(64) });
			} else if (firstSave === "read slowly") {
				saved(before, 1, "b".repeat(64));
			} else {
				link.send({ type: "flushed", session: "planner-session", turn: before, flushed: false });
			}
			expect((await storage.machines.get(first.id))?.plannerSaved).not.toBe(true);
			link.send({ type: "turn-end", session: "planner-next", turn: after, status: "finished" });
			await secondTurn;
			let next = firstSave === "failed" ? 1 : 2;
			saved(after, next, "c".repeat(64));
			await Bun.sleep(25);
			slow.resolve();
			for (let i = 0; i < 20 && !(await storage.machines.get(first.id))?.plannerSaved; i++) {
				await Bun.sleep(5);
			}
			expect((await storage.machines.get(first.id))?.plannerSaved).toBe(true);
			expect(await fetchRecord()).toMatchObject({ generation: next, digest: "c".repeat(64) });
		});
	}

	it("keeps a closing runner's next turn held while its Planner's report that the turn is saved is checked, and stops that Planner once it is recorded", async () => {
		let signing = snapshotTestKey();
		let store = fakeSnapshotStore();
		let { first, channel, server, visit, send, storage, runtime, skew } = await pooled(undefined, {
			snapshotImages: { signing, openssl: "openssl" },
			snapshotStore: store,
		});
		await visit();
		await first.poll([]);
		let granted = await send("/api/connector/snapshot-store", {
			bearer: first.token,
			headers: CONNECTOR,
			body: { planner: await first.credential() },
		});
		expect(granted.status).toBe(200);
		let { chain, base } = await granted.json();
		let link = await first.backend(AGENT_FEATURES.portableIdle);
		await link.next("attached");
		let opening = link.next("start").then(start =>
			link.send({ type: "started", session: start.session })
		);
		let session = await server.links.at(-1)!.startSession("planner-session", {
			channelId: channel.id,
			isolated: false,
		});
		cleanups.push(() => session.doDestroy?.());
		await opening;
		let running = session.doPromptTurn({ prompt: "edit", skills: [], tools: [], emit: () => {} });
		let { turn } = await link.next("turn");
		link.send({ type: "turn-end", session: "planner-session", turn, status: "finished" });
		await running;
		// Its client's word on the turn is due when the runner's life is up by the clock: the runner
		// closes, the Planner keeps it, and a turn asked of it waits for that word.
		await first.poll([channel.id], 50);
		skew.wall = POOL_RUNNER_MAX_LIFE_MS + 60_000;
		await first.poll([channel.id], 50);
		expect(runtime.runnerState(first.id)).toMatchObject({ vm: "closing", planner: "idle" });
		expect(await runtime.runnerTurnHeld(channel.id)).toBe(true);
		// Its client says the turn is saved, and the store is slow to answer the check of that.
		let snapshotId = "snap-" + "1".repeat(32);
		// Signed to expire a minute from the server's clock, which is past the runner's life.
		let attestation = first.helper!.sign("checkpoint", Date.now() + skew.wall + 60_000, {
			document: channel.id,
			chain,
			baseId: base.id,
			generation: 1,
			digest: "b".repeat(64),
			turn,
		});
		store.objects.set(
			`manifests/${snapshotId}.json`,
			JSON.stringify(savedManifest({ chain, generation: 1, snapshotId, attestation }, base)),
		);
		let slow = Promise.withResolvers<void>();
		store.waits.set(`manifests/${snapshotId}.json`, slow.promise);
		link.send({
			type: "flushed",
			session: "planner-session",
			turn,
			generation: 1,
			flushed: true,
			snapshot: snapshotId,
			attestation,
		});
		await Bun.sleep(25);
		await first.poll([channel.id], 50);
		expect(await runtime.runnerTurnHeld(channel.id)).toBe(true);
		expect(runtime.runnerState(first.id)).toMatchObject({ vm: "closing", planner: "idle" });
		// Recorded: the Planner stops there, and the turn waits for the document's next runner.
		slow.resolve();
		for (let i = 0; i < 40 && !(await storage.machines.get(first.id))?.plannerSaved; i++) {
			await Bun.sleep(5);
		}
		await first.poll([channel.id], 50);
		expect(runtime.runnerState(first.id).planner).not.toBe("idle");
	});

	/** A saved generation's manifest, as an image save writes it to the store. */
	function savedManifest(
		fields: { chain: string; generation: number; snapshotId: string; attestation: unknown },
		base: { contentId: string; rawSha256: string; compactSha256: string },
	) {
		return {
			version: 3,
			chain: fields.chain,
			baseId: base.contentId,
			generation: fields.generation,
			snapshotId: fields.snapshotId,
			attestation: fields.attestation,
			os: "linux",
			arch: "x64",
			imageFormat: "xfs-raw",
			imageBytes: 4_096,
			base: {
				baseId: base.contentId,
				rawSha256: base.rawSha256,
				compactSha256: base.compactSha256,
			},
			engine: "metadata-only",
			diff: { chunks: [{ dataKey: "original" }] },
			blobs: ["original"],
		};
	}

	async function savePoolImage(
		world: Awaited<ReturnType<typeof pooled>>,
		objects: Map<string, string>,
		end: "lost" | "goodbye" = "lost",
	) {
		let { first, visit, send, channel, server, storage } = world;
		let grant = async (machine: typeof first, document = channel.id) =>
			send("/api/connector/snapshot-store", {
				bearer: machine.token,
				headers: CONNECTOR,
				body: { planner: await machine.credential(document) },
			});
		await visit();
		await first.poll([]);
		let initial = await grant(first);
		expect(initial.status).toBe(200);
		let { chain, base, record } = await initial.json();
		let link = await ranOneTurn(server, first, channel.id, false);
		let turn = (await storage.machines.get(first.id))?.plannerTurnId;
		expect(turn).toBeDefined();
		let digest = "e".repeat(64);
		let snapshot = "snap-" + "a".repeat(32);
		let attestation = first.helper!.sign("checkpoint", Date.now() + 60_000, {
			document: channel.id,
			chain,
			generation: 1,
			baseId: base.id,
			digest,
			turn: turn!,
		});
		// The save wrote its manifest before it reported, and Chopin reads it to accept the report.
		let source = savedManifest({ chain, generation: 1, snapshotId: snapshot, attestation }, base);
		objects.set(`manifests/${snapshot}.json`, JSON.stringify(source));
		link.send({
			type: "flushed",
			session: "planner-session",
			turn,
			flushed: true,
			generation: 1,
			snapshot,
			attestation,
		});
		for (let i = 0; i < 20 && !(await storage.machines.get(first.id))?.plannerSaved; i++) {
			await Bun.sleep(5);
		}
		expect((await storage.machines.get(first.id))?.plannerSaved).toBe(true);
		link.socket.close();
		await link.closed;
		if (end === "lost") await first.lose();
		else await first.disconnect();
		// Its machine is gone, or away: the document's next message asks for its Planner again.
		await visit();
		return { grant, digest, snapshot, attestation, base, chain, turn: turn!, source, record };
	}

	for (
		let result of [
			"same files",
			"different files",
			"different digest",
			"the source's attestation",
			"interrupted before acknowledgement",
			"replaced source manifest",
		] as const
	) {
		it(`checks a restore alias with ${result}`, async () => {
			let signing = snapshotTestKey();
			let azure = fakeAzure();
			let objects = new Map<string, string>();
			let store = new SnapshotStore({
				url: "https://chopinsnap.blob.core.windows.net/snapshots",
				account: "chopinsnap",
				container: "snapshots",
			}, {
				fetch: async (url, init) => {
					if (url.startsWith("http://") || url.includes("comp=userdelegationkey")) {
						return azure.fetch(url, init);
					}
					let target = new URL(url);
					expect(target.searchParams.get("sp")).toBe("r");
					expect(init?.redirect).toBe("error");
					let name = target.pathname.split("/").slice(-2).join("/");
					let value = objects.get(name);
					return new Response(value, { status: value === undefined ? 404 : 200 });
				},
			});
			let world = await pooled(undefined, {
				snapshotImages: { signing, openssl: "openssl" },
				snapshotStore: store,
			});
			let { first, second, send, machine, notices } = world;
			let { grant, digest, base, chain, turn, source } = await savePoolImage(world, objects);
			let save = (
				manifest: { generation: number; snapshotId: string; [field: string]: unknown },
			) => {
				let text = JSON.stringify(manifest);
				let key = `manifests/${manifest.snapshotId}.json`;
				objects.set(key, text);
				objects.set(
					`heads/${chain}.json`,
					JSON.stringify({
						version: 1,
						generation: manifest.generation,
						snapshotId: manifest.snapshotId,
						manifestKey: key,
						manifestSha256: createHash("sha256").update(text).digest("hex"),
					}),
				);
			};
			// Another writer swaps the accepted generation's manifest for one naming other blobs, under
			// the same signed attestation: Chopin reads it against the hash it accepted, and refuses.
			save(
				result === "replaced source manifest"
					? { ...source, diff: { chunks: [{ dataKey: "swapped" }] }, blobs: ["swapped"] }
					: source,
			);
			save({ ...source, generation: 2, snapshotId: "snap-" + "b".repeat(32) });
			await second.poll([]);
			expect((await grant(second)).status).toBe(200);
			let post = (body: object) =>
				second.credential().then(planner =>
					send("/api/connector/snapshot-store/alias", {
						bearer: second.token,
						headers: CONNECTOR,
						body: { planner, ...body },
					})
				);
			let begin = await post({ action: "begin" });
			if (result === "replaced source manifest") {
				expect(begin.status).toBe(409);
				expect((await begin.json()).error).toBe("snapshot-alias-unavailable");
				let held = await post({ action: "begin" });
				expect(held.status).toBe(409);
				return;
			}
			expect(begin.status).toBe(200);
			expect(await begin.json()).toMatchObject({ fromGeneration: 1, generation: 3 });
			// The engine publishes saved point 1 again as 3, with no attestation of its own.
			save({
				...restoredManifest(source, {
					generation: 3,
					snapshotId: "snap-" + "c".repeat(32),
					rolledBackFromGeneration: 1,
				}),
				...(result === "different files" ? { diff: { chunks: [{ dataKey: "changed" }] } } : {}),
				// A restored generation claiming an attestation, its source's or one of its own: refused.
				...(result === "the source's attestation" ? { attestation: source.attestation } : {}),
				...(result === "different digest"
					? {
						attestation: first.helper!.sign("checkpoint", Date.now() + 60_000, {
							document: world.channel.id,
							chain,
							generation: 1,
							baseId: base.id,
							digest: "a".repeat(64),
							turn,
						}),
					}
					: {}),
			});
			if (
				result === "different files" || result === "different digest"
				|| result === "the source's attestation"
			) {
				let refused = await post({ action: "finish", generation: 3 });
				expect(refused.status).toBe(409);
				expect((await refused.json()).error).toBe("snapshot-alias-unavailable");
				expect((await grant(second)).status).toBe(409);
				expect(notices).toHaveLength(1);
				return;
			}
			let receiver = second;
			if (result === "interrupted before acknowledgement") {
				await second.lose();
				world.skew.ms += POOL_RUNNER_RECOVERY_MS + 1000;
				receiver = await machine("next-wake");
				await world.visit();
				await receiver.poll([]);
			} else {
				expect((await post({ action: "finish", generation: 3 })).status).toBe(200);
				expect((await post({ action: "finish", generation: 3 })).status).toBe(200);
			}
			let wake = await grant(receiver);
			expect(wake.status).toBe(200);
			expect(
				verifySigned(
					(await wake.json()).record,
					trustedKeys([signing.publicKey]),
					"record",
					Date.now(),
				).fields,
			)
				.toMatchObject({ generation: 3, digest });
			expect(
				(await send(`/api/pool/machines/${first.id}/revoke`, { login: "member", body: {} })).status,
			).toBe(200);
			expect((await grant(receiver)).status).toBe(409);
		});
	}

	it("wakes a Planner on another machine from its saved files once a machine that said goodbye stays away past the recovery time", async () => {
		let signing = snapshotTestKey();
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing, openssl: "openssl" },
			snapshotStore: store,
		});
		let { first, second, runtime, skew } = world;
		let { grant, digest } = await savePoolImage(world, store.objects, "goodbye");
		// A goodbye may be its connector restarting: its runner is held, and no other machine takes
		// its Planner meanwhile.
		expect(runtime.runnerState(first.id)).toMatchObject({ vm: "open", connected: false });
		expect(await second.poll([], 50)).toEqual({ waiting: true });
		// It never comes back: once the recovery time ends its runner is lost, not held for ever, and
		// the Planner wakes on another machine from the files it saved.
		skew.ms += POOL_RUNNER_RECOVERY_MS + 1_000;
		await second.poll([], 50);
		expect(runtime.runnerState(first.id)).toMatchObject({ closeWhy: "gone", gone: "away" });
		await second.poll([]);
		let wake = await grant(second);
		expect(wake.status).toBe(200);
		expect(
			verifySigned(
				(await wake.json()).record,
				trustedKeys([signing.publicKey]),
				"record",
				Date.now(),
			).fields,
		)
			.toMatchObject({ generation: 1, digest, helperKeyId: second.helper!.keyId });
	});

	it("begins a restore alias for a Planner credential storage's clock holds live, though this process's clock has passed its end", async () => {
		let signing = snapshotTestKey();
		let azure = fakeAzure();
		let objects = new Map<string, string>();
		let store = new SnapshotStore({
			url: "https://chopinsnap.blob.core.windows.net/snapshots",
			account: "chopinsnap",
			container: "snapshots",
		}, {
			fetch: async (url, init) => {
				if (url.startsWith("http://") || url.includes("comp=userdelegationkey")) {
					return azure.fetch(url, init);
				}
				let name = new URL(url).pathname.split("/").slice(-2).join("/");
				let value = objects.get(name);
				return new Response(value, { status: value === undefined ? 404 : 200 });
			},
		});
		let world = await pooled(undefined, {
			snapshotImages: { signing, openssl: "openssl" },
			snapshotStore: store,
		});
		let { second, send, storage, skew } = world;
		// Storage's own clock, the database's that every process shares: real time.
		(storage as { now?: () => Promise<Date> }).now = async () => new Date();
		let { grant, chain, source } = await savePoolImage(world, objects);
		let save = (manifest: typeof source) => {
			let text = JSON.stringify(manifest);
			let key = `manifests/${manifest.snapshotId}.json`;
			objects.set(key, text);
			objects.set(
				`heads/${chain}.json`,
				JSON.stringify({
					version: 1,
					generation: manifest.generation,
					snapshotId: manifest.snapshotId,
					manifestKey: key,
					manifestSha256: createHash("sha256").update(text).digest("hex"),
				}),
			);
		};
		save(source);
		save({ ...source, generation: 2, snapshotId: "snap-" + "b".repeat(32) });
		await second.poll([]);
		expect((await grant(second)).status).toBe(200);
		// A credential handed out now lasts 15 minutes by storage's clock. This process's clock then
		// runs two hours ahead: past the credential's end by its own reckoning, not by storage's.
		let planner = await second.credential();
		skew.ms = 2 * 60 * 60_000;
		let begin = await send("/api/connector/snapshot-store/alias", {
			bearer: second.token,
			headers: CONNECTOR,
			body: { planner, action: "begin" },
		});
		expect(begin.status).toBe(200);
		expect(await begin.json()).toMatchObject({ fromGeneration: 1, generation: 3 });
	});

	/**
	 * A document whose Planner saved point 1 on a pool machine, and a new document of its repository,
	 * whose Planner no machine has started.
	 */
	async function forkable(more: Parameters<typeof pooled>[1] = {}) {
		let signing = snapshotTestKey();
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing, openssl: "openssl" },
			snapshotStore: store,
			copierSet: COPIER_SET,
			...more,
		});
		let saved = await savePoolImage(world, store.objects);
		let fork = crypto.randomUUID();
		await world.storage.channels.create({
			id: fork,
			repositoryId: world.channel.repositoryId,
			repositoryOwner: world.channel.repositoryOwner,
			repositoryName: world.channel.repositoryName,
			title: "Started from a saved point",
			createdBy: world.channel.createdBy,
			now: new Date(),
		});
		/** A pool machine whose snapshot engine forks, as its connector says. */
		let forker = (label: string) =>
			world.machine(label, {
				headers: {
					[CONNECTOR_CAPABILITIES_HEADER]:
						`os:linux,arch:x64,size:8,image:test-image,${SNAPSHOT_FORK_CAPABILITY}`,
				},
			});
		/**
		 * A pool machine the pool's scaler mapped as a VM of `scaleSet`, the copier set unless said
		 * otherwise, named as a member of it is, and labelled a copier unless `labelled` is false.
		 */
		let copier = (
			label: string,
			{ scaleSet = COPIER_SET as string | null, labelled = true } = {},
		) =>
			world.machine(label, {
				headers: {
					[CONNECTOR_CAPABILITIES_HEADER]: `os:linux,arch:x64,size:8,image:test-image,${
						labelled ? `${COPIER_ROLE},` : ""
					}${SNAPSHOT_FORK_CAPABILITY}`,
				},
				resourceId: copierVm(),
				...scaleSet ? { scaleSet } : {},
			});
		return { ...world, ...saved, signing, store, fork, forker, copier };
	}

	it("starts a new document's Planner from another's saved point, its disk only, read through a credential that can't write", async () => {
		let world = await forkable();
		let { runtime, channel, fork, grant, digest, base, signing, visit, second } = world;
		// No pool machine says its engine forks: a fork that couldn't start is never taken.
		let refused = await runtime.forkRefusal(channel.id, 1, channel.repositoryId);
		expect([refused?.status, (await refused?.json())?.error]).toEqual([409, "fork-unavailable"]);
		let forker = await world.forker("forker");
		expect(await runtime.forkRefusal(channel.id, 1, channel.repositoryId)).toBeUndefined();
		let unknown = await runtime.forkRefusal(channel.id, 7, channel.repositoryId);
		expect([unknown?.status, (await unknown?.json())?.error]).toEqual([
			404,
			"saved-point-not-found",
		]);
		let elsewhere = await runtime.forkRefusal(channel.id, 1, "another-repository");
		expect([elsewhere?.status, (await elsewhere?.json())?.error]).toEqual([
			404,
			"fork-source-not-found",
		]);
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		// The fork's first wake names saved point 1's disk at the new chain's generation 0.
		await visit(fork);
		// The source's own Planner, asked for again, goes to the other machine.
		expect((await second.poll([])).planners).toEqual([expect.objectContaining({ id: channel.id })]);
		expect((await forker.poll([])).planners).toEqual([expect.objectContaining({ id: fork })]);
		let answer = await grant(forker, fork);
		expect(answer.status).toBe(200);
		let woken = await answer.json();
		expect(woken.chain).toBe("planner-0");
		expect(woken.turn).toBeUndefined();
		expect(woken.rollback).toBeUndefined();
		expect(woken.base.id).toBe(base.id);
		expect(
			verifySigned(woken.record, trustedKeys([signing.publicKey]), "record", Date.now()).fields,
		).toEqual({ document: fork, generation: 0, digest, helperKeyId: expect.any(String) });
		expect(woken.fork).toMatchObject({ chain: "planner-0", generation: 1 });
		expect(woken.fork.url).toBe(
			`https://chopinsnap.blob.core.windows.net/snapshots/${channel.repositoryId}/${channel.id}`,
		);
		// The source's files are read, never written, whatever the machine does with the credential.
		expect(new URLSearchParams(woken.fork.credential.sas).get("sp")).toBe("r");
		expect(new URLSearchParams(woken.credential.sas).get("sp")).toBe("rcw");
		// A fork's first wake never carries a memory record or memory key: memory never crosses documents.
		expect(JSON.stringify(woken)).not.toMatch(/memory/i);
	});

	it("names the guest base of the source's base in a fork's first wake record, as in every wake of a chain", async () => {
		let guestBase = "cd".repeat(32);
		let world = await forkable({ snapshotGuestBase: guestBase });
		let { runtime, channel, fork, grant, digest, signing, visit, second } = world;
		let forker = await world.forker("forker");
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		await visit(fork);
		expect((await second.poll([])).planners).toEqual([expect.objectContaining({ id: channel.id })]);
		expect((await forker.poll([])).planners).toEqual([expect.objectContaining({ id: fork })]);
		let answer = await grant(forker, fork);
		expect(answer.status).toBe(200);
		expect(
			verifySigned(
				(await answer.json()).record,
				trustedKeys([signing.publicKey]),
				"record",
				Date.now(),
			)
				.fields,
		).toEqual({
			document: fork,
			generation: 0,
			digest,
			helperKeyId: forker.helper!.keyId,
			guestBase,
		});
	});

	/** POOL_COPIER_SCALE_SET in these tests, and a VM of it as a copier pairs. */
	const COPIER_SET =
		"/subscriptions/sub/resourcegroups/pool/providers/microsoft.compute/virtualmachinescalesets/copiers";
	let copierVm = (name = `copiers_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`) =>
		`/subscriptions/sub/resourcegroups/pool/providers/microsoft.compute/virtualmachines/${name}`;

	/** The saved point a copier saves a fork's generation 1 as. */
	const COPIED_SNAPSHOT = `snap-${"c".repeat(32)}`;

	it("takes a copier only by its VM's scale set as the scaler said it, never by its name or label", async () => {
		let world = await forkable({ snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(6)) });
		let { runtime, channel, fork, send } = world;
		let claim = (copier: { token: string }) =>
			send("/api/connector/fork-copy", { bearer: copier.token, headers: CONNECTOR, body: {} });
		// Named as a copier set's member and labelled a copier, but a standalone VM, or one of another set.
		let standalone = await world.copier("standalone", { scaleSet: null });
		let otherSet = await world.copier("other-set", { scaleSet: `${COPIER_SET}-other` });
		// Neither counts as the pool's copier, so a fork of sealed files isn't taken.
		let refused = await runtime.forkRefusal(channel.id, 1, channel.repositoryId);
		expect([refused?.status, (await refused?.json())?.error]).toEqual([409, "fork-unavailable"]);
		let member = await world.copier("member");
		expect(await runtime.forkRefusal(channel.id, 1, channel.repositoryId)).toBeUndefined();
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		for (let machine of [standalone, otherSet]) {
			let answer = await claim(machine);
			expect([answer.status, (await answer.json()).error]).toEqual([409, "copier-required"]);
		}
		expect(await world.storage.machines.forkCopies(fork)).toEqual([]);
		let taken = await claim(member);
		expect([taken.status, typeof (await taken.json()).source.key.key]).toEqual([200, "string"]);
	});

	it("gives a copier no Planner, whatever its labels say", async () => {
		let world = await forkable({ snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(6)) });
		let { visit, fork, runtime, channel } = world;
		// A member of the copier set that doesn't say it is a copier, and an ordinary machine.
		let unlabelled = await world.copier("unlabelled", { labelled: false });
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		await visit(fork);
		expect((await unlabelled.poll([])).planners ?? []).toEqual([]);
		// The work it passed over goes to an ordinary machine.
		let ordinary = await world.machine("ordinary", {
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8,image:test-image" },
		});
		expect((await ordinary.poll([])).planners?.length).toBeGreaterThan(0);
	});

	it("gives a copier no build or investigation, whatever its labels say", async () => {
		let world = await forkable({ snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(6)) });
		let { send, channel, storage, second } = world;
		// The pool's other machine spent, a member of the copier set that doesn't say it is a copier is
		// the only one that could take work.
		expect(await storage.machines.spend(await testLease(storage), second.id, new Date())).toBe(
			true,
		);
		let unlabelled = await world.copier("unlabelled", { labelled: false });
		// An investigation waits in the pool's line, as a build does.
		let id = crypto.randomUUID();
		await send(`/api/documents/${channel.id}/experiments`, {
			login: "member",
			body: { id, brief: "Measure startup" },
		} as never);
		let started = await send(`/api/documents/${channel.id}/experiments/${id}/run`, {
			login: "member",
			body: {},
		} as never);
		expect(started.status).toBe(200);
		expect(await unlabelled.call("wait_for_work")).toMatchObject({ waiting: true });
		// The work it passed over goes to an ordinary machine.
		let ordinary = await world.machine("ordinary", {
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8,image:test-image" },
		});
		expect(await ordinary.call("wait_for_work")).toMatchObject({ id, kind: "experiment" });
	});

	it("takes no fork of sealed files where no copier set is configured, and says so", async () => {
		let world = await forkable({
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(6)),
			copierSet: undefined,
		});
		let { runtime, channel, send } = world;
		let labelled = await world.copier("labelled");
		let refused = await runtime.forkRefusal(channel.id, 1, channel.repositoryId);
		expect([refused?.status, (await refused?.json())?.message]).toEqual([
			409,
			"Chopin can't start a document from a saved point while snapshot encryption is on and this Chopin has no copier set: its operator sets POOL_COPIER_SCALE_SET to the scale set whose machines copy sealed saved points.",
		]);
		let answer = await send("/api/connector/fork-copy", {
			bearer: labelled.token,
			headers: CONNECTOR,
			body: {},
		});
		expect([answer.status, (await answer.json()).error]).toEqual([409, "copier-required"]);
	});

	it("copies a sealed fork's saved point on a copier alone, records it, and wakes the fork only once every copier is gone", async () => {
		let wrapper = localWrapper(new Uint8Array(32).fill(6));
		// The source's base names its guest base, which every signed record of the fork names too.
		let guestBase = "ef".repeat(32);
		let world = await forkable({ snapshotKeyWrapper: wrapper, snapshotGuestBase: guestBase });
		let { runtime, channel, fork, grant, visit, second, storage, send, signing, base, digest } =
			world;
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		// No copier in the pool: a fork of sealed files can't be made yet.
		let refused = await runtime.forkRefusal(channel.id, 1, channel.repositoryId);
		expect([refused?.status, (await refused?.json())?.error]).toEqual([409, "fork-unavailable"]);
		let copier = await world.copier("copier");
		expect(await runtime.forkRefusal(channel.id, 1, channel.repositoryId)).toBeUndefined();
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		// The fork's own Planner gets nothing while its saved point is being copied.
		await visit(fork);
		expect((await second.poll([])).planners).toEqual([expect.objectContaining({ id: channel.id })]);
		let other = await world.machine("other", {
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8,image:test-image" },
		});
		expect((await other.poll([])).planners).toEqual([expect.objectContaining({ id: fork })]);
		let waiting = await grant(other, fork);
		expect([waiting.status, (await waiting.json()).error]).toEqual([
			503,
			"snapshot-settlement-pending",
		]);
		// The copier takes the copy, with exactly what it needs.
		let claim = () =>
			send("/api/connector/fork-copy", { bearer: copier.token, headers: CONNECTOR, body: {} });
		let answer = await claim();
		expect(answer.status).toBe(200);
		let job = await answer.json();
		expect(Object.keys(job).sort()).toEqual([
			"base",
			"chain",
			"copy",
			"copyOf",
			"document",
			"expiresAt",
			"expiresInMs",
			"record",
			"source",
			"store",
			"turn",
		]);
		// An hour, by storage's clock, less what the answer took.
		expect(job.expiresInMs).toBeGreaterThan(59 * 60_000);
		expect(job.expiresInMs).toBeLessThanOrEqual(60 * 60_000);
		expect(JSON.stringify(job)).not.toMatch(/memory/i);
		let keys = new SnapshotKeys(wrapper, storage.machines);
		let b64 = async (opened: Promise<{ key: Uint8Array }>) =>
			Buffer.from((await opened).key).toString("base64url");
		expect(job.source.key.key).toBe(await b64(keys.key(lease, channel.id, "disk")));
		expect(job.store.key.key).toBe(await b64(keys.key(lease, fork, "disk")));
		expect(job.base.key.key).toBe(await b64(keys.baseKey(lease, channel.repositoryId)));
		expect(new URLSearchParams(job.source.credential.sas).get("sp")).toBe("r");
		expect(new URLSearchParams(job.store.credential.sas).get("sp")).toBe("rcw");
		expect(new URLSearchParams(job.base.credential.sas).get("sp")).toBe("r");
		expect(job.source.url.endsWith(`/${channel.repositoryId}/${channel.id}`)).toBe(true);
		expect(job.store.url.endsWith(`/${channel.repositoryId}/${fork}`)).toBe(true);
		expect(
			verifySigned(job.record, trustedKeys([signing.publicKey]), "record", Date.now()).fields,
		).toMatchObject({ document: fork, generation: 0, digest, guestBase });
		// It asks again: the same copy.
		expect((await (await claim()).json()).copy).toBe(job.copy);
		// It saves the saved point as the fork's generation 1, as its helper signs it for that copy.
		let attestation = (fields: Record<string, unknown>) =>
			copier.helper!.sign("checkpoint", Date.now() + 60_000, {
				document: fork,
				chain: job.chain,
				generation: 1,
				baseId: base.id,
				digest,
				turn: job.turn,
				...fields,
			});
		let copied = attestation({ copyOf: job.copyOf });
		let manifest = JSON.stringify(
			savedManifest({
				chain: job.chain,
				generation: 1,
				snapshotId: COPIED_SNAPSHOT,
				attestation: copied,
			}, base),
		);
		world.store.objects.set(`manifests/${COPIED_SNAPSHOT}.json`, manifest);
		let manifestSha256 = createHash("sha256").update(manifest).digest("hex");
		world.store.objects.set(
			`heads/${job.chain}.json`,
			JSON.stringify({
				version: 1,
				generation: 1,
				snapshotId: COPIED_SNAPSHOT,
				manifestKey: `manifests/${COPIED_SNAPSHOT}.json`,
				manifestSha256,
			}),
		);
		let report = await send("/api/connector/fork-copy/report", {
			bearer: copier.token,
			headers: CONNECTOR,
			body: {
				copy: job.copy,
				generation: 1,
				snapshot: COPIED_SNAPSHOT,
				manifestSha256,
				attestation: copied,
			},
		});
		expect([report.status, await report.json()]).toEqual([200, { generation: 1 }]);
		expect((await storage.machines.get(copier.id))?.spentAt).toBeInstanceOf(Date);
		// Recorded, but its copier's VM isn't gone yet: the fork still waits.
		let still = await grant(other, fork);
		expect([still.status, (await still.json()).error]).toEqual([
			503,
			"snapshot-settlement-pending",
		]);
		expect(await storage.machines.markMachineDeleted(lease, copier.id, new Date())).toBe(
			"recorded",
		);
		let woken = await grant(other, fork);
		expect(woken.status).toBe(200);
		let wake = await woken.json();
		expect(
			verifySigned(wake.record, trustedKeys([signing.publicKey]), "record", Date.now()).fields,
		).toMatchObject({ document: fork, generation: 1, digest, guestBase });
		expect(wake.encryption.disk.key).toBe(job.store.key.key);
		expect(wake.fork).toBeUndefined();
	});

	it("refuses a copy whose checkpoint doesn't name the saved point it copied, spending the copier, and any copy field elsewhere", async () => {
		let world = await forkable({ snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(6)) });
		let { runtime, channel, fork, send, storage, base, digest } = world;
		let copier = await world.copier("copier");
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		let job = await (await send("/api/connector/fork-copy", {
			bearer: copier.token,
			headers: CONNECTOR,
			body: {},
		})).json();
		// A copier's checkpoint without the copy it made is no copy.
		let unnamed = copier.helper!.sign("checkpoint", Date.now() + 60_000, {
			document: fork,
			chain: job.chain,
			generation: 1,
			baseId: base.id,
			digest,
			turn: job.turn,
		});
		// The store holds that very save as the fork's head: only the missing copy refuses it.
		let manifest = JSON.stringify(
			savedManifest({
				chain: job.chain,
				generation: 1,
				snapshotId: COPIED_SNAPSHOT,
				attestation: unnamed,
			}, base),
		);
		world.store.objects.set(`manifests/${COPIED_SNAPSHOT}.json`, manifest);
		let manifestSha256 = createHash("sha256").update(manifest).digest("hex");
		world.store.objects.set(
			`heads/${job.chain}.json`,
			JSON.stringify({
				version: 1,
				generation: 1,
				snapshotId: COPIED_SNAPSHOT,
				manifestKey: `manifests/${COPIED_SNAPSHOT}.json`,
				manifestSha256,
			}),
		);
		let report = await send("/api/connector/fork-copy/report", {
			bearer: copier.token,
			headers: CONNECTOR,
			body: {
				copy: job.copy,
				generation: 1,
				snapshot: COPIED_SNAPSHOT,
				manifestSha256,
				attestation: unnamed,
			},
		});
		expect([report.status, (await report.json()).error]).toEqual([409, "fork-copy-refused"]);
		expect((await storage.machines.get(copier.id))?.spentAt).toBeInstanceOf(Date);
		expect(await storage.machines.forkCopies(fork)).toMatchObject([{ outcome: "failed" }]);
		// A spent copier copies nothing again; a machine outside the copier set takes no copy.
		expect(
			(await send("/api/connector/fork-copy", {
				bearer: copier.token,
				headers: CONNECTOR,
				body: {},
			}))
				.status,
		).toBe(409);
		let plain = await send("/api/connector/fork-copy", {
			bearer: world.second.token,
			headers: CONNECTOR,
			body: {},
		});
		expect([plain.status, (await plain.json()).error]).toEqual([409, "copier-required"]);
	});

	/**
	 * A sealed fork with a copier holding its copy: the job it was handed, and the report of the fork's
	 * generation 1 it saved, as its helper signed it and the store holds it.
	 */
	async function copying(world: Awaited<ReturnType<typeof forkable>>) {
		let { runtime, channel, fork, send, base, digest } = world;
		let copier = await world.copier("copier");
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		let claim = () =>
			send("/api/connector/fork-copy", { bearer: copier.token, headers: CONNECTOR, body: {} });
		let answer = await claim();
		expect(answer.status).toBe(200);
		let job = await answer.json();
		let attestation = copier.helper!.sign("checkpoint", Date.now() + 60_000, {
			document: fork,
			chain: job.chain,
			generation: 1,
			baseId: base.id,
			digest,
			turn: job.turn,
			copyOf: job.copyOf,
		});
		let manifest = JSON.stringify(
			savedManifest(
				{ chain: job.chain, generation: 1, snapshotId: COPIED_SNAPSHOT, attestation },
				base,
			),
		);
		world.store.objects.set(`manifests/${COPIED_SNAPSHOT}.json`, manifest);
		let manifestSha256 = createHash("sha256").update(manifest).digest("hex");
		world.store.objects.set(
			`heads/${job.chain}.json`,
			JSON.stringify({
				version: 1,
				generation: 1,
				snapshotId: COPIED_SNAPSHOT,
				manifestKey: `manifests/${COPIED_SNAPSHOT}.json`,
				manifestSha256,
			}),
		);
		let report = () =>
			send("/api/connector/fork-copy/report", {
				bearer: copier.token,
				headers: CONNECTOR,
				body: {
					copy: job.copy,
					generation: 1,
					snapshot: COPIED_SNAPSHOT,
					manifestSha256,
					attestation,
				},
			});
		return { copier, job, claim, report };
	}

	/** Revokes, as an operator would, the signer of the source's saved point 1. */
	async function revokeSourceSigner(world: Awaited<ReturnType<typeof forkable>>) {
		let lease = (await world.storage.leases.acquire("writer", "test", 60_000))!;
		let saved = (await world.storage.machines.snapshotGenerations(world.channel.id))!.generations
			.find(found => found.generation === 1)!;
		await world.storage.machines.revokeSnapshotSigner(lease, saved.signerMachineId, new Date());
	}

	const SOURCE_SIGNER_REVOKED =
		"An operator revoked the machine that signed the saved point this copy is for, so Chopin doesn't copy it.";

	it("records no copy of a saved point whose signer an operator revoked while it was copied, and the fork's wake says why", async () => {
		let world = await forkable({ snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(6)) });
		let { fork, storage, send, visit, second } = world;
		let { copier, report } = await copying(world);
		await revokeSourceSigner(world);
		let refused = await report();
		expect([refused.status, await refused.json()]).toEqual([409, {
			error: "fork-copy-ended",
			message: SOURCE_SIGNER_REVOKED,
		}]);
		expect(await storage.machines.forkCopies(fork)).toMatchObject([{ outcome: "failed" }]);
		expect((await storage.machines.get(copier.id))?.spentAt).toBeInstanceOf(Date);
		let kept = await storage.machines.editSnapshots(
			(await storage.leases.acquire("writer", "test", 60_000))!,
			fork,
			undefined,
			view => ({ result: view.state }),
		);
		expect([kept?.head, kept?.fork?.document]).toEqual([undefined, world.channel.id]);
		// No copier takes it again, and its Planner is told why it can't start, never kept waiting.
		let next = await world.copier("next");
		expect(
			(await send("/api/connector/fork-copy", { bearer: next.token, headers: CONNECTOR, body: {} }))
				.status,
		).toBe(204);
		await visit(fork);
		expect((await second.poll([])).planners).toEqual([
			expect.objectContaining({ id: world.channel.id }),
		]);
		let other = await world.machine("other", {
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8,image:test-image" },
		});
		expect((await other.poll([])).planners).toEqual([expect.objectContaining({ id: fork })]);
		let wake = await world.grant(other, fork);
		expect([wake.status, (await wake.json()).error]).toEqual([409, "snapshot-signer-revoked"]);
	});

	it("hands a copier nothing more once the saved point's signer is revoked, and ends its copy", async () => {
		let world = await forkable({ snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(6)) });
		let { fork, storage } = world;
		let { copier, claim } = await copying(world);
		await revokeSourceSigner(world);
		let again = await claim();
		let said = await again.text();
		expect([again.status, JSON.parse(said)]).toEqual([409, {
			error: "fork-copy-ended",
			message: SOURCE_SIGNER_REVOKED,
		}]);
		expect(said).not.toContain("key");
		expect(await storage.machines.forkCopies(fork)).toMatchObject([{ outcome: "failed" }]);
		expect((await storage.machines.get(copier.id))?.spentAt).toBeInstanceOf(Date);
	});

	it("hands a copier nothing where the saved point's signer is revoked while its keys open", async () => {
		let local = localWrapper(new Uint8Array(32).fill(6));
		let opened: (() => Promise<void>) | undefined;
		let world = await forkable({
			snapshotKeyWrapper: {
				...local,
				unwrap: async (wrapped, wrapperId, context) => {
					let key = await local.unwrap(wrapped, wrapperId, context);
					await opened?.();
					return key;
				},
			},
		});
		let { runtime, channel, fork, send, storage } = world;
		let copier = await world.copier("copier");
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		opened = async () => {
			opened = undefined;
			await revokeSourceSigner(world);
		};
		let claim = await send("/api/connector/fork-copy", {
			bearer: copier.token,
			headers: CONNECTOR,
			body: {},
		});
		let said = await claim.text();
		expect(opened).toBeUndefined();
		expect([claim.status, JSON.parse(said)]).toEqual([409, {
			error: "fork-copy-ended",
			message: SOURCE_SIGNER_REVOKED,
		}]);
		expect(said).not.toContain("key");
		expect(await storage.machines.forkCopies(fork)).toMatchObject([{ outcome: "failed" }]);
	});

	it("hands a copier no key once its last check has passed: a signer revoked after it, or a copy with no time left, gets nothing", async () => {
		let world = await forkable({ snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(6)) });
		let { runtime, channel, fork, send, storage, machines } = world;
		let copier = await world.copier("copier");
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		// Any read of the machine's token once the answer is decided revokes the saved point's signer
		// first: a key that went out then would have gone out after its signer was revoked.
		let revokedAfter = false;
		let current = machines.current.bind(machines);
		machines.current = async (id: string) => {
			revokedAfter = true;
			await revokeSourceSigner(world);
			return current(id);
		};
		let claim = () =>
			send("/api/connector/fork-copy", { bearer: copier.token, headers: CONNECTOR, body: {} });
		let first = await claim();
		let job = await first.json();
		expect([first.status, revokedAfter]).toEqual([200, false]);
		expect(job.source.key.key).toEqual(expect.any(String));
		machines.current = current;
		// Its time all but gone by storage's clock by the time its last check answers: nothing goes out.
		let open = storage.machines.openCopy.bind(storage.machines);
		storage.machines.openCopy = async (...args: Parameters<typeof open>) => {
			let found = await open(...args);
			await Bun.sleep(20);
			return found && { ...found, leftMs: 5 };
		};
		let late = await claim();
		let said = await late.text();
		expect([late.status, JSON.parse(said).error]).toEqual([409, "fork-copy-ended"]);
		expect(said).not.toContain("key");
		storage.machines.openCopy = open;
		expect(await storage.machines.forkCopies(fork)).toMatchObject([{ outcome: "expired" }]);
	});

	it("records nothing from a copier whose token another server replaced while its report was checked", async () => {
		let world = await forkable({ snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(6)) });
		let { fork, storage } = world;
		let { copier, report } = await copying(world);
		let elsewhere = new Machines(storage, () => new Date(Date.now() + 60_000), {
			key: new Uint8Array(32).fill(7),
		});
		// The token is replaced once the report's copy has been read, before it is recorded.
		let open = storage.machines.openCopy.bind(storage.machines);
		storage.machines.openCopy = async (...args: Parameters<typeof open>) => {
			storage.machines.openCopy = open;
			let found = await open(...args);
			let issued = await elsewhere.issueToken(await elsewhere.current(copier.id));
			if (!("token" in issued)) throw new Error("no new token");
			await elsewhere.authenticate(issued.token);
			return found;
		};
		let answer = await report();
		expect([answer.status, (await answer.json()).error]).toEqual([401, "machine-revoked"]);
		let kept = await storage.machines.editSnapshots(
			(await storage.leases.acquire("writer", "test", 60_000))!,
			fork,
			undefined,
			view => ({ result: view.state }),
		);
		expect([kept?.head, kept?.fork?.document]).toEqual([undefined, world.channel.id]);
		// Still open, for its time to end it.
		expect((await storage.machines.forkCopies(fork)).map(copy => copy.outcome)).toEqual([
			undefined,
		]);
	});

	it("hands no key to a machine that doesn't say it keeps keys in memory alone, with encryption on", async () => {
		let local = localWrapper(new Uint8Array(32).fill(6));
		let unwrapped = 0;
		let world = await forkable({
			snapshotKeyWrapper: {
				...local,
				unwrap: async (wrapped, wrapperId, context) => {
					unwrapped++;
					return await local.unwrap(wrapped, wrapperId, context);
				},
			},
		});
		let { runtime, channel, fork, send, second, visit } = world;
		let unfit = { ...CONNECTOR, [CONNECTOR_SNAPSHOT_KEYS_HEADER]: "" };
		let said =
			"This pool machine doesn't keep Chopin's encryption keys in memory alone: its swap is on, it has no private folder in memory to hand them over in, or its snapshot engine can't read them from files. Chopin hands it no key.";
		await visit();
		expect((await second.poll([])).planners).toEqual([expect.objectContaining({ id: channel.id })]);
		// Counted from here: what the saved point's own save opened is no key handed to this machine.
		unwrapped = 0;
		let wake = await send("/api/connector/snapshot-store", {
			bearer: second.token,
			headers: unfit,
			body: { planner: await second.credential() },
		});
		expect([wake.status, await wake.json()]).toEqual([409, {
			error: "snapshot-keys-unfit",
			message: said,
		}]);
		let copier = await world.copier("copier");
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		let claim = await send("/api/connector/fork-copy", {
			bearer: copier.token,
			headers: unfit,
			body: {},
		});
		expect([claim.status, (await claim.json()).error]).toEqual([409, "snapshot-keys-unfit"]);
		// Nothing was leased to it, and no key was opened for either.
		expect(await world.storage.machines.forkCopies(fork)).toEqual([]);
		expect(unwrapped).toBe(0);
		// A fit copier is handed its keys.
		let fit = await send("/api/connector/fork-copy", {
			bearer: copier.token,
			headers: CONNECTOR,
			body: {},
		});
		expect([fit.status, typeof (await fit.json()).source.key.key]).toEqual([200, "string"]);
		expect(unwrapped).toBeGreaterThan(0);
	});

	it("hands nothing to a copier whose token changed while its keys open", async () => {
		let local = localWrapper(new Uint8Array(32).fill(6));
		let opened: (() => Promise<void>) | undefined;
		let world = await forkable({
			snapshotKeyWrapper: {
				...local,
				unwrap: async (wrapped, wrapperId, context) => {
					let key = await local.unwrap(wrapped, wrapperId, context);
					await opened?.();
					return key;
				},
			},
		});
		let { runtime, channel, fork, send, storage } = world;
		let copier = await world.copier("copier");
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		// Another server replaces the copier's token while Key Vault answers.
		let elsewhere = new Machines(storage, () => new Date(Date.now() + 60_000), {
			key: new Uint8Array(32).fill(7),
		});
		opened = async () => {
			opened = undefined;
			let issued = await elsewhere.issueToken(await elsewhere.current(copier.id));
			if (!("token" in issued)) throw new Error("no new token");
			await elsewhere.authenticate(issued.token);
		};
		let claim = await send("/api/connector/fork-copy", {
			bearer: copier.token,
			headers: CONNECTOR,
			body: {},
		});
		let said = await claim.text();
		expect(opened).toBeUndefined();
		expect([claim.status, JSON.parse(said).error]).toEqual([401, "machine-revoked"]);
		expect(said).not.toContain("key");
	});

	it("hands a copy asked for again nothing once its starter can't be confirmed to read the repository", async () => {
		let world = await forkable({ snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(6)) });
		let { fork, storage } = world;
		let { copier, claim } = await copying(world);
		// Between the first answer and the copier asking again, the starter is someone Chopin can't
		// confirm any more, as after they lost the repository.
		await storage.machines.editSnapshots(
			(await storage.leases.acquire("writer", "test", 60_000))!,
			fork,
			undefined,
			view => ({
				result: undefined,
				state: { ...view.state!, fork: { ...view.state!.fork!, by: "U_gone" } },
			}),
		);
		let again = await claim();
		let said = await again.text();
		expect([again.status, JSON.parse(said)]).toEqual([409, {
			error: "fork-copy-ended",
			message:
				"Chopin couldn't confirm that the person who started this fork can still read its repository, so it ended this copy.",
		}]);
		expect(said).not.toContain("key");
		expect(await storage.machines.forkCopies(fork)).toMatchObject([{ outcome: "failed" }]);
		expect((await storage.machines.get(copier.id))?.spentAt).toBeInstanceOf(Date);
	});

	it("copies nothing for a fork whose starter Chopin can't confirm still reads the repository, and says so", async () => {
		let world = await forkable({ snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(6)) });
		let { runtime, channel, fork, send, notices } = world;
		let copier = await world.copier("copier");
		// Started by someone Chopin no longer knows: their access can't be read, so nothing is copied.
		expect(await runtime.startFork(fork, channel.id, 1, "U_gone")).toBeUndefined();
		let claim = await send("/api/connector/fork-copy", {
			bearer: copier.token,
			headers: CONNECTOR,
			body: {},
		});
		expect(claim.status).toBe(204);
		expect(notices).toContainEqual([
			fork,
			"Chopin couldn't confirm that the person who started this document can still read the repository it started from, so it doesn't copy the saved point yet. Reset the Planner to start it from the repository's base instead.",
		]);
	});

	it("takes no fork while the only pool machine that can fork is spent", async () => {
		let world = await forkable();
		let { runtime, channel, storage } = world;
		let forker = await world.forker("forker");
		expect(await runtime.forkRefusal(channel.id, 1, channel.repositoryId)).toBeUndefined();
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		expect(await storage.machines.spend(lease, forker.id, new Date())).toBe(true);
		let refused = await runtime.forkRefusal(channel.id, 1, channel.repositoryId);
		expect([refused?.status, (await refused?.json())?.error]).toEqual([409, "fork-unavailable"]);
	});

	it("keeps a fork's Planner waiting, and says why, while snapshot images are off", async () => {
		let { runtime, storage, channel, first, notices } = await pooled();
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		// The source saved point 1 while images were on.
		await storage.machines.editSnapshots(lease, channel.id, undefined, () => ({
			result: undefined,
			state: {
				chain: "planner-0",
				machineId: first.id,
				baseId: crypto.randomUUID(),
				head: {
					generation: 1,
					baseId: crypto.randomUUID(),
					digest: "d".repeat(64),
					turn: "turn-1",
					signerKeyId: "key",
					signerMachineId: first.id,
					recordedAt: Date.now(),
					attestationFingerprint: "f".repeat(64),
					snapshotId: `snap-${"1".repeat(32)}`,
					manifestSha256: "1".repeat(64),
				},
			},
		}));
		let fork = crypto.randomUUID();
		await storage.channels.create({
			id: fork,
			repositoryId: channel.repositoryId,
			repositoryOwner: channel.repositoryOwner,
			repositoryName: channel.repositoryName,
			title: "Started from a saved point",
			createdBy: channel.createdBy,
			now: new Date(),
		});
		expect(await storage.machines.startFork(lease, fork, channel.id, 1)).toBe("forked");
		let said =
			"This document starts from another document's saved point, which needs snapshot images, and they are off on this server. Its Planner starts once they are back on; to start it from the repository's base instead, reset the Planner.";
		let edits = spyOn(storage.machines, "editSnapshots");
		try {
			expect(await runtime.runnerSnapshotStart(fork, first.id)).toBe(said);
			expect(await runtime.runnerSnapshotStart(channel.id, first.id)).toBeUndefined();
			expect(edits).toHaveBeenCalledTimes(0);
		} finally {
			edits.mockRestore();
		}
		expect(notices).toContainEqual([fork, said]);
	});

	it("records legacy mode once via editSnapshots on first attach with snapshot images on, then reconnects and runnerSaving skip editSnapshots", async () => {
		let { runtime, channel, machine, storage } = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
		});
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		let runner = await machine("pool-legacy");
		await storage.machines.lease(lease, runner.id, {
			key: runnerKey(channel.id, "U_member"),
			document: channel.id,
			userId: "U_member",
		}, new Date());
		let edits = spyOn(storage.machines, "editSnapshots");
		try {
			// First attach with snapshotImages on and unset mode falls through to fenced editSnapshots once.
			expect(await runtime.runnerSnapshotStart(channel.id, runner.id)).toBeUndefined();
			expect(edits).toHaveBeenCalledTimes(1);
			expect((await storage.machines.get(runner.id))?.snapshotMode).toEqual({
				chain: "planner-0",
				kind: "legacy",
			});
			// Subsequent reconnects and runnerSaving read snapshotAttachState without calling editSnapshots.
			edits.mockClear();
			expect(await runtime.runnerSnapshotStart(channel.id, runner.id)).toBeUndefined();
			expect(await runtime.runnerSaving(channel.id, runner.id)).toEqual({
				snapshotChain: "planner-0",
			});
			expect(edits).toHaveBeenCalledTimes(0);
		} finally {
			edits.mockRestore();
		}
	});

	it("refuses a fork's first wake once an operator revokes the machine that signed the saved point it starts from", async () => {
		let world = await forkable();
		let { runtime, channel, fork, grant, visit, second, send, first } = world;
		let forker = await world.forker("forker");
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		expect(
			(await send(`/api/pool/machines/${first.id}/revoke`, { login: "member", body: {} })).status,
		).toBe(200);
		await visit(fork);
		expect((await second.poll([])).planners).toEqual([expect.objectContaining({ id: channel.id })]);
		expect((await forker.poll([])).planners).toEqual([expect.objectContaining({ id: fork })]);
		let answer = await grant(forker, fork);
		let body = await answer.json();
		expect([answer.status, body.error]).toEqual([409, "snapshot-signer-revoked"]);
		expect(body.fork).toBeUndefined();
		expect(body.record).toBeUndefined();
	});

	it("refuses a fork's first wake when the machine that signed its saved point is revoked as the recipient's standing is read the last time", async () => {
		let world = await forkable();
		let { runtime, channel, fork, grant, visit, second, send, first, storage } = world;
		let forker = await world.forker("forker");
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		await visit(fork);
		expect((await second.poll([])).planners).toEqual([expect.objectContaining({ id: channel.id })]);
		expect((await forker.poll([])).planners).toEqual([expect.objectContaining({ id: fork })]);
		let standing = storage.plannerCredentials.standing.bind(storage.plannerCredentials);
		let reads = 0;
		storage.plannerCredentials.standing = async (...args) => {
			// The last read, after the wake's write: the saved point's signer is revoked as it starts.
			if (++reads === 2) {
				expect(
					(await send(`/api/pool/machines/${first.id}/revoke`, { login: "member", body: {} }))
						.status,
				).toBe(200);
			}
			return standing(...args);
		};
		let answer = await grant(forker, fork);
		expect(reads).toBe(2);
		let body = await answer.json();
		expect([answer.status, body.error]).toEqual([409, "snapshot-signer-revoked"]);
		expect(body.fork).toBeUndefined();
		expect(body.record).toBeUndefined();
	});

	it("gives a fork's first wake only to a machine whose engine forks, and refuses forks of encrypted saved files", async () => {
		let world = await forkable();
		let { runtime, channel, fork, grant, visit, second } = world;
		let forker = await world.forker("forker");
		expect(await runtime.startFork(fork, channel.id, 1, "U_member")).toBeUndefined();
		await visit(fork);
		expect((await forker.poll([])).planners).toEqual([expect.objectContaining({ id: channel.id })]);
		expect((await second.poll([])).planners).toEqual([expect.objectContaining({ id: fork })]);
		let answer = await grant(second, fork);
		expect([answer.status, (await answer.json()).error]).toEqual([
			409,
			"snapshot-fork-unsupported",
		]);
		// The pool went back to an image whose engine can't fork: the Planner is told, never left waiting.
		let rolledBack = await forkable();
		expect(await rolledBack.runtime.startFork(rolledBack.fork, rolledBack.channel.id, 1, "member"))
			.toBeUndefined();
		let plain = await rolledBack.machine("plain", {
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8,image:test-image" },
		});
		await rolledBack.visit(rolledBack.fork);
		expect((await rolledBack.second.poll([])).planners).toEqual([
			expect.objectContaining({ id: rolledBack.channel.id }),
		]);
		expect((await plain.poll([])).planners).toEqual([
			expect.objectContaining({ id: rolledBack.fork }),
		]);
		let stuck = await rolledBack.grant(plain, rolledBack.fork);
		let said =
			"No pool machine can start this Planner from the saved point it was made from now. Ask your Chopin operator to update the pool machines' image, or reset the Planner to start again from the repository's base.";
		expect([stuck.status, await stuck.json()]).toEqual([409, {
			error: "snapshot-fork-unavailable",
			message: said,
		}]);
		expect(rolledBack.notices).toContainEqual([rolledBack.fork, said]);
		// Files sealed while encryption was on, which is off now, can't be read for a fork either.
		await world.storage.machines.editSnapshots(
			(await world.storage.leases.acquire("writer", "test", 60_000))!,
			channel.id,
			undefined,
			view => ({ result: undefined, state: { ...view.state!, sealed: true as const } }),
		);
		let sealedSource = await runtime.forkRefusal(channel.id, 1, channel.repositoryId);
		expect([sealedSource?.status, (await sealedSource?.json())?.message]).toEqual([
			409,
			"Chopin can't start a document from that saved point: its files were saved with snapshot encryption on, which is off now.",
		]);
		let encrypted = await forkable({
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(3)),
		});
		await encrypted.forker("forker");
		let refused = await encrypted.runtime.forkRefusal(
			encrypted.channel.id,
			1,
			encrypted.channel.repositoryId,
		);
		expect([refused?.status, (await refused?.json())?.message]).toEqual([
			409,
			"Chopin can't start a document from a saved point while snapshot encryption is on and the pool has no copier: a machine of its copier set copies sealed saved points. Its operator adds the copier set.",
		]);
	});

	it("tells a person that saved points need snapshot images, which are off, and refuses saved point 0", async () => {
		let { send, channel } = await pooled();
		let listed = await send(`/api/channels/${channel.id}/agent/saved-points`, { login: "member" });
		let restored = await send(`/api/channels/${channel.id}/agent/rollback`, {
			login: "member",
			body: { generation: 1 },
		});
		for (let answer of [listed, restored]) {
			expect([answer.status, await answer.json()]).toEqual([404, {
				error: "snapshot-images-off",
				message:
					"Snapshot images are off on this Chopin, so its Planners keep no saved points. Ask its operator to set SNAPSHOT_IMAGES=on as well as SNAPSHOT_STORE_URL.",
			}]);
		}
		let images = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: fakeSnapshotStore(),
		});
		let zero = await images.send(`/api/channels/${images.channel.id}/agent/rollback`, {
			login: "member",
			body: { generation: 0 },
		});
		expect(zero.status).toBe(400);
		expect((await zero.json()).message).toContain("at least 1");
	});

	it("changes nothing for a report of a restore a writer has since replaced, and the replacement stands", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
		});
		let { second, send, storage, channel } = world;
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		let { grant } = await savePoolImage(world, store.objects);
		// Two later saved points, recorded as the head moved on.
		for (let generation of [2, 3]) {
			await storage.machines.editSnapshots(lease, channel.id, undefined, view => ({
				result: undefined,
				state: {
					...view.state!,
					head: {
						...view.state!.head!,
						generation,
						snapshotId: `snap-${String(generation).repeat(32)}`,
					},
				},
			}));
		}
		let restore = (generation: number) =>
			send(`/api/channels/${channel.id}/agent/rollback`, { login: "member", body: { generation } });
		expect((await restore(1)).status).toBe(202);
		await second.poll([]);
		let wake = await (await grant(second)).json();
		expect(wake.rollback).toEqual({ head: 3 });
		// Restoring saved point 1 is under way when a writer asks for saved point 2 instead.
		expect((await restore(2)).status).toBe(202);
		let stale = await send("/api/connector/snapshot-store/rollback", {
			bearer: second.token,
			headers: CONNECTOR,
			body: { planner: await second.credential(), from: 1, generation: 4 },
		});
		expect([stale.status, (await stale.json()).error]).toEqual([409, "snapshot-rollback-changed"]);
		let listed = await (await send(`/api/channels/${channel.id}/agent/saved-points`, {
			login: "member",
		})).json();
		expect([listed.latest, listed.restoring]).toEqual([3, 2]);
	});

	it("holds a Planner's wake that arrives while its document's saved files are being cleaned, and hands it out once the cleanup ends", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
		});
		let { second, storage, channel } = world;
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		let { grant } = await savePoolImage(world, store.objects);
		let begun = await storage.machines.beginDocumentCollection(
			lease,
			channel.repositoryId,
			channel.id,
		);
		if (begun === "busy") throw new Error("the cleanup didn't begin");
		await second.poll([]);
		let held = await grant(second);
		expect([held.status, (await held.json()).error]).toEqual([503, "snapshot-settlement-pending"]);
		await storage.machines.endCollection(lease, begun.epoch);
		expect((await grant(second)).status).toBe(200);
	});

	for (
		let result of [
			"same saved point",
			"different files",
			"another signed record",
			"the source's attestation",
			"another saved point restored",
		] as const
	) {
		it(`restores a saved point a writer asks for at the Planner's next wake, with ${result}`, async () => {
			let signing = snapshotTestKey();
			let store = fakeSnapshotStore();
			let objects = store.objects;
			let world = await pooled(undefined, {
				snapshotImages: { signing, openssl: "openssl" },
				snapshotStore: store,
			});
			let { second, send, notices, server, storage, channel } = world;
			let { grant, digest, base, chain, source } = await savePoolImage(world, objects);
			let head = (
				manifest: { generation: number; snapshotId: string; [field: string]: unknown },
			) => {
				let text = JSON.stringify(manifest);
				let key = `manifests/${manifest.snapshotId}.json`;
				objects.set(key, text);
				objects.set(
					`heads/${chain}.json`,
					JSON.stringify({
						version: 1,
						generation: manifest.generation,
						snapshotId: manifest.snapshotId,
						manifestKey: key,
						manifestSha256: createHash("sha256").update(text).digest("hex"),
					}),
				);
				return text;
			};
			head(source);
			// The second machine wakes the Planner from saved point 1 and saves its next turn as 2.
			await second.poll([]);
			expect((await grant(second)).status).toBe(200);
			let link = await ranOneTurn(server, second, channel.id, false);
			let turn = (await storage.machines.get(second.id))?.plannerTurnId;
			let snapshot = "snap-" + "b".repeat(32);
			let attestation = second.helper!.sign("checkpoint", Date.now() + 60_000, {
				document: channel.id,
				chain,
				generation: 2,
				baseId: base.id,
				digest: "f".repeat(64),
				turn: turn!,
			});
			let saved = {
				...savedManifest({ chain, generation: 2, snapshotId: snapshot, attestation }, base),
				diff: { chunks: [{ dataKey: "later" }] },
				blobs: ["later"],
			};
			head(saved);
			link.send({
				type: "flushed",
				session: "planner-session",
				turn,
				flushed: true,
				generation: 2,
				snapshot,
				attestation,
			});
			for (let i = 0; i < 20 && !(await storage.machines.get(second.id))?.plannerSaved; i++) {
				await Bun.sleep(5);
			}
			let points = async () =>
				await (await send(`/api/channels/${channel.id}/agent/saved-points`, { login: "member" }))
					.json();
			expect(await points()).toMatchObject({
				savedPoints: [{ generation: 1, turn: expect.any(String) }, { generation: 2 }],
				latest: 2,
			});
			let restore = (generation: number) =>
				send(`/api/channels/${channel.id}/agent/rollback`, {
					login: "member",
					body: { generation },
				});
			let unknown = await restore(7);
			expect([unknown.status, (await unknown.json()).error]).toEqual([
				404,
				"saved-point-not-found",
			]);
			expect([(await restore(2)).status, (await points()).restoring]).toEqual([200, undefined]);
			let asked = await restore(1);
			expect([asked.status, await asked.json()]).toEqual([202, { restoring: 1 }]);
			expect((await points()).restoring).toBe(1);
			link.socket.close();
			await link.closed;
			// The runner it was asked on is let go; the next wake, on another machine, restores 1.
			await second.lose();
			world.skew.ms += POOL_RUNNER_RECOVERY_MS + 1000;
			let receiver = await world.machine("next-wake");
			await world.visit();
			await receiver.poll([]);
			let wake = await grant(receiver);
			expect(wake.status).toBe(200);
			let woken = await wake.json();
			expect(woken.rollback).toEqual({ head: 2 });
			expect(
				verifySigned(woken.record, trustedKeys([signing.publicKey]), "record", Date.now()).fields,
			)
				.toMatchObject({ generation: 1, digest });
			// The engine publishes saved point 1 again as generation 3, with no attestation of its own,
			// and the machine says so.
			let restored = restoredManifest(source, {
				generation: 3,
				snapshotId: "snap-" + "c".repeat(32),
				rolledBackFromGeneration: result === "another saved point restored" ? 2 : 1,
			});
			head({
				...restored,
				...(result === "different files" ? { diff: { chunks: [{ dataKey: "later" }] } } : {}),
				...(result === "another signed record" ? { attestation } : {}),
				...(result === "the source's attestation" ? { attestation: source.attestation } : {}),
			});
			let finish = (from = 1) =>
				receiver.credential().then(planner =>
					send("/api/connector/snapshot-store/rollback", {
						bearer: receiver.token,
						headers: CONNECTOR,
						body: { planner, from, generation: 3 },
					})
				);
			let alias = (body: object) =>
				receiver.credential().then(planner =>
					send("/api/connector/snapshot-store/alias", {
						bearer: receiver.token,
						headers: CONNECTOR,
						body: { planner, ...body },
					})
				);
			let finished = await finish();
			if (result !== "same saved point") {
				expect([finished.status, (await finished.json()).error]).toEqual([
					409,
					"snapshot-rollback-unavailable",
				]);
				expect(await points()).toMatchObject({ latest: 2 });
				expect((await points()).restoring).toBeUndefined();
				expect(notices.at(-1)?.[1]).toContain("couldn't verify the restored files");
				if (result !== "different files") return;
				// Chopin's head is 2 and the store's is the restore it refused, 3. The next wake isn't
				// stuck: it publishes saved point 2 again past 3, as for any save Chopin never accepted,
				// and Chopin records that.
				let next = await grant(receiver);
				expect([next.status, (await next.json()).rollback]).toEqual([200, undefined]);
				let begin = await alias({ action: "begin" });
				expect([begin.status, await begin.json()]).toMatchObject([200, {
					fromGeneration: 2,
					generation: 4,
				}]);
				head(
					restoredManifest(saved, {
						generation: 4,
						snapshotId: "snap-" + "d".repeat(32),
						rolledBackFromGeneration: 2,
					}),
				);
				expect((await alias({ action: "finish", generation: 4 })).status).toBe(200);
				expect(await points()).toMatchObject({ latest: 4 });
				return;
			}
			expect([finished.status, await finished.json()]).toEqual([200, { generation: 3 }]);
			// The same report again gets the same answer.
			expect((await finish()).status).toBe(200);
			expect(await points()).toMatchObject({
				savedPoints: [{ generation: 1 }, { generation: 2 }, { generation: 3, restoredFrom: 1 }],
				latest: 3,
			});
			expect((await points()).restoring).toBeUndefined();
			expect(notices.at(-1)?.[1]).toContain("restored to saved point 1, from");
			let again = await grant(receiver);
			expect(
				verifySigned(
					(await again.json()).record,
					trustedKeys([signing.publicKey]),
					"record",
					Date.now(),
				)
					.fields,
			).toMatchObject({ generation: 3, digest });
			// The restored saved point is one like any other: where the store holds a later save Chopin
			// never accepted, the next wake publishes 3 again past it, as the engine wrote 3.
			head({
				...savedManifest({
					chain,
					generation: 4,
					snapshotId: "snap-" + "e".repeat(32),
					attestation: source.attestation,
				}, base),
				blobs: ["unaccepted"],
			});
			let begin = await alias({ action: "begin" });
			expect([begin.status, await begin.json()]).toMatchObject([200, {
				fromGeneration: 3,
				generation: 5,
			}]);
			head(
				restoredManifest(source, {
					generation: 5,
					snapshotId: "snap-" + "f".repeat(32),
					rolledBackFromGeneration: 3,
				}),
			);
			expect((await alias({ action: "finish", generation: 5 })).status).toBe(200);
			expect(await points()).toMatchObject({ latest: 5 });
		});
	}

	it("blocks a wake after the operator revokes the helper that signed its saved files", async () => {
		let signing = snapshotTestKey();
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing, openssl: "openssl" },
			snapshotStore: store,
		});
		let { first, second, send } = world;
		let { grant, digest } = await savePoolImage(world, store.objects);
		await second.poll([]);
		let wake = await grant(second);
		expect(wake.status).toBe(200);
		expect(
			verifySigned(
				(await wake.json()).record,
				trustedKeys([signing.publicKey]),
				"record",
				Date.now(),
			).fields,
		)
			.toMatchObject({ generation: 1, digest, helperKeyId: second.helper!.keyId });
		expect(
			(await send(`/api/pool/machines/${first.id}/revoke`, { login: "member", body: {} })).status,
		).toBe(200);
		let blocked = await grant(second);
		expect(blocked.status).toBe(409);
		expect((await blocked.json()).error).toBe("snapshot-signer-revoked");
	});

	it("hands a wake its document's disk key while snapshot encryption is on, the same key each wake, and no other document's", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)),
		});
		let { first, send, storage, channel } = world;
		await world.visit();
		await first.poll([]);
		let wake = async (machine: typeof first) =>
			(await send("/api/connector/snapshot-store", {
				bearer: machine.token,
				headers: CONNECTOR,
				body: { planner: await machine.credential() },
			})).json();
		let answer = await wake(first);
		expect(answer.encryption).toEqual({
			disk: { version: 1, key: expect.any(String) },
			base: { version: 1, key: expect.any(String) },
		});
		// The base key is its repository's, read alone, and never another repository's.
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		let keys = new SnapshotKeys(localWrapper(new Uint8Array(32).fill(7)), storage.machines);
		let base = Buffer.from(answer.encryption.base.key, "base64url");
		expect(base).toEqual(Buffer.from((await keys.baseKey(lease, channel.repositoryId)).key));
		expect(base).not.toEqual(Buffer.from((await keys.baseKey(lease, "R_another")).key));
		let key = Buffer.from(answer.encryption.disk.key, "base64url");
		expect(key).toHaveLength(32);
		expect((await wake(first)).encryption.disk.key).toBe(answer.encryption.disk.key);
		// Storage keeps it only wrapped, and bound to this document.
		let kept = (await storage.machines.snapshotKey(channel.id, "disk"))!;
		expect(Buffer.from(kept.wrapped).includes(key)).toBe(false);
		await expect(
			localWrapper(new Uint8Array(32).fill(7)).unwrap(
				kept.wrapped,
				kept.wrapperId,
				snapshotKeyContext("other-document", "disk", 1),
			),
		).rejects.toThrow("isn't this document's");
	});

	/** A memory image recorded with the head, as Chopin would from the helper's signed sleep checkpoint. */
	async function withMemory(
		world: Awaited<ReturnType<typeof pooled>>,
		change: Partial<SnapshotMemory> = {},
	) {
		let { storage, channel, second } = world;
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		let requester = (await storage.machines.get(second.id))?.lease?.userId
			?? (await storage.machines.get(world.first.id))?.lease?.userId;
		// The key the image was written with: the saving lease's own version, as its wake handed it out.
		let written = await new SnapshotKeys(localWrapper(new Uint8Array(32).fill(7)), storage.machines)
			.memoryWriteKey(lease, channel.id, world.first.id);
		let memory: SnapshotMemory = {
			memory: { digest: "6".repeat(64), bytes: 24 * 2 ** 30 },
			state: { digest: "7".repeat(64), bytes: 2_000_000 },
			config: { digest: "8".repeat(64), bytes: 4_096 },
			document: channel.id,
			terminal: true,
			compatibility: MEMORY_RUNNER,
			reseeds: true,
			authority: {
				requester: requester!,
				repositoryId: channel.repositoryId,
				credentialSet: "planner-v1",
			},
			keyVersion: written.version,
			...change,
		};
		await storage.machines.editSnapshots(lease, channel.id, undefined, view => ({
			result: undefined,
			state: {
				...view.state!,
				head: {
					...view.state!.head!,
					generation: view.state!.head!.generation + 1,
					memory,
				},
			},
		}));
		return { ...memory, written };
	}

	const MEMORY_RUNNER = {
		cpuFeatures: "a".repeat(64),
		vmm: "b".repeat(64),
		snapshotFormat: 1,
		firmware: "c".repeat(64),
		toolsDisk: null,
		devices: "f".repeat(64),
		memoryBytes: 24 * 2 ** 30,
	};

	it("resumes a terminal memory image once: the wake that consumes it gets its key and a record of what the helper attested, and every later wake boots the disk", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)),
		});
		let { second, send, channel } = world;
		let signing = world.auth.config.snapshotImages!.signing;
		await savePoolImage(world, store.objects);
		await second.poll([]);
		let memory = await withMemory(world);
		let wake = async (runner: unknown = MEMORY_RUNNER) =>
			(await send("/api/connector/snapshot-store", {
				bearer: second.token,
				headers: CONNECTOR,
				body: { planner: await second.credential(), ...(runner ? { runner } : {}) },
			})).json();
		let first = await wake();
		// Exactly the key the image was written with, and the waking lease's own new key to write its next one.
		expect(first.memory).toEqual({
			resume: "memory",
			key: {
				version: memory.written.version,
				key: Buffer.from(memory.written.key).toString("base64url"),
			},
			// Where the image is, as issued with its key.
			snapshotId: memory.written.snapshotId,
			writeKey: {
				version: memory.written.version + 1,
				key: expect.any(String),
				snapshotId: expect.stringMatching(/^mem-[0-9a-f]{32}$/),
			},
		});
		// The next image goes to a place of its own.
		expect(first.memory.writeKey.snapshotId).not.toBe(memory.written.snapshotId);
		expect(Buffer.from(first.memory.writeKey.key, "base64url")).toHaveLength(32);
		expect(first.memory.writeKey.key).not.toBe(first.memory.key.key);
		expect(first.memory.key.key).not.toBe(first.encryption.disk.key);
		// The image's key is kept nowhere any more.
		let kept = await world.storage.machines.snapshotKeysToRewrap("none", 1_000);
		expect(kept.filter(key => key.purpose === "memory").map(key => key.version)).not.toContain(
			memory.written.version,
		);
		let record = verifySigned(first.record, trustedKeys([signing.publicKey]), "record", Date.now())
			.fields;
		expect(record).toMatchObject({
			document: channel.id,
			attested: {
				document: channel.id,
				terminal: true,
				parent: null,
				memory: memory.memory,
				state: memory.state,
				config: memory.config,
				compat: MEMORY_RUNNER,
			},
		});
		// A retry of the same wake, or any later one: the image is consumed, so the disk boots.
		for (let again of [await wake(), await wake()]) {
			expect(again.memory).toMatchObject({ resume: "disk", reason: { code: "consumed" } });
			expect(again.memory).not.toHaveProperty("key");
			// Every wake of the lease gets the lease's one write key, the same each time.
			expect(again.memory.writeKey).toEqual(first.memory.writeKey);
			expect(again).toHaveProperty("encryption.disk");
			let fields = verifySigned(
				again.record,
				trustedKeys([signing.publicKey]),
				"record",
				Date.now(),
			)
				.fields as Record<string, unknown>;
			expect(fields).not.toHaveProperty("attested");
		}
		// A connector that doesn't say how its runner is built hears nothing of memory.
		expect(await wake(null)).not.toHaveProperty("memory");
	});

	it("gives the waking runner whose consumed memory image wasn't restored the generation's disk-only record, with every check of a wake", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)),
		});
		let { first, second, send, channel, storage } = world;
		let signing = world.auth.config.snapshotImages!.signing;
		await savePoolImage(world, store.objects);
		await second.poll([]);
		await withMemory(world);
		let head = (await storage.machines.snapshotGenerations(channel.id))!.generations.at(-1)!;
		let wake = async (memoryRefused?: unknown) =>
			send("/api/connector/snapshot-store", {
				bearer: second.token,
				headers: CONNECTOR,
				body: {
					planner: await second.credential(),
					runner: MEMORY_RUNNER,
					...(memoryRefused === undefined ? {} : { memoryRefused }),
				},
			});
		let resumed = await (await wake()).json();
		expect(resumed.memory).toMatchObject({ resume: "memory" });
		// The helper refused the image, or its restore didn't answer: the same wake asked again, saying so.
		for (let code of ["digest-mismatch", "restore-timeout"]) {
			let answer = await wake({ generation: head.generation, code });
			expect(answer.status, code).toBe(200);
			let fallback = await answer.json();
			expect(fallback.memory, code).toMatchObject({ resume: "disk", reason: { code: "consumed" } });
			expect(fallback.memory, code).not.toHaveProperty("key");
			// The lease keeps its one write key for its sleep.
			expect(fallback.memory.writeKey, code).toEqual(resumed.memory.writeKey);
			let fields =
				verifySigned(fallback.record, trustedKeys([signing.publicKey]), "record", Date.now())
					.fields;
			expect(fields, code).toMatchObject({
				document: channel.id,
				generation: head.generation,
				digest: head.digest,
			});
			expect(fields, code).not.toHaveProperty("attested");
		}
		// Of another generation: refused, nothing handed out.
		let stale = await wake({ generation: head.generation + 1, code: "restore-failed" });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ error: "snapshot-generation-stale" });
		// A refusal nobody defined is a malformed request.
		expect((await wake({ generation: head.generation, code: "it-broke" })).status).toBe(400);
		// Every check of a wake holds: a signer of the files revoked refuses it whole.
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		await storage.machines.revokeSnapshotSigner(lease, first.id, new Date());
		let revoked = await wake({ generation: head.generation, code: "restore-failed" });
		expect(revoked.status).toBe(409);
		expect(await revoked.json()).toMatchObject({ error: "snapshot-signer-revoked" });
	});

	it("resumes nothing on a wake that says its memory wasn't restored, though that wake consumes the image", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)),
		});
		let { second, send, channel, storage } = world;
		let signing = world.auth.config.snapshotImages!.signing;
		await savePoolImage(world, store.objects);
		await second.poll([]);
		await withMemory(world);
		let head = (await storage.machines.snapshotGenerations(channel.id))!.generations.at(-1)!;
		let wake = async (memoryRefused?: unknown) =>
			(await send("/api/connector/snapshot-store", {
				bearer: second.token,
				headers: CONNECTOR,
				body: {
					planner: await second.credential(),
					runner: MEMORY_RUNNER,
					...(memoryRefused === undefined ? {} : { memoryRefused }),
				},
			})).json();
		let answer = await wake({ generation: head.generation, code: "restore-failed" });
		expect(answer.memory).toMatchObject({ resume: "disk", reason: { code: "consumed" } });
		expect(answer.memory).not.toHaveProperty("key");
		let fields =
			verifySigned(answer.record, trustedKeys([signing.publicKey]), "record", Date.now()).fields;
		expect(fields).not.toHaveProperty("attested");
		// Consumed all the same: no later wake resumes it.
		expect((await wake()).memory).toMatchObject({ resume: "disk", reason: { code: "consumed" } });
	});

	it("writes and consumes nothing for a refused restore reported of another generation, so the next wake still resumes the image", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)),
		});
		let { second, send, channel, storage } = world;
		await savePoolImage(world, store.objects);
		await second.poll([]);
		let memory = await withMemory(world);
		let head = (await storage.machines.snapshotGenerations(channel.id))!.generations.at(-1)!;
		let wake = async (memoryRefused?: unknown) =>
			send("/api/connector/snapshot-store", {
				bearer: second.token,
				headers: CONNECTOR,
				body: {
					planner: await second.credential(),
					runner: MEMORY_RUNNER,
					...(memoryRefused === undefined ? {} : { memoryRefused }),
				},
			});
		// Before any wake consumed the image: a report of another generation is refused, and changes nothing.
		let stale = await wake({ generation: head.generation + 1, code: "restore-failed" });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ error: "snapshot-generation-stale" });
		let kept = await storage.machines.snapshotKeysToRewrap("none", 1_000);
		expect(kept.filter(key => key.purpose === "memory").map(key => key.version)).toContain(
			memory.written.version,
		);
		// The next wake resumes the image with its key.
		let resumed = await (await wake()).json();
		expect(resumed.memory).toMatchObject({
			resume: "memory",
			key: {
				version: memory.written.version,
				key: Buffer.from(memory.written.key).toString("base64url"),
			},
		});
	});

	it("records the memory image a runner saved at sleep under the key its wake issued, and the next runner resumes it with exactly that key", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)),
		});
		let { first, second, visit, send, channel, server, storage } = world;
		let wake = async (machine: typeof first) =>
			(await send("/api/connector/snapshot-store", {
				bearer: machine.token,
				headers: CONNECTOR,
				body: { planner: await machine.credential(), runner: MEMORY_RUNNER },
			})).json();
		await visit();
		await first.poll([]);
		let initial = await wake(first);
		expect(initial.memory).toMatchObject({ resume: "disk", reason: { code: "no-memory" } });
		let writeKey = initial.memory.writeKey as { version: number; key: string; snapshotId: string };
		let { chain, base } = initial;
		let link = await ranOneTurn(server, first, channel.id, false);
		let turn = (await storage.machines.get(first.id))?.plannerTurnId;
		let image = {
			memory: { digest: "6".repeat(64), bytes: 24 * 2 ** 30 },
			state: { digest: "7".repeat(64), bytes: 2_000_000 },
			config: { digest: "8".repeat(64), bytes: 4_096 },
			parent: null,
			compat: MEMORY_RUNNER,
			terminal: true,
		};
		let attestation = first.helper!.sign("checkpoint", Date.now() + 60_000, {
			document: channel.id,
			chain,
			generation: 1,
			baseId: base.id,
			digest: "e".repeat(64),
			turn: turn!,
			...image,
		});
		let snapshot = "snap-" + "a".repeat(32);
		store.objects.set(
			`manifests/${snapshot}.json`,
			JSON.stringify(
				savedManifest({ chain, generation: 1, snapshotId: snapshot, attestation }, base),
			),
		);
		link.send({
			type: "flushed",
			session: "planner-session",
			turn,
			flushed: true,
			generation: 1,
			snapshot,
			attestation,
			memory: {
				reseeds: true,
				keyVersion: writeKey.version,
				snapshotId: writeKey.snapshotId,
				// The ID the engine reports for the key it wrote the image with.
				keyId: memoryKeyId(Buffer.from(writeKey.key, "base64url")),
			},
		});
		for (let i = 0; i < 20 && !(await storage.machines.get(first.id))?.plannerSaved; i++) {
			await Bun.sleep(5);
		}
		let generations = await storage.machines.snapshotGenerations(channel.id);
		expect(generations?.generations.at(-1)?.memory).toMatchObject({
			memory: image.memory,
			terminal: true,
			reseeds: true,
			keyVersion: writeKey.version,
			document: channel.id,
		});
		link.socket.close();
		await link.closed;
		await first.lose();
		await visit();
		await second.poll([]);
		let resumed = await wake(second);
		let { snapshotId: place, ...written } = writeKey;
		expect(resumed.memory).toMatchObject({ resume: "memory", key: written, snapshotId: place });
		expect(resumed.memory.writeKey.version).toBeGreaterThan(writeKey.version);
	});

	it("boots the disk without consuming the image when it isn't terminal, names another document, or the runner differs", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)),
		});
		let { second, send } = world;
		await savePoolImage(world, store.objects);
		await second.poll([]);
		let wake = async (runner = MEMORY_RUNNER) =>
			(await send("/api/connector/snapshot-store", {
				bearer: second.token,
				headers: CONNECTOR,
				body: { planner: await second.credential(), runner },
			})).json();
		await withMemory(world, { terminal: false });
		expect((await wake()).memory).toMatchObject({
			resume: "disk",
			reason: { code: "not-terminal" },
		});
		await withMemory(world, { document: "D_another" });
		expect((await wake()).memory).toMatchObject({
			resume: "disk",
			reason: { code: "other-document" },
		});
		await withMemory(world);
		expect((await wake({ ...MEMORY_RUNNER, cpuFeatures: "9".repeat(64) })).memory).toMatchObject({
			resume: "disk",
			reason: { code: "different-runner", field: "cpuFeatures" },
		});
		// A runner that still names a CPU model, which a CPU profile no longer has, is refused whole.
		expect(
			(await send("/api/connector/snapshot-store", {
				bearer: second.token,
				headers: CONNECTOR,
				body: {
					planner: await second.credential(),
					runner: { ...MEMORY_RUNNER, cpuModel: "genoa-turin-1" },
				},
			})).status,
		).toBe(400);
		// None of those consumed it.
		expect((await wake()).memory).toMatchObject({ resume: "memory" });
	});

	it("boots the disk without consuming or deleting an issued key when snapshot_state carries a legacy head missing config.bytes", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)),
		});
		let { second, send, storage, channel } = world;
		await savePoolImage(world, store.objects);
		await second.poll([]);
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		// Issue an unbound memory write key to the saving machine (no image bound yet).
		let issued = await new SnapshotKeys(localWrapper(new Uint8Array(32).fill(7)), storage.machines)
			.memoryWriteKey(lease, channel.id, world.first.id);
		let requester = (await storage.machines.get(second.id))?.lease?.userId
			?? (await storage.machines.get(world.first.id))?.lease?.userId;
		let legacy = {
			memory: { digest: "6".repeat(64), bytes: 24 * 2 ** 30 },
			state: { digest: "7".repeat(64), bytes: 2_000_000 },
			config: { digest: "8".repeat(64) },
			document: channel.id,
			terminal: true,
			compatibility: MEMORY_RUNNER,
			reseeds: true,
			authority: {
				requester: requester!,
				repositoryId: channel.repositoryId,
				credentialSet: "planner-v1",
			},
			keyVersion: issued.version,
		} as unknown as SnapshotMemory;
		await storage.machines.editSnapshots(lease, channel.id, undefined, view => ({
			result: undefined,
			state: { ...view.state!, head: { ...view.state!.head!, memory: legacy } },
		}));
		let answer = await (await send("/api/connector/snapshot-store", {
			bearer: second.token,
			headers: CONNECTOR,
			body: { planner: await second.credential(), runner: MEMORY_RUNNER },
		})).json();
		expect(answer.memory).toMatchObject({ resume: "disk", reason: { code: "no-memory" } });
		expect(answer.memory).not.toHaveProperty("key");
		// The unbound key issued to the saving machine was neither handed out nor deleted.
		expect((await storage.machines.memoryWriteKeyOf(channel.id, world.first.id))?.key)
			.toBeDefined();
	});

	it("keeps an image consumed, and hands out no key, when a check after the consumption refuses the wake", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)),
		});
		let { second, send, storage, channel } = world;
		await savePoolImage(world, store.objects);
		await second.poll([]);
		await withMemory(world);
		let edit = storage.machines.editSnapshots.bind(storage.machines);
		let revoke = true;
		storage.machines.editSnapshots = async (lease, document, machineId, change, access) => {
			let done = await edit(lease, document, machineId, change, access);
			if (revoke && access?.credential) {
				revoke = false;
				// An operator revokes the runner just after its wake's write consumed the image.
				expect(
					(await send(`/api/pool/machines/${second.id}/revoke`, { login: "member", body: {} }))
						.status,
				).toBe(200);
			}
			return done;
		};
		let refused = await send("/api/connector/snapshot-store", {
			bearer: second.token,
			headers: CONNECTOR,
			body: { planner: await second.credential(), runner: MEMORY_RUNNER },
		});
		expect(refused.status).toBeGreaterThanOrEqual(400);
		let said = await refused.text();
		expect(said).not.toContain("memory");
		expect(said).not.toContain("attested");
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		expect(
			await edit(lease, channel.id, undefined, () => ({
				result: "no write",
				consume: {
					digest: "6".repeat(64),
					machineId: "M_x",
					keyVersion: 1,
					signer: "M_x",
					consumed: made => made ? "consumed" : "consumed before",
				},
			})),
		).toBe("consumed before");
	});

	it("hands out nothing whose signing machine an operator revoked while the image's key was opened, and keeps the image consumed", async () => {
		let store = fakeSnapshotStore();
		let local = localWrapper(new Uint8Array(32).fill(7));
		let opening: (() => Promise<void>) | undefined;
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: {
				...local,
				unwrap: async (wrapped, wrapperId, context) => {
					if (context.includes("\0memory\0")) await opening?.();
					return local.unwrap(wrapped, wrapperId, context);
				},
			},
		});
		let { first, second, send, storage, channel } = world;
		await savePoolImage(world, store.objects);
		await second.poll([]);
		await withMemory(world);
		opening = async () => {
			opening = undefined;
			// The machine that signed the saved point is revoked after the wake's write consumed its image.
			expect(
				(await send(`/api/pool/machines/${first.id}/revoke`, { login: "member", body: {} })).status,
			).toBe(
				200,
			);
		};
		let refused = await send("/api/connector/snapshot-store", {
			bearer: second.token,
			headers: CONNECTOR,
			body: { planner: await second.credential(), runner: MEMORY_RUNNER },
		});
		// Nothing of the saved files the revoked machine signed is handed out, as a revocation before the wake
		// refuses them.
		expect(refused.status).toBe(409);
		let said = await refused.text();
		expect(JSON.parse(said).error).toBe("snapshot-signer-revoked");
		expect(said).not.toContain("memory");
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		expect(
			await storage.machines.editSnapshots(lease, channel.id, undefined, () => ({
				result: "no write",
				consume: {
					digest: "6".repeat(64),
					machineId: "M_x",
					keyVersion: 1,
					signer: "M_x",
					consumed: made => made ? "consumed" : "consumed before",
				},
			})),
		).toBe("consumed before");
	});

	for (
		let [what, change] of [
			[
				"its Planner's credential is withdrawn",
				({ storage }: Awaited<ReturnType<typeof pooled>>, credential: string) =>
					storage.plannerCredentials.delete(credentialDigest(credential)),
			],
			[
				"its document's Planner is reset",
				({ storage, channel }: Awaited<ReturnType<typeof pooled>>) =>
					storage.channels.markPlannerReset(channel.id, new Date(Date.now() + 1_000)),
			],
		] as const
	) {
		it(`hands out no memory key, and keeps the image consumed, when ${what} while the image's key is opened`, async () => {
			let store = fakeSnapshotStore();
			let local = localWrapper(new Uint8Array(32).fill(7));
			let opening: (() => Promise<unknown>) | undefined;
			let world = await pooled(undefined, {
				snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
				snapshotStore: store,
				snapshotKeyWrapper: {
					...local,
					unwrap: async (wrapped, wrapperId, context) => {
						if (context.includes("\0memory\0")) await opening?.();
						return local.unwrap(wrapped, wrapperId, context);
					},
				},
			});
			let { second, send, storage, channel } = world;
			await savePoolImage(world, store.objects);
			await second.poll([]);
			await withMemory(world);
			let credential = await second.credential();
			opening = async () => {
				opening = undefined;
				// The image's key is the wake's last key to open: what the recipient may have still counts after it.
				await change(world, credential);
			};
			let refused = await send("/api/connector/snapshot-store", {
				bearer: second.token,
				headers: CONNECTOR,
				body: { planner: credential, runner: MEMORY_RUNNER },
			});
			expect(opening).toBeUndefined();
			expect(refused.status).toBeGreaterThanOrEqual(400);
			let said = await refused.text();
			expect(JSON.parse(said).error).toBe("credential-invalid");
			expect(said).not.toContain("memory");
			let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
			expect(
				await storage.machines.editSnapshots(lease, channel.id, undefined, () => ({
					result: "no write",
					consume: {
						digest: "6".repeat(64),
						machineId: "M_x",
						keyVersion: 1,
						signer: "M_x",
						consumed: made => made ? "consumed" : "consumed before",
					},
				})),
			).toBe("consumed before");
		});
	}

	it("hands out no saved files whose signing machine was revoked while a disk-only wake's key was opened", async () => {
		let store = fakeSnapshotStore();
		let local = localWrapper(new Uint8Array(32).fill(7));
		let opening: (() => Promise<unknown>) | undefined;
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: {
				...local,
				unwrap: async (wrapped, wrapperId, context) => {
					if (context.includes("\0disk\0")) await opening?.();
					return local.unwrap(wrapped, wrapperId, context);
				},
			},
		});
		let { first, second, send } = world;
		let { grant } = await savePoolImage(world, store.objects);
		await second.poll([]);
		opening = async () => {
			opening = undefined;
			expect(
				(await send(`/api/pool/machines/${first.id}/revoke`, { login: "member", body: {} })).status,
			).toBe(200);
		};
		let refused = await grant(second);
		expect(opening).toBeUndefined();
		expect(refused.status).toBe(409);
		expect((await refused.json()).error).toBe("snapshot-signer-revoked");
	});

	it("refuses a runner whose own signature was revoked before its wake as that machine's, and says nothing of its good files", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
		});
		let { second, storage, channel } = world;
		let { grant } = await savePoolImage(world, store.objects);
		await second.poll([]);
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		await storage.machines.revokeSnapshotSigner(lease, second.id, new Date());
		let refused = await grant(second);
		expect(refused.status).not.toBe(200);
		expect((await refused.json()).error).toBe("machine-revoked");
		let notices = await storage.machines.editSnapshots(lease, channel.id, undefined, view => ({
			result: view.state?.notices ?? [],
		}));
		expect(notices).toEqual([]);
	});

	it("hands out nothing to a runner whose own signature is revoked while its wake's key is opened, before its token is, and says nothing of its good files", async () => {
		let store = fakeSnapshotStore();
		let local = localWrapper(new Uint8Array(32).fill(7));
		let opening: (() => Promise<unknown>) | undefined;
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: {
				...local,
				unwrap: async (wrapped, wrapperId, context) => {
					if (context.includes("\0disk\0")) await opening?.();
					return local.unwrap(wrapped, wrapperId, context);
				},
			},
		});
		let { second, storage, channel } = world;
		let { grant } = await savePoolImage(world, store.objects);
		await second.poll([]);
		opening = async () => {
			opening = undefined;
			// An operator's revocation marks the waking runner's signature revoked first; its token is revoked after.
			let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
			await storage.machines.revokeSnapshotSigner(lease, second.id, new Date());
		};
		let refused = await grant(second);
		expect(opening).toBeUndefined();
		expect(refused.status).not.toBe(200);
		expect((await refused.json()).error).toBe("machine-revoked");
		// The saved files are good: no notice tells the document to reset.
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		let notices = await storage.machines.editSnapshots(lease, channel.id, undefined, view => ({
			result: view.state?.notices ?? [],
		}));
		expect(notices).toEqual([]);
	});

	it("hands out nothing whose signing machine was revoked as the recipient's standing was read the last time", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)),
		});
		let { first, second, send, storage } = world;
		await savePoolImage(world, store.objects);
		await second.poll([]);
		await withMemory(world);
		let standing = storage.plannerCredentials.standing.bind(storage.plannerCredentials);
		let reads = 0;
		storage.plannerCredentials.standing = async (...args) => {
			// The last read, after every key operation: the signer is revoked as it starts. The signer's standing is
			// read with the recipient's, so the revocation counts.
			if (++reads === 2) {
				expect(
					(await send(`/api/pool/machines/${first.id}/revoke`, { login: "member", body: {} }))
						.status,
				).toBe(200);
			}
			return standing(...args);
		};
		let refused = await send("/api/connector/snapshot-store", {
			bearer: second.token,
			headers: CONNECTOR,
			body: { planner: await second.credential(), runner: MEMORY_RUNNER },
		});
		expect(reads).toBe(2);
		// Nothing of the saved files the revoked machine signed is handed out, as a revocation before the wake
		// refuses them.
		expect(refused.status).toBe(409);
		let said = await refused.text();
		expect(JSON.parse(said).error).toBe("snapshot-signer-revoked");
		expect(said).not.toContain("memory");
	});

	it("hands out nothing whose signing machine was revoked while the waking runner's write key was issued", async () => {
		let store = fakeSnapshotStore();
		let local = localWrapper(new Uint8Array(32).fill(7));
		let wrapping: (() => Promise<void>) | undefined;
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: {
				...local,
				wrap: async (key, context) => {
					if (context.includes("\0memory\0")) await wrapping?.();
					return local.wrap(key, context);
				},
			},
		});
		let { first, second, send } = world;
		await savePoolImage(world, store.objects);
		await second.poll([]);
		await withMemory(world);
		wrapping = async () => {
			wrapping = undefined;
			// The write key's issue is the wake's last wait but the image's own key: a revocation in it still counts.
			expect(
				(await send(`/api/pool/machines/${first.id}/revoke`, { login: "member", body: {} })).status,
			).toBe(
				200,
			);
		};
		let refused = await send("/api/connector/snapshot-store", {
			bearer: second.token,
			headers: CONNECTOR,
			body: { planner: await second.credential(), runner: MEMORY_RUNNER },
		});
		// Nothing of the saved files the revoked machine signed is handed out, as a revocation before the wake
		// refuses them.
		expect(refused.status).toBe(409);
		let said = await refused.text();
		expect(JSON.parse(said).error).toBe("snapshot-signer-revoked");
		expect(said).not.toContain("memory");
	});

	it("hands a rollback's wake the guest base of the chain's base, as every other wake of it gets", async () => {
		let signing = snapshotTestKey();
		let store = fakeSnapshotStore();
		let guestBase = "ab".repeat(32);
		let world = await pooled(undefined, {
			snapshotImages: { signing, openssl: "openssl" },
			snapshotStore: store,
			snapshotGuestBase: guestBase,
		});
		let { second, send, storage, channel } = world;
		let { digest } = await savePoolImage(world, store.objects);
		await second.poll([]);
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		// A person asked to restore the saved point the head is: its wake is a rollback's.
		await storage.machines.editSnapshots(lease, channel.id, undefined, view => ({
			result: undefined,
			state: { ...view.state!, rollback: { record: view.state!.head! } },
		}));
		let wake = await send("/api/connector/snapshot-store", {
			bearer: second.token,
			headers: CONNECTOR,
			body: { planner: await second.credential() },
		});
		expect(wake.status).toBe(200);
		let body = await wake.json();
		expect(body.rollback).toBeDefined();
		expect(verifySigned(body.record, trustedKeys([signing.publicKey]), "record", Date.now()).fields)
			.toMatchObject({ document: channel.id, digest, guestBase });
	});

	it("boots the disk for a rollback, whose saved point starts from its files, and consumes nothing", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)),
		});
		let { second, send, storage, channel } = world;
		await savePoolImage(world, store.objects);
		await second.poll([]);
		await withMemory(world);
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		// A person asked to restore the saved point the head is: the rollback carries its memory record.
		await storage.machines.editSnapshots(lease, channel.id, undefined, view => ({
			result: undefined,
			state: { ...view.state!, rollback: { record: view.state!.head! } },
		}));
		let answer = await (await send("/api/connector/snapshot-store", {
			bearer: second.token,
			headers: CONNECTOR,
			body: { planner: await second.credential(), runner: MEMORY_RUNNER },
		})).json();
		expect(answer.memory).toMatchObject({ resume: "disk", reason: { code: "rollback" } });
		expect(answer.rollback).toBeDefined();
		expect(
			await storage.machines.editSnapshots(lease, channel.id, undefined, () => ({
				result: "no write",
				consume: {
					digest: "6".repeat(64),
					machineId: "M_x",
					keyVersion: 1,
					signer: "M_x",
					consumed: made => made ? "consumed" : "consumed before",
				},
			})),
		).toBe("consumed");
	});

	for (let encryption of ["turned on", "turned off"] as const) {
		it(`says a Planner can't restore files saved before snapshot encryption was ${encryption}, once, instead of handing them to the engine`, async () => {
			let store = fakeSnapshotStore();
			let world = await pooled(undefined, {
				snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
				snapshotStore: store,
				...(encryption === "turned on"
					? { snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)) }
					: {}),
			});
			let { second, storage, channel, notices } = world;
			let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
			let { grant } = await savePoolImage(world, store.objects);
			let sealed =
				async () => (await storage.machines.editSnapshots(lease, channel.id, undefined, view => ({
					result: view.state?.sealed,
				})));
			// A chain takes encryption as it was when it started, and the save kept it.
			expect(await sealed()).toBe(encryption === "turned on" ? true : undefined);
			// Its files were saved the other way: as before encryption was turned on, or while it was.
			await storage.machines.editSnapshots(lease, channel.id, undefined, view => {
				let { sealed: _, ...rest } = view.state!;
				return {
					result: undefined,
					state: encryption === "turned on" ? rest : { ...rest, sealed: true as const },
				};
			});
			await second.poll([]);
			let said = encryption === "turned on"
				? "This Planner's files were saved before snapshot encryption was turned on, so Chopin can't restore them. Reset the Planner to start again from the repository's base."
				: "This Planner's files were saved with snapshot encryption on, which is off now, so Chopin can't restore them. Turn snapshot encryption back on, or reset the Planner to start again from the repository's base.";
			for (let ask = 0; ask < 2; ask++) {
				let answer = await grant(second);
				expect([answer.status, await answer.json()]).toEqual([409, {
					error: "snapshot-encryption-changed",
					message: said,
				}]);
			}
			expect(notices.filter(([document, text]) => document === channel.id && text === said))
				.toHaveLength(1);
		});
	}

	it("keeps a chain marked sealed across a wake on a new machine, so later wakes still restore it", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: localWrapper(new Uint8Array(32).fill(7)),
		});
		let { second, storage, channel } = world;
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		let { grant } = await savePoolImage(world, store.objects);
		await second.poll([]);
		// First wake on a different machine (`second`) must keep `sealed: true`, so retries and later wakes succeed.
		expect((await grant(second)).status).toBe(200);
		let sealed = await storage.machines.editSnapshots(lease, channel.id, undefined, view => ({
			result: view.state?.sealed,
		}));
		expect(sealed).toBe(true);
		expect((await grant(second)).status).toBe(200);
	});

	it("never logs a document's disk key, and answers none where Key Vault fails or a later check refuses the wake", async () => {
		let store = fakeSnapshotStore();
		let local = localWrapper(new Uint8Array(32).fill(5));
		let failing = false;
		let opened: (() => Promise<void>) | undefined;
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: {
				...local,
				unwrap: async (wrapped, wrapperId, context) => {
					if (failing) throw new Error("Key Vault refused to unwrap a key (403 Forbidden)");
					let key = await local.unwrap(wrapped, wrapperId, context);
					await opened?.();
					return key;
				},
			},
		});
		let { first, send } = world;
		let logged: string[] = [];
		let spies = (["log", "info", "warn", "error"] as const).map(level =>
			spyOn(console, level).mockImplementation((...words: unknown[]) => {
				logged.push(words.map(String).join(" "));
			})
		);
		try {
			await world.visit();
			await first.poll([]);
			let wake = async () =>
				send("/api/connector/snapshot-store", {
					bearer: first.token,
					headers: CONNECTOR,
					body: { planner: await first.credential() },
				});
			let key = (await (await wake()).json()).encryption.disk.key as string;
			failing = true;
			let unavailable = await wake();
			let said = await unavailable.text();
			expect([unavailable.status, JSON.parse(said).error]).toEqual([
				503,
				"snapshot-keys-unavailable",
			]);
			expect(unavailable.headers.get("retry-after")).toBe("30");
			// A check after the key opened refuses the wake: an operator revokes the machine meanwhile.
			failing = false;
			opened = async () => {
				opened = undefined;
				expect(
					(await send(`/api/pool/machines/${first.id}/revoke`, { login: "member", body: {} }))
						.status,
				).toBe(200);
			};
			let refused = await wake();
			let refusal = await refused.text();
			expect(refused.status).toBeGreaterThanOrEqual(400);
			for (let text of [said, refusal, ...logged]) {
				expect(text).not.toContain(key);
				expect(text).not.toContain("encryption");
			}
		} finally {
			for (let spy of spies) spy.mockRestore();
		}
	});

	it("hands no key to a wake whose machine doesn't say it keeps keys in memory alone, and the Planner waits", async () => {
		let local = localWrapper(new Uint8Array(32).fill(5));
		let unwrapped = 0;
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: fakeSnapshotStore(),
			snapshotKeyWrapper: {
				...local,
				unwrap: async (wrapped, wrapperId, context) => {
					unwrapped++;
					return await local.unwrap(wrapped, wrapperId, context);
				},
			},
		});
		let { first, send } = world;
		await world.visit();
		await first.poll([]);
		let wake = async (headers: Record<string, string>) =>
			send("/api/connector/snapshot-store", {
				bearer: first.token,
				headers,
				body: { planner: await first.credential() },
			});
		// A Planner credential that isn't one is refused for that first, unfit or not.
		let unknown = await send("/api/connector/snapshot-store", {
			bearer: first.token,
			headers: { ...CONNECTOR, [CONNECTOR_SNAPSHOT_KEYS_HEADER]: "" },
			body: { planner: "not-a-planner-credential" },
		});
		expect([unknown.status >= 400, (await unknown.json()).error]).toEqual([
			true,
			"credential-invalid",
		]);
		let unfit = await wake({ ...CONNECTOR, [CONNECTOR_SNAPSHOT_KEYS_HEADER]: "" });
		expect([unfit.status, await unfit.json()]).toEqual([409, {
			error: "snapshot-keys-unfit",
			message:
				"This pool machine doesn't keep Chopin's encryption keys in memory alone: its swap is on, it has no private folder in memory to hand them over in, or its snapshot engine can't read them from files. Chopin hands it no key.",
		}]);
		expect(unwrapped).toBe(0);
		let fit = await wake(CONNECTOR);
		expect([fit.status, typeof (await fit.json()).encryption.disk.key]).toEqual([200, "string"]);
		expect(unwrapped).toBeGreaterThan(0);
	});

	it("hands out no key where storage withdraws the Planner's credential while the key opens", async () => {
		let store = fakeSnapshotStore();
		let local = localWrapper(new Uint8Array(32).fill(5));
		let opened: (() => Promise<void>) | undefined;
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotKeyWrapper: {
				...local,
				unwrap: async (wrapped, wrapperId, context) => {
					let key = await local.unwrap(wrapped, wrapperId, context);
					await opened?.();
					return key;
				},
			},
		});
		let { first, send, storage } = world;
		await world.visit();
		await first.poll([]);
		let planner = await first.credential();
		// Withdrawn in storage alone while Key Vault answers: this server's runner still holds the Planner.
		opened = async () => {
			opened = undefined;
			expect(await storage.plannerCredentials.delete(credentialDigest(planner))).toBe(true);
		};
		let wake = await send("/api/connector/snapshot-store", {
			bearer: first.token,
			headers: CONNECTOR,
			body: { planner },
		});
		let said = await wake.json();
		expect(opened).toBeUndefined();
		expect([wake.status >= 400, said.error, said.encryption]).toEqual([
			true,
			"credential-invalid",
			undefined,
		]);
	});

	it("hands out no wake whose Planner credential storage's clock says is ending, whatever this server's clock says", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
		});
		let { second, storage } = world;
		let { grant } = await savePoolImage(world, store.objects);
		await second.poll([]);
		let edit = storage.machines.editSnapshots.bind(storage.machines);
		let told = false;
		storage.machines.editSnapshots = async (lease, document, machineId, change, access) => {
			if (!access?.credential) return edit(lease, document, machineId, change, access);
			// Storage's clock reads the credential with 2 ms left, though by this server's it has minutes.
			let done = await edit(lease, document, machineId, view => {
				told = true;
				return change({ ...view, credentialEnds: performance.now() + 2 });
			}, access);
			await Bun.sleep(10);
			return done;
		};
		let wake = await grant(second);
		expect(told).toBe(true);
		expect(wake.status).not.toBe(200);
		let refused = await wake.json();
		expect(refused.error).toBe("credential-invalid");
		expect(refused).not.toHaveProperty("record");
	});

	it("hands out no wake whose Planner credential ends as Chopin records it", async () => {
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
		});
		let { second, storage, skew } = world;
		let { grant } = await savePoolImage(world, store.objects);
		await second.poll([]);
		let edit = storage.machines.editSnapshots.bind(storage.machines);
		let ended = false;
		storage.machines.editSnapshots = async (...args) => {
			let done = await edit(...args);
			// The wake's own write, under its Planner's credential, which ends as it returns.
			if (args[4]?.credential && !ended) {
				ended = true;
				skew.ms += 24 * 60 * 60_000;
			}
			return done;
		};
		let wake = await grant(second);
		expect(ended).toBe(true);
		expect(wake.status).not.toBe(200);
		let refused = await wake.json();
		expect(refused.error).toBe("credential-invalid");
		expect(refused).not.toHaveProperty("record");
	});

	it("keeps saved files waiting for a capable runner and refuses a legacy attach without a start miss", async () => {
		let signing = snapshotTestKey();
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing, openssl: "openssl" },
			snapshotStore: store,
		});
		let { second, channel, notices, storage, send, skew, runtime, machine } = world;
		let { grant, digest } = await savePoolImage(world, store.objects);
		let legacy = await machine("legacy", { noSnapshotHelper: true });
		expect(await legacy.poll([], 50)).toEqual({ waiting: true });
		expect((await storage.machines.get(legacy.id))?.lease).toBeUndefined();
		expect(await second.poll([])).toMatchObject({ planners: [{ id: channel.id }] });
		let refused = await second.backend();
		expect(await refused.next("refused")).toMatchObject({
			code: "unavailable",
			message: expect.stringContaining("waiting"),
		});
		await refused.closed;
		let report = await send("/api/connector/planner/failure", {
			bearer: second.token,
			headers: CONNECTOR,
			body: { document: channel.id, failure: { attempts: 4, at: Date.now(), how: "exit 1" } },
		});
		expect(await report.json()).toEqual({ recorded: false });
		skew.ms += 60_000;
		await runtime.sweep();
		expect(notices).toEqual([[
			channel.id,
			"This Planner is waiting for a pool machine that can restore its saved files. It starts when one is ready.",
		]]);
		let replacement = await machine("replacement");
		expect(await replacement.poll([])).toMatchObject({ planners: [{ id: channel.id }] });
		let wake = await grant(replacement);
		expect(wake.status).toBe(200);
		expect(
			verifySigned(
				(await wake.json()).record,
				trustedKeys([signing.publicKey]),
				"record",
				Date.now(),
			).fields,
		)
			.toMatchObject({ generation: 1, digest });
	});

	it("a machine paired while snapshot images were off gets no snapshot lease, wake, base build or key binding after snapshot images turn on", async () => {
		let signing = snapshotTestKey();
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing, openssl: "openssl" },
			snapshotStore: store,
		});
		let { auth, storage, channel, send, machine, visit } = world;
		// Save generation 1 for `channel` so it requires a snapshot-capable runner when snapshots are on.
		let { grant } = await savePoolImage(world, store.objects);
		// Turn snapshot images OFF and pair a Linux pool machine without a helper (advertising image:).
		delete auth.config.snapshotImages;
		await world.restart();
		expect(
			(await (await send("/api/connector/version", {})).json()).snapshotImages,
		).toBeUndefined();
		let pairedOff = await machine("paired-off", {
			noSnapshotHelper: true,
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8,image:test-image" },
		});
		expect((await storage.machines.get(pairedOff.id))?.helperPublicKey).toBeUndefined();
		// Flip snapshot images back ON, restart, and reconnect `pairedOff` with its existing token.
		auth.config.snapshotImages = { signing, openssl: "openssl" };
		await world.restart();
		expect(await (await send("/api/connector/version", {})).json()).toMatchObject({
			snapshotImages: true,
			snapshotImagesOs: ["linux"],
		});
		await pairedOff.reconnect();
		await visit(channel.id);
		// `pairedOff` keeps `image:test-image`, but has no registered helper key: it is never offered the snapshot Planner.
		expect(await pairedOff.poll([], 50)).toEqual({ waiting: true });
		expect((await storage.machines.get(pairedOff.id))?.lease).toBeUndefined();
		// Even on a brand-new document it can lease as a legacy runner, Chopin refuses any snapshot wake/status grant.
		let freshDoc = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: channel.repositoryId,
			repositoryOwner: channel.repositoryOwner,
			repositoryName: channel.repositoryName,
			title: "Fresh doc",
			createdBy: "U_member",
			now: new Date(),
		});
		await visit(freshDoc.id);
		expect(await pairedOff.poll([])).toMatchObject({ planners: [{ id: freshDoc.id }] });
		let wakeRefused = await grant(pairedOff, freshDoc.id);
		expect(wakeRefused.status).toBe(409);
		expect(await wakeRefused.json()).toMatchObject({ error: "run-unknown" });
		let statusRefused = await send("/api/connector/snapshot-store/status", {
			bearer: pairedOff.token,
			headers: CONNECTOR,
			body: { planner: await pairedOff.credential(freshDoc.id), state: "ready" },
		});
		expect(statusRefused.status).toBe(409);
		expect(await statusRefused.json()).toMatchObject({ error: "run-unknown" });
		let baseRefused = await send("/api/connector/base-build", {
			bearer: pairedOff.token,
			headers: CONNECTOR,
			body: {},
		});
		expect(baseRefused.status).toBe(403);
		expect(await baseRefused.json()).toMatchObject({ error: "attestation-required" });
		let keyRefused = await send("/api/connector/register-key-challenges", {
			bearer: pairedOff.token,
			headers: CONNECTOR,
			body: { publicKey: snapshotTestKey().publicKey },
		});
		expect(keyRefused.status).toBe(403);
		expect(await keyRefused.json()).toMatchObject({ error: "attestation-required" });
	});

	for (
		let [asker, cleanup] of [
			["its person", "ends at once"],
			["its person", "can't end at first"],
			["another person", "ends at once"],
			["another person", "can't end at first"],
		] as const
	) {
		it(`keeps a Planner sent back for a machine that can restore its saved files ahead of a later ask by ${asker} when its copy ${cleanup}`, async () => {
			let unreachable = false;
			let store = fakeSnapshotStore();
			let world = await pooled({ planners: 1 }, {
				snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
				snapshotStore: store,
				repositoryStores: {
					withdrawn: async () => {
						if (unreachable) throw new Error("the database server is out of reach");
					},
					endSlot: async () => {},
				},
			});
			let { second, channel, storage, skew, runtime } = world;
			await savePoolImage(world, store.objects);
			// Someone asks for another document's Planner after this one's.
			let notes = await storage.channels.create({
				id: crypto.randomUUID(),
				repositoryId: channel.repositoryId,
				repositoryOwner: channel.repositoryOwner,
				repositoryName: channel.repositoryName,
				title: "Notes document",
				createdBy: "U_member",
				now: new Date(),
			});
			skew.ms += 1_000;
			await runtime.plannerAsked(
				notes.id,
				"chat-send",
				asker === "its person" ? "U_member" : "U_rival",
			);
			expect(await second.poll([])).toMatchObject({ planners: [{ id: channel.id }] });
			expect(await runtime.plannerStarting(notes.id)).toMatchObject({ waiting: 1 });
			// That machine can't restore the saved files: the Planner leaves it and waits for one that can,
			// still ahead of the document asked for after it, once its copy there has ended.
			unreachable = cleanup === "can't end at first";
			let refused = await second.backend();
			expect(await refused.next("refused")).toMatchObject({
				code: "unavailable",
				message: expect.stringContaining("waiting"),
			});
			await refused.closed;
			if (unreachable) {
				// Its copy can't end yet: it stays that runner's until it does, and isn't in line.
				await second.poll([], 50);
				expect((await runtime.plannerStarting(channel.id))?.waiting).toBeUndefined();
				unreachable = false;
			}
			for (let i = 0; i < 20 && !(await runtime.plannerStarting(channel.id))?.waiting; i++) {
				await second.poll([], 50);
			}
			expect(await runtime.plannerStarting(channel.id)).toMatchObject({ waiting: 1 });
			expect(await runtime.plannerStarting(notes.id)).toMatchObject({ waiting: 2 });
		});
	}

	it("starts without previously saved files after warning once when snapshot images are turned off", async () => {
		let canWarn = false;
		let store = fakeSnapshotStore();
		let world = await pooled(undefined, {
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
			snapshotStore: store,
			snapshotNoticeWritable: () => canWarn,
		});
		await savePoolImage(world, store.objects);
		delete world.auth.config.snapshotImages;
		await world.restart();
		let legacy = await world.machine("legacy", { noSnapshotHelper: true });
		await world.visit();
		expect(await legacy.poll([])).toMatchObject({ planners: [{ id: world.channel.id }] });
		let early = await legacy.backend();
		expect(await early.next("refused")).toMatchObject({ code: "unavailable" });
		await early.closed;
		expect(world.notices).toEqual([]);
		canWarn = true;
		let link = await legacy.backend();
		await link.next("attached");
		expect(world.notices).toEqual([[
			world.channel.id,
			"Snapshot images are off on this server. The Planner starts without restoring files from its earlier runs. Changes it makes now won't be kept in the snapshot store. When snapshot images are back on, the next start restores the files from the last save.",
		]]);
	});

	for (let loss of ["adopted", "skipped", "pending", "notice-retry"] as const) {
		it(`settles a snapshot loss as ${loss} and grants only the settled generation`, async () => {
			let signing = snapshotTestKey();
			let noticeWritable = loss !== "notice-retry";
			let skipped = loss === "skipped" || loss === "notice-retry";
			let azure = fakeAzure();
			let mode: "ready" | "missing" | "unreachable" = loss === "adopted"
				? "ready"
				: loss === "pending"
				? "unreachable"
				: "missing";
			let head: string;
			let manifest: string;
			let path = "";
			let reads: string[] = [];
			let store = new SnapshotStore({
				url: "https://chopinsnap.blob.core.windows.net/snapshots",
				account: "chopinsnap",
				container: "snapshots",
			}, {
				fetch: async (url, init) => {
					if (url.startsWith("http://") || url.includes("comp=userdelegationkey")) {
						return azure.fetch(url, init);
					}
					let target = new URL(url);
					expect(target.pathname.startsWith(path)).toBe(true);
					expect(target.searchParams.get("sp")).toBe("r");
					expect(init?.method).toBeUndefined();
					expect(init?.redirect).toBe("error");
					expect(new Headers(init?.headers).get("range")).toMatch(/^bytes=0-\d+$/);
					reads.push(target.pathname.slice(path.length));
					if (mode === "unreachable") return new Response(null, { status: 503 });
					if (mode === "missing") return new Response(null, { status: 404 });
					return new Response(target.pathname.includes("/heads/") ? head : manifest);
				},
			});
			let world = await pooled(undefined, {
				snapshotImages: { signing, openssl: "openssl" },
				snapshotStore: store,
				snapshotNoticeWritable: () => noticeWritable,
			});
			let { first, second, visit, send, channel, server, storage, notices } = world;
			path = `/snapshots/${channel.repositoryId}/${channel.id}/`;
			let grant = async (machine: typeof first) =>
				send("/api/connector/snapshot-store", {
					bearer: machine.token,
					headers: CONNECTOR,
					body: { planner: await machine.credential() },
				});
			await visit();
			await first.poll([]);
			let firstGrant = await grant(first);
			expect(firstGrant.status).toBe(200);
			let { chain, base } = await firstGrant.json();
			let link = await ranOneTurn(server, first, channel.id, false);
			let latest = await storage.machines.get(first.id);
			expect(latest?.plannerTurnId).toBeDefined();
			let snapshotId = "snap-" + "1".repeat(32);
			let digest = "c".repeat(64);
			let attestation = first.helper!.sign("checkpoint", Date.now() + 60_000, {
				document: channel.id,
				chain,
				generation: 1,
				baseId: base.id,
				digest,
				turn: latest!.plannerTurnId!,
			});
			let time = new Date().toISOString();
			manifest = JSON.stringify({
				version: 3,
				chain,
				snapshotId,
				generation: 1,
				baseId: base.contentId,
				createdAt: time,
				os: "linux",
				arch: "x64",
				imageFormat: "xfs",
				imageBytes: 1024,
				attestation,
				base: {
					baseId: base.contentId,
					rawSha256: base.rawSha256,
					compactSha256: base.compactSha256,
				},
				diff: {},
				engine: "metadata-only",
				blobs: [],
			});
			head = JSON.stringify({
				version: 1,
				generation: 1,
				writerId: "connector",
				snapshotId,
				manifestKey: `manifests/${snapshotId}.json`,
				manifestSha256: createHash("sha256").update(manifest).digest("hex"),
				baseFingerprint: digest,
				updatedAt: time,
			});
			link.socket.close();
			await link.closed;
			await first.lose();
			expect(reads[0]).toBe(`heads/${chain}.json`);
			expect(notices).toHaveLength(loss === "skipped" ? 1 : 0);
			await visit();
			await second.poll([]);
			if (loss === "pending") {
				let reply = await grant(second);
				expect(reply.status).toBe(503);
				expect((await reply.json()).error).toBe("snapshot-settlement-pending");
			}
			mode = "ready";
			let wake = await grant(second);
			expect(wake.status).toBe(200);
			let record = (await wake.json()).record;
			expect(verifySigned(record, trustedKeys([signing.publicKey]), "record", Date.now()).fields)
				.toEqual({
					document: channel.id,
					generation: skipped ? 0 : 1,
					digest: skipped ? BASE_DIGEST : digest,
					helperKeyId: second.helper!.keyId,
				});
			if (loss === "notice-retry") {
				expect(notices).toEqual([]);
				await world.restart();
				noticeWritable = true;
				await world.runtime.sweep();
				await world.runtime.sweep();
			}
			expect(notices).toHaveLength(skipped ? 1 : 0);
		});
	}

	it("hands out no snapshot store credential for a Planner withdrawn while Azure was asked for its key", async () => {
		let release!: () => void;
		let gate = new Promise<void>(resolve => {
			release = resolve;
		});
		let reached!: () => void;
		let asked = new Promise<void>(resolve => {
			reached = resolve;
		});
		let azure = fakeAzure();
		let store = new SnapshotStore({
			url: "https://chopinsnap.blob.core.windows.net/snapshots",
			account: "chopinsnap",
			container: "snapshots",
		}, {
			fetch: async (url, init) => {
				if (url.includes("comp=userdelegationkey")) {
					reached();
					await gate;
				}
				return azure.fetch(url, init);
			},
		});
		let world = await pooled(undefined, {
			snapshotStore: store,
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
		});
		let { first, visit, storage, send } = world;
		await visit();
		await first.poll([]);
		let credential = await first.credential();
		let answer = send("/api/connector/snapshot-store", {
			bearer: first.token,
			headers: CONNECTOR,
			body: { planner: credential },
		});
		await asked;
		// Chopin stops running the Planner there while Azure answers.
		await storage.plannerCredentials.delete(credentialDigest(credential));
		release();
		let refused = await answer;
		expect(refused.status).not.toBe(200);
		expect((await refused.json()).error).toBe("credential-invalid");
	});

	it("hands out no snapshot store credential for a Planner reset while Azure was asked for its key", async () => {
		let release!: () => void;
		let gate = new Promise<void>(resolve => {
			release = resolve;
		});
		let reached!: () => void;
		let asked = new Promise<void>(resolve => {
			reached = resolve;
		});
		let azure = fakeAzure();
		let store = new SnapshotStore({
			url: "https://chopinsnap.blob.core.windows.net/snapshots",
			account: "chopinsnap",
			container: "snapshots",
		}, {
			fetch: async (url, init) => {
				if (url.includes("comp=userdelegationkey")) {
					reached();
					await gate;
				}
				return azure.fetch(url, init);
			},
		});
		let world = await pooled(undefined, {
			snapshotStore: store,
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
		});
		let { first, visit, channel, storage, send } = world;
		await visit();
		await first.poll([]);
		let credential = await first.credential();
		let answer = send("/api/connector/snapshot-store", {
			bearer: first.token,
			headers: CONNECTOR,
			body: { planner: credential },
		});
		await asked;
		// Someone resets the Planner while Azure answers: its old chain is let go.
		await storage.channels.markPlannerReset(channel.id, new Date(Date.now() + 1_000));
		release();
		let refused = await answer;
		expect(refused.status).not.toBe(200);
		expect((await refused.json()).error).toBe("credential-invalid");
	});

	/**
	 * A snapshot store credential asked for while `change` runs as the Planner's document is read
	 * again, after Azure answered and after the Planner's credential was read again.
	 */
	async function changedAsDocumentReadAgain(
		change: (world: Awaited<ReturnType<typeof pooled>>, credential: string) => Promise<void>,
	) {
		let answered = false;
		let azure = fakeAzure();
		let store = new SnapshotStore({
			url: "https://chopinsnap.blob.core.windows.net/snapshots",
			account: "chopinsnap",
			container: "snapshots",
		}, {
			fetch: async (url, init) => {
				let response = await azure.fetch(url, init);
				if (url.includes("comp=userdelegationkey")) answered = true;
				return response;
			},
		});
		let world = await pooled(undefined, {
			snapshotStore: store,
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
		});
		let { first, visit, send, storage } = world;
		await visit();
		await first.poll([]);
		let credential = await first.credential();
		let read = storage.channels.get.bind(storage.channels);
		let changed = false;
		storage.channels.get = async id => {
			let found = await read(id);
			if (answered && !changed) {
				changed = true;
				await change(world, credential);
			}
			return found;
		};
		let answer = await send("/api/connector/snapshot-store", {
			bearer: first.token,
			headers: CONNECTOR,
			body: { planner: credential },
		});
		expect(changed).toBe(true);
		return answer;
	}

	it("hands out no snapshot store credential for a machine whose token was replaced as its Planner was checked again", async () => {
		let refused = await changedAsDocumentReadAgain(async ({ storage, first }) => {
			await replacedToken(storage, first.id);
		});
		expect(refused.status).not.toBe(200);
		expect((await refused.json()).error).toBe("machine-revoked");
	});

	it("hands out no snapshot store credential for a Planner withdrawn as it was checked again", async () => {
		let refused = await changedAsDocumentReadAgain(async ({ storage }, credential) => {
			await storage.plannerCredentials.delete(credentialDigest(credential));
		});
		expect(refused.status).not.toBe(200);
		expect((await refused.json()).error).toBe("credential-invalid");
	});

	it("hands out no snapshot store credential for a Planner reset as it was checked again", async () => {
		let refused = await changedAsDocumentReadAgain(async ({ storage, channel }) => {
			await storage.channels.markPlannerReset(channel.id, new Date(Date.now() + 1_000));
		});
		expect(refused.status).not.toBe(200);
		expect((await refused.json()).error).toBe("credential-invalid");
	});

	it("hands out no snapshot store credential for a runner this server finds gone while its last read runs", async () => {
		let world = await pooled(undefined, {
			snapshotStore: fakeSnapshotStore(),
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
		});
		let { first, second, visit, send, storage, runtime, skew } = world;
		await visit();
		await first.poll([]);
		let credential = await first.credential();
		let standing = storage.plannerCredentials.standing.bind(storage.plannerCredentials);
		let lost = false;
		storage.plannerCredentials.standing = async (...args) => {
			let found = await standing(...args);
			if (!lost) {
				lost = true;
				// Its machine went away and stays away past the recovery time: this server finds its
				// runner gone, whatever storage said a moment ago.
				await first.lose();
				skew.ms += POOL_RUNNER_RECOVERY_MS + 1_000;
				await second.poll([], 50);
				expect(runtime.runnerState(first.id)).toMatchObject({ gone: "away" });
			}
			return found;
		};
		let refused = await send("/api/connector/snapshot-store", {
			bearer: first.token,
			headers: CONNECTOR,
			body: { planner: credential },
		});
		expect(lost).toBe(true);
		expect(refused.status).not.toBe(200);
		expect((await refused.json()).error).toBe("run-unknown");
	});

	it("refuses or stops every credential of a spent runner's launch, of each kind machineMay is asked for", async () => {
		let databases = new FakeMachineStoreServer();
		let world = await pooled(undefined, {
			storesServer: databases,
			revalidateMs: 30,
			encryptionKey: new Uint8Array(32).fill(3),
			snapshotStore: fakeSnapshotStore(),
			snapshotImages: { signing: snapshotTestKey(), openssl: "openssl" },
		});
		let { first, visit, channel, url, storage, send, server, runtime, auth } = world;
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let { planner, github } = asks(send, channel.id);
		let ask = (path: string, body: unknown) =>
			send(path, { bearer: first.token, headers: CONNECTOR, body });
		// Everything the runner's Planner is handed, each working as it is handed.
		let credential = await first.credential();
		expect((await ask("/api/connector/snapshot-store", { planner: credential })).status).toBe(200);
		let link = await rawLink(server.url, credential);
		cleanups.push(() => link.socket.close());
		link.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
		await link.next("attached");
		expect((await github(first)).status).toBe(200);
		let mcp = await ask("/api/connector/mcp-token", { planner: credential });
		expect(mcp.status).toBe(200);
		let mcpToken = (await mcp.json()).token as string;
		expect(await runtime.mcpCaller(mcpToken)).toBeDefined();
		let opened = await ask("/api/connector/repository-store", { planner: credential });
		expect(opened.status).toBe(200);
		let role = (await opened.json()).login as string;
		expect(databases.logins.has(role)).toBe(true);
		let lease = await testLease(storage);
		let ai = new AiCredentials({
			storage,
			lease: () => lease,
			key: new Uint8Array(32).fill(9),
			origin: auth.config.origin,
			githubToken: async () => undefined,
			copilotToken: async () => undefined,
			// The provider takes the key as it is checked.
			fetch: (async () => Response.json({ data: [] })) as unknown as typeof fetch,
			machineMay: (machine, purpose, documentId, requester) =>
				world.runtime.machineMay(machine, purpose, documentId, requester),
		});
		await ai.connect("U_member", "openai", {
			kind: "api-key",
			secret: "sk-member-openai-key-0123456789",
		});
		let tokenHash = (await storage.machines.get(first.id))!.tokenHash;
		let launch = (owner: string) =>
			ai.launch({
				userId: "U_member",
				machineId: first.id,
				machineTokenHash: tokenHash,
				channelId: channel.id,
				owner,
				expiresAt: new Date(Date.now() + 3_600_000),
			});
		let sent: string[] = [];
		let proxy = aiProxy({
			credentials: ai,
			upstreams: { openai: "https://openai.test" },
			transport: (target, _init) => {
				sent.push(String(target));
				return { sent: Promise.resolve(Response.json({ ok: true })), at: Date.now() };
			},
		});
		let call = (launched: AiLaunchGrants) => {
			let path = `${auth.config.origin}${AI_PROXY_PATH}/openai/v1/chat/completions`;
			return proxy(
				new Request(path, {
					method: "POST",
					headers: {
						authorization: `Bearer ${launched.grants[0]!.placeholder}`,
						[AI_LAUNCH_HEADER]: launched.launchToken,
						"content-type": "application/json",
					},
					body: JSON.stringify({ model: "m", messages: [] }),
				}),
				new URL(path),
			);
		};
		let session = await launch("session:s1");
		expect(session.grants).toHaveLength(1);
		expect((await call(session))?.status).toBe(200);
		expect((await launch(`${CATALOG_OWNER}L1`)).grants).toHaveLength(1);
		let refused = async (response: Response) => {
			expect(response.status).toBe(409);
			expect((await response.json()).error).toBe("run-unknown");
		};
		// Each kind of credential machineMay is asked for, and each way it is handed out or used: a
		// kind without its rows here doesn't compile.
		let after: Record<CredentialPurpose, Record<string, () => Promise<void>>> = {
			"planner-credential": {
				"a Planner credential": async () => refused(await planner(first)),
			},
			"planner-link": {
				"its link attaching again": async () => {
					await expect(rawLink(server.url, credential)).rejects.toThrow("raw link failed");
				},
				"its attached link, checked again": async () => {
					for (let tries = 0; server.attachments.attached(channel.id) && tries < 50; tries++) {
						await Bun.sleep(20);
					}
					expect(server.attachments.attached(channel.id)).toBe(false);
				},
			},
			"github-token": {
				"a GitHub App token": async () => refused(await github(first)),
			},
			"mcp-token": {
				"an MCP token": async () =>
					refused(await ask("/api/connector/mcp-token", { planner: credential })),
				"its MCP token's calls": async () =>
					expect(await runtime.mcpCaller(mcpToken)).toBeUndefined(),
			},
			"ai-launch": {
				"an AI launch": async () => expect((await launch("session:s2")).grants).toEqual([]),
				"its AI launch's calls": async () => {
					let calls = sent.length;
					expect((await call(session))?.status).not.toBe(200);
					expect(sent).toHaveLength(calls);
				},
				"its Planner's model catalog": async () =>
					expect((await launch(`${CATALOG_OWNER}L2`)).grants).toEqual([]),
			},
			"snapshot-store": {
				"a credential to its saved files": async () =>
					refused(await ask("/api/connector/snapshot-store", { planner: credential })),
			},
			"repository-login": {
				"its repository login, renewed": async () => {
					let renewed = await ask("/api/connector/repository-store", { planner: credential });
					await refused(renewed);
				},
				"its repository login, at the sweep": async () => {
					await world.repositoryStores!.sweep();
					expect(databases.logins.has(role)).toBe(false);
				},
			},
		};
		expect(Object.keys(after).sort()).toEqual([...CREDENTIAL_PURPOSES].sort());
		// Spent, with nothing ended yet: each is refused, or stops, at its next use.
		expect(await storage.machines.spend(await testLease(storage), first.id, new Date())).toBe(true);
		for (let [purpose, ways] of Object.entries(after)) {
			for (let [way, check] of Object.entries(ways)) {
				try {
					await check();
				} catch (error) {
					throw new Error(`${purpose}: ${way} went on once its machine was spent`, {
						cause: error,
					});
				}
			}
		}
	});

	it("refuses a closing runner's stopped Planner copy everything, before its document's next runner is leased", async () => {
		let { machine, visit, channel, url, send, server, storage, runtime } = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
		});
		let spare = (capabilities: string) => ({
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: capabilities },
		} as const);
		let pool = await machine("pool-1", spare("os:linux,arch:x64,size:8"));
		await visit();
		expect(await pool.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let { planner, github } = asks(send, channel.id);
		let credential = await pool.credential();
		expect((await github(pool)).status).toBe(200);
		// Its document now needs what this runner lacks: it closes, and its Planner stops there.
		await storage.channels.setNeeds({ id: channel.id, needs: ["tool:cuda"] });
		let cuda = await machine("pool-cuda", spare("os:linux,arch:x64,size:8,tool:cuda"));
		await visit();
		expect(JSON.stringify(await pool.poll([channel.id], 300))).not.toContain(`"planners":[{`);
		// Before the document has another runner, its stopped copy gets nothing, and can't attach again.
		expect(await runtime.leasedRunner(cuda.id)).toBeUndefined();
		expect((await planner(pool)).status).toBe(409);
		expect((await github(pool)).status).toBe(409);
		await expect(rawLink(server.url, credential)).rejects.toThrow("raw link failed");
		// The document's next Planner leases the one that has what it needs; the old copy still gets
		// nothing.
		await visit();
		expect(await cuda.poll([], 300)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect((await planner(pool)).status).toBe(409);
		expect((await github(pool)).status).toBe(409);
	});

	it("refuses a released runner's Planner copy everything, before its document's next runner is leased", async () => {
		let { first, second, visit, channel, url, send, server, skew, runtime } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let { planner, github } = asks(send, channel.id);
		let credential = await first.credential();
		expect((await github(first)).status).toBe(200);
		// Its Planner ran a turn and saved it, then sat idle long enough: it stops there and the runner
		// is spent, in the same step.
		await ranOneTurn(server, first, channel.id, true);
		await first.poll([channel.id], 50);
		skew.ms += POOL_RUNNER_RELEASE_MS.windows + 1_000;
		expect(await first.poll([channel.id], 300)).toMatchObject({ yielded: [channel.id] });
		// Before the document has another runner, its old copy gets nothing, and can't attach again.
		expect(await runtime.leasedRunner(second.id)).toBeUndefined();
		expect((await planner(first)).status).toBe(409);
		expect((await github(first)).status).toBe(409);
		await expect(rawLink(server.url, credential)).rejects.toThrow("raw link failed");
		// The document's next turn leases the other for its Planner; the spent one still gets nothing.
		await runtime.plannerAsked(channel.id, "chat-retry", "U_member");
		expect(await second.poll([], 300)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect((await planner(first)).status).toBe(409);
		expect((await github(first)).status).toBe(409);
	});

	it("revokes everything its machine was handed when a runner is spent, AI launches and database logins included", async () => {
		let world = await pooled();
		let { first, visit, channel, url, server, skew } = world;
		// As main.ts registers them: what hands out AI launches and launches' database logins under a
		// machine hears it end.
		let ended: string[] = [];
		registerIssuers(
			world.machines,
			launchIssuers(
				{
					machineEnded: async id => void ended.push(`AI launches of ${id}`),
					machineTokenReplaced: async () => {},
				},
				{ machineEnded: async id => void ended.push(`database logins of ${id}`) },
			),
		);
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		await ranOneTurn(server, first, channel.id, true);
		await first.poll([channel.id], 50);
		expect(ended).toEqual([]);
		// Idle and saved long enough: released, and spent in the same step, which revokes them outright.
		skew.ms += POOL_RUNNER_RELEASE_MS.windows + 1_000;
		expect(await first.poll([channel.id], 300)).toMatchObject({ yielded: [channel.id] });
		expect(world.runtime.runnerState(first.id).vm).toBe("spent");
		expect(ended).toEqual([`AI launches of ${first.id}`, `database logins of ${first.id}`]);
	});

	it("runs the Planner for whoever asked for it first, never as the document's creator", async () => {
		let { first, open, runtime, channel, url, server, choice } = await pooled();
		// Rival asks for work in member's document before member does.
		open.add(channel.id);
		await runtime.plannerAsked(channel.id, "chat-send", "U_rival");
		await runtime.plannerAsked(channel.id, "chat-send", "U_member");
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let link = await first.backend();
		await link.next("attached");
		expect(server.attachments.holder(channel.id)).toBe("rival");
		// Attached, it is still said to run on the pool, to whoever reads it.
		let onPool = { machine: null, label: "Chopin pool", pool: true };
		expect((await choice("rival")).planner).toEqual({
			state: "attached",
			login: "rival",
			...onPool,
		});
		expect((await choice("member")).planner).toEqual({ state: "held", login: "rival", ...onPool });
	});

	it("after a restart, keeps a pool machine's idle Planner there when its machine comes back, before anyone opens its document again, until it is idle as long as any", async () => {
		// Not spread, as `pooled` does: its runtime is the one running after a restart.
		let dispatch = await dispatchServer({ app: teamApp().app, operators: ["member"] });
		let headers = { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" };
		let first = await dispatch.machine("pool-1", { headers });
		let second = await dispatch.machine("pool-2", { headers });
		let { channel, url, storage, skew, open } = dispatch;
		let credentials = () =>
			storage.plannerCredentials.forDocument(first.id, channel.id, new Date(Date.now() + skew.ms));
		await dispatch.visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let link = await first.backend();
		await link.next("attached");
		// The server starts again. Its machine connects again, its Planner idle, and nobody has asked
		// for the document in the new process yet. The pool's first look, as another machine polls,
		// adopts the Planner there and keeps it: moving it off would end the copy whose link is just
		// coming back.
		await dispatch.restart();
		await first.reconnect();
		await second.reconnect();
		expect(await second.poll([], 50)).toEqual({ waiting: true });
		expect(await first.poll([channel.id], 300)).toEqual({ waiting: true });
		expect(await credentials()).not.toEqual([]);
		// Nobody uses it for as long as any idle Planner is kept: it goes as any does.
		open.delete(channel.id);
		skew.ms += POOL_RUNNER_RELEASE_MS.windows + 1_000;
		await dispatch.runtime.sweep();
		expect(await first.poll([channel.id])).toMatchObject({ kind: "planners", planners: [] });
		expect(await credentials()).toEqual([]);
	});

	it("after a restart, starts a pool machine's Planner nowhere else until that machine keeps it or its copy has ended", async () => {
		let { first, second, visit, channel, url, restart, skew, storage } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// Its backend holds a live credential there.
		await first.credential();
		// The server starts again; the other pool machine connects first.
		await restart();
		await second.reconnect();
		await visit();
		expect(await second.poll([], 50)).toEqual({ waiting: true });
		// The machine that ran it comes back: it keeps it.
		await first.reconnect();
		expect(await first.poll([], 300)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(await second.poll([], 50)).toEqual({ waiting: true });
		// Again, and this time it never comes back: once its time is up, its copy there is ended (its
		// credential goes) and only then the other machine starts it.
		await restart();
		await second.reconnect();
		await visit();
		expect(await second.poll([], 50)).toEqual({ waiting: true });
		skew.ms += POOL_RECOVERY_MS + 1_000;
		expect(await second.poll([], 300)).toMatchObject({ planners: [{ id: channel.id, url }] });
		expect(
			await storage.plannerCredentials.forDocument(
				first.id,
				channel.id,
				new Date(Date.now() + skew.ms),
			),
		)
			.toEqual([]);
	});

	it("after a restart, a live runner's credential asked for before its runners are read waits, then is given", async () => {
		let { first, visit, channel, url, restart, storage, send } = await pooled(undefined, {
			encryptionKey: new Uint8Array(32).fill(3),
		});
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let credential = await first.credential();
		// The server starts again, and storage is slow to say what its pool machines are.
		let read = Promise.withResolvers<void>();
		let pool = storage.machines.pool.bind(storage.machines);
		storage.machines.pool = async () => {
			await read.promise;
			return pool();
		};
		await restart();
		let answered = false;
		let asked = send("/api/connector/mcp-token", {
			bearer: first.token,
			headers: CONNECTOR,
			body: { planner: credential },
		}).finally(() => answered = true);
		await Bun.sleep(100);
		// Neither refused nor given while the runner isn't known yet: it waits.
		expect(answered).toBe(false);
		read.resolve();
		expect((await asked).status).toBe(200);
	});

	it("after a restart, keeps a Planner where its document's runner says it runs it, before anyone asks for it again, and ends its copy there before another machine starts it", async () => {
		let { first, second, visit, channel, url, restart, storage, skew } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		await first.credential();
		// After a restart the runner connects again and says it runs the document's Planner, though
		// nobody has the document open yet: storage's lease says it is that document's runner, so it
		// keeps it rather than being told to stop it.
		await restart();
		await first.reconnect();
		expect(await first.poll([channel.id], 300)).toEqual({ waiting: true });
		// Once that runner is lost, its copy there ends, and only then may another machine start it.
		await first.lose();
		let copies = () =>
			storage.plannerCredentials.forDocument(first.id, channel.id, new Date(Date.now() + skew.ms));
		for (let tries = 0; tries < 50 && (await copies()).length; tries++) await Bun.sleep(10);
		expect(await copies()).toEqual([]);
		await second.reconnect();
		await visit();
		expect(await second.poll([], 300)).toMatchObject({ planners: [{ id: channel.id, url }] });
	});

	it("after a restart, never drains a document's runner that may come back; once it is lost, it is spent, drained and retired", async () => {
		let { first, visit, channel, url, restart, skew, send } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		await first.credential();
		await restart();
		let manage = (action: string) =>
			send(`/api/pool/machines/${first.id}/${action}`, { login: "member", body: {} });
		// It is the document's runner, which may still come back to keep its Planner.
		let leased = await manage("drain");
		expect(leased.status).toBe(409);
		expect(await leased.json()).toEqual({ error: "machine-leased" });
		// Once its time is up it is lost: spent, its copy there ended, so it drains and retires.
		skew.ms += POOL_RECOVERY_MS + 1_000;
		expect((await manage("drain")).status).toBe(204);
		expect((await manage("retire")).status).toBe(204);
	});

	it("after a restart, still ends an old copy whose credential expired before the Planner starts elsewhere", async () => {
		let { first, second, visit, channel, url, restart, skew } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		await first.credential();
		// The server is down past its credential's life, but not past what else its launch was given.
		skew.ms += 20 * 60_000;
		await restart();
		await second.reconnect();
		await visit();
		expect(await second.poll([], 50)).toEqual({ waiting: true });
		skew.ms += POOL_RECOVERY_MS + 1_000;
		expect(await second.poll([], 300)).toMatchObject({ planners: [{ id: channel.id, url }] });
	});

	it("puts a Planner in the pool's line while no pool machine is connected, so its demand shows", async () => {
		let { first, second, visit, channel, runtime } = await pooled();
		await first.lose();
		await second.lose();
		await visit();
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "Chopin pool",
			machineId: POOL_CHOICE,
			waiting: 1,
		});
	});

	it("releases a runner whose Planner is idle with its turn saved only once its copy there has ended, and only then leases its document another", async () => {
		let reachable = false;
		let { machine, visit, channel, url, skew, server, runtime, notices } = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			repositoryStores: {
				withdrawn: async () => {
					if (!reachable) throw new Error("the database server is out of reach");
				},
				endSlot: async () => {},
			},
		});
		let spare = {
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		} as const;
		let pool = await machine("pool-1", spare);
		let other = await machine("pool-2", spare);
		await visit();
		expect(await pool.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// Its Planner ran a turn, and what the turn left is saved.
		await ranOneTurn(server, pool, channel.id, true);
		await pool.poll([channel.id], 50);
		// Idle long enough, but its copy can't be ended: the runner stays its document's, its machine
		// isn't asked to run the Planner again, and no other machine starts it.
		skew.ms += POOL_RUNNER_RELEASE_MS.windows + 1_000;
		expect(await pool.poll([channel.id], 50)).toMatchObject({ kind: "planners", planners: [] });
		await runtime.plannerSeen(channel.id);
		expect(await other.poll([], 50)).toEqual({ waiting: true });
		// Once it can be, the runner is spent and its connector hears the Planner left. Open as the
		// document is, its Planner waits for no runner until its next turn, which leases the other.
		// Past an idle Planner's room wait, the stop that failed is still a stop, never finished as a
		// yield: nothing is said of what was dropped, and the runner is spent once it ends.
		skew.ms += POOL_PLANNER_YIELD_MS;
		await pool.poll([channel.id], 50);
		expect(notices).toEqual([]);
		expect((await runtime.leasedRunner(pool.id))?.document).toBe(channel.id);
		reachable = true;
		expect(await pool.poll([channel.id], 300)).toMatchObject({ yielded: [channel.id] });
		expect(notices).toEqual([]);
		expect(await runtime.leasedRunner(pool.id)).toBeUndefined();
		await runtime.plannerSeen(channel.id);
		expect(await other.poll([], 50)).toEqual({ waiting: true });
		await runtime.plannerAsked(channel.id, "chat-send", "U_member");
		expect(await other.poll([], 300)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(JSON.stringify(await pool.poll([], 50))).not.toContain(`"planners":[{`);
	});

	it("doesn't put a yielding Planner back in line if its machine is lost", async () => {
		let reachable = false;
		let { machine, visit, channel, storage, url, skew, runtime, server } = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			repositoryStores: {
				withdrawn: async () => {
					if (!reachable) throw new Error("the database server is out of reach");
				},
				endSlot: async () => {},
			},
		});
		// Each with room for one Planner.
		let sized = {
			headers: {
				[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8",
				...resourcesHeaders({
					host: { processors: 16, memoryMib: 32_768, multiVcpu: true },
					applied: {
						cpus: 8,
						memoryMib: 20_480,
						capped: true,
						agentProcessors: 4,
						agentMemoryMib: 16_384,
					},
				}),
			},
		} as const;
		let first = await machine("pool-1", sized);
		let notes = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: channel.repositoryId,
			repositoryOwner: channel.repositoryOwner,
			repositoryName: channel.repositoryName,
			title: "Notes document",
			createdBy: "U_member",
			now: new Date(),
		});
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		await ranOneTurn(server, first, channel.id, true);
		await visit(notes.id);
		await first.poll([channel.id], 50);
		// Its yield begins there, but its copy can't be ended yet.
		skew.ms += POOL_PLANNER_YIELD_MS + 1_000;
		await first.poll([channel.id], 50);
		reachable = true;
		await first.lose();
		let second = await machine("pool-2", sized);
		expect(await second.poll([])).toMatchObject({ planners: [{ id: notes.id }] });
		expect(await runtime.plannerStarting(channel.id)).toBeUndefined();
		await runtime.plannerAsked(channel.id, "chat-send", "U_member");
		let third = await machine("pool-3", sized);
		expect(await third.poll([])).toMatchObject({ planners: [{ id: channel.id, url }] });
	});

	it("never moves an idle Planner whose last turn isn't saved, whose worktree a background job left unsaved since, whose next turn was cut short, or whose client can't say, to make room", async () => {
		for (let how of ["unsaved", "unsaved since", "cut short", "unsaid"] as const) {
			let dispatch = await dispatchServer({ app: teamApp().app, operators: ["member"] });
			let { machine, visit, channel, storage, url, skew, runtime, server } = dispatch;
			let pool = await machine("pool-1", {
				headers: {
					[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8",
					...resourcesHeaders({
						host: { processors: 16, memoryMib: 32_768, multiVcpu: true },
						applied: {
							cpus: 8,
							memoryMib: 20_480,
							capped: true,
							agentProcessors: 4,
							agentMemoryMib: 16_384,
						},
					}),
				},
			});
			let notes = await storage.channels.create({
				id: crypto.randomUUID(),
				repositoryId: channel.repositoryId,
				repositoryOwner: channel.repositoryOwner,
				repositoryName: channel.repositoryName,
				title: "Notes document",
				createdBy: "U_member",
				now: new Date(),
			});
			await visit();
			expect(await pool.poll([])).toEqual({
				kind: "planners",
				planners: [{ id: channel.id, url }],
			});
			if (how === "unsaved") {
				let link = await ranOneTurn(server, pool, channel.id, false);
				// A background job that ran since, whose own session is saved, saves nothing of it.
				await ranBackgroundJob(server, link, channel.id, true);
			} else if (how === "unsaved since") {
				// Its turn was saved, but a background job since left the worktree unsaved.
				let link = await ranOneTurn(server, pool, channel.id, true);
				await ranBackgroundJob(server, link, channel.id, false);
			} else if (how === "cut short") {
				// Its turn was saved, but the next was cut short before it ended or said so.
				let link = await ranOneTurn(server, pool, channel.id, true);
				await cutShortTurn(server, link, channel.id);
			} else await (await pool.backend(undefined, channel.id)).next("attached");
			await visit(notes.id);
			await pool.poll([channel.id], 50);
			skew.ms += POOL_PLANNER_YIELD_MS + 60_000;
			expect(await pool.poll([channel.id], 300), how).toEqual({ waiting: true });
			expect((await runtime.plannerStarting(notes.id))?.waiting, how).toBe(1);
			if (how === "unsaid") continue;
			// One with files it hasn't saved keeps its runner, which is its document's alone, however
			// long it is idle: nothing it hadn't saved is dropped.
			skew.ms += 6 * 60 * 60_000;
			expect(await pool.poll([channel.id], 300), how).toEqual({ waiting: true });
		}
	});

	it("never releases the runner of a Planner whose client can't say whether it saved, however long it is idle", async () => {
		let dispatch = await dispatchServer({ app: teamApp().app, operators: ["member"] });
		let { machine, visit, channel, url, skew, open, notices, runtime } = dispatch;
		let spare = {
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		} as const;
		let pool = await machine("pool-1", spare);
		// Someone keeps the document open, so its Planner stays wanted however long it is idle.
		open.add(channel.id);
		await visit();
		expect(await pool.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// Its client offers nothing that says whether its turns are saved, and it runs one: a Planner
		// that has run none has nothing to save.
		let link = await pool.backend(undefined, channel.id);
		await link.next("attached");
		await pool.poll([channel.id], 50);
		let started = link.next("start").then(start => {
			link.send({ type: "started", session: start.session });
		});
		let session = await dispatch.server.links.at(-1)!.startSession("planner-session", {
			channelId: channel.id,
			isolated: false,
		});
		cleanups.push(() => session.doDestroy?.());
		await started;
		let turn = session.doPromptTurn({ prompt: "outline", skills: [], tools: [], emit: () => {} });
		await pool.poll([channel.id], 50);
		let { turn: id } = await link.next("turn");
		link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
		await turn;
		await pool.poll([channel.id], 50);
		// Hours idle, it keeps its runner, and nothing it hadn't saved is dropped.
		for (let hour = 0; hour < 6; hour++) {
			skew.ms += 60 * 60_000;
			expect(await pool.poll([channel.id], 300)).toEqual({ waiting: true });
		}
		expect(notices).toEqual([]);
		// Its next message runs there, not on a fresh runner.
		let fresh = await machine("pool-2", spare);
		await runtime.plannerAsked(channel.id, "chat-send", "U_member");
		expect(await fresh.poll([], 300)).toEqual({ waiting: true });
		expect(dispatch.server.attachments.attached(channel.id)).toBe(true);
	});

	it("closes a runner whose document now needs what it lacks: its Planner's copy ends, and only then is it spent and the document leases one that has it", async () => {
		let reachable = false;
		let { machine, visit, channel, storage, url } = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			repositoryStores: {
				withdrawn: async () => {
					if (!reachable) throw new Error("the database server is out of reach");
				},
				endSlot: async () => {},
			},
		});
		let spare = (capabilities: string) => ({
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: capabilities },
		} as const);
		let pool = await machine("pool-1", spare("os:linux,arch:x64,size:8"));
		await visit();
		expect(await pool.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// Its document now needs what this runner lacks: it closes. Its Planner, not running a turn, stops
		// there, but its copy can't be ended yet, so the runner isn't spent and nothing leases another.
		await storage.channels.setNeeds({ id: channel.id, needs: ["tool:cuda"] });
		let cuda = await machine("pool-cuda", spare("os:linux,arch:x64,size:8,tool:cuda"));
		await visit();
		expect(JSON.stringify(await pool.poll([channel.id], 50))).not.toContain(`"planners":[{`);
		expect(await cuda.poll([], 50)).toEqual({ waiting: true });
		// Once its copy has ended, it is spent, and the document's Planner leases the one that has it.
		reachable = true;
		await pool.poll([], 300);
		await visit();
		expect(await cuda.poll([], 300)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
	});

	it("never drains a document's runner, as a scaler that read it as a spare would; drains a spare, and the runner once released", async () => {
		let { first, second, visit, channel, url, send, skew } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let manage = (machine: { id: string }, action: string) =>
			send(`/api/pool/machines/${machine.id}/${action}`, { login: "member", body: {} });
		let leased = await manage(first, "drain");
		expect(leased.status).toBe(409);
		expect(await leased.json()).toEqual({ error: "machine-leased" });
		expect((await manage(second, "drain")).status).toBe(204);
		expect((await manage(second, "retire")).status).toBe(204);
		// Its Planner attaches and runs no turn, and nothing else of its document comes: released after
		// 10 minutes, the runner is spent, then drained and retired.
		await (await first.backend(undefined, channel.id)).next("attached");
		await first.poll([channel.id], 50);
		skew.ms += POOL_RUNNER_RELEASE_MS.windows + 1_000;
		await first.poll([channel.id], 300);
		await first.poll([], 50);
		expect((await manage(first, "drain")).status).toBe(204);
		expect((await manage(first, "retire")).status).toBe(204);
	});

	it("closes a runner past its life: its Planner stops as soon as its turn is saved, with no idle wait, and the document takes a fresh spare", async () => {
		let { first, second, visit, channel, url, skew, server, runtime } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// A turn runs there, and goes on past the runner's life.
		let link = await first.backend(AGENT_FEATURES.portableIdle, channel.id);
		await link.next("attached");
		let started = link.next("start").then(start => {
			link.send({ type: "started", session: start.session });
		});
		let session = await server.links.at(-1)!.startSession("planner-session", {
			channelId: channel.id,
			isolated: false,
		});
		cleanups.push(() => session.doDestroy?.());
		await started;
		let turn = session.doPromptTurn({ prompt: "outline", skills: [], tools: [], emit: () => {} });
		let { turn: id } = await link.next("turn");
		skew.ms += POOL_RUNNER_MAX_LIFE_MS - 60_000;
		expect(await first.poll([channel.id], 50)).toEqual({ waiting: true });
		expect((await runtime.runnerStatus(channel.id))?.phase).toBe("ready");
		expect(await runtime.runnerTurnHeld(channel.id)).toBe(false);
		// Past its life it closes: nothing new starts there, a turn asked now included, but the turn
		// running goes on.
		skew.ms += 2 * 60_000;
		expect(await first.poll([channel.id], 50)).toEqual({ waiting: true });
		expect(await runtime.runnerTurnHeld(channel.id)).toBe(true);
		expect((await runtime.leasedRunner(first.id))?.document).toBe(channel.id);
		expect(await second.poll([], 50)).toEqual({ waiting: true });
		// The turn ends and is saved: the Planner stops there at once, the runner is spent, and the
		// document's next Planner leases the spare.
		link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
		await turn;
		link.send({
			type: "flushed",
			session: "planner-session",
			turn: id,
			flushed: true,
			snapshot: null,
		});
		await Bun.sleep(20);
		expect(await first.poll([channel.id], 300)).toMatchObject({ yielded: [channel.id] });
		expect(await runtime.leasedRunner(first.id)).toBeUndefined();
		expect(await runtime.runnerTurnHeld(channel.id)).toBe(false);
		await visit();
		expect(await second.poll([], 300)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
	});

	it("tells a document how far its runner has come: waiting at its place, starting, connecting, ready, and nothing once released", async () => {
		let dispatch = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
		});
		let spare = {
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		} as const;
		let { machine, visit, channel, storage, url, skew, server, runtime } = dispatch;
		let busy = await machine("pool-busy", spare);
		let document = (title: string) =>
			storage.channels.create({
				id: crypto.randomUUID(),
				repositoryId: channel.repositoryId,
				repositoryOwner: channel.repositoryOwner,
				repositoryName: channel.repositoryName,
				title,
				createdBy: "U_member",
				now: new Date(),
			});
		// Another document holds the only spare.
		let notes = await document("Notes");
		await visit(notes.id);
		expect(await busy.poll([])).toMatchObject({ planners: [{ id: notes.id }] });
		// No work on the pool and no runner: nothing to say but its OS.
		expect(await runtime.runnerStatus(channel.id)).toEqual({ os: "linux" });
		// Its Planner waits, first in line, then a document asked for after it waits second.
		await visit();
		await busy.poll([notes.id], 50);
		let later = await document("Later");
		await visit(later.id);
		await busy.poll([notes.id], 50);
		expect(await runtime.runnerStatus(channel.id)).toEqual({
			os: "linux",
			phase: "waiting",
			position: 1,
		});
		expect(await runtime.runnerStatus(later.id)).toEqual({
			os: "linux",
			phase: "waiting",
			position: 2,
		});
		// A VM pairs, not yet connected: one is coming for the first in line.
		let { machine: paired } = await dispatch.machines.pairPool("pool-new");
		await storage.machines.reportCapabilities(paired.id, ["os:linux", "arch:x64", "size:8"]);
		expect((await runtime.runnerStatus(channel.id))?.phase).toBe("starting");
		expect(await runtime.runnerStatus(later.id)).toMatchObject({ phase: "waiting", position: 2 });
		// Another spare connects: coming for it too, so it stays starting before the spare leases
		// itself to it, and the one behind it is starting as well.
		let fresh = await machine("pool-fresh", spare);
		expect(await runtime.runnerStatus(channel.id)).toEqual({ os: "linux", phase: "starting" });
		expect((await runtime.runnerStatus(later.id))?.phase).toBe("starting");
		// It leases itself to the first in line; the one behind it moves up.
		expect(await fresh.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await runtime.runnerStatus(channel.id)).toEqual({ os: "linux", phase: "connecting" });
		expect(await runtime.runnerStatus(later.id)).toMatchObject({ phase: "starting" });
		// Its Planner attaches there: ready, and ready while it is idle.
		await ranOneTurn(server, fresh, channel.id, true);
		expect(await runtime.runnerStatus(channel.id)).toEqual({ os: "linux", phase: "ready" });
		// Released after 10 minutes idle with its turn saved: open as it is, its Planner waits for no
		// runner until its next turn, so there is nothing to say.
		await fresh.poll([channel.id], 50);
		skew.ms += POOL_RUNNER_RELEASE_MS.windows + 1_000;
		expect(await fresh.poll([channel.id], 300)).toMatchObject({ yielded: [channel.id] });
		await runtime.plannerSeen(channel.id);
		await busy.poll([], 50);
		expect(await runtime.runnerStatus(channel.id)).toEqual({ os: "linux" });
		// Its next turn takes a fresh runner: it waits for one.
		await runtime.plannerAsked(channel.id, "chat-send", "U_member");
		await busy.poll([], 50);
		expect((await runtime.runnerStatus(channel.id))?.phase).toBe("waiting");
		void url;
	});

	it("tells each document its place in the order the line leases runners in: a person served less recently first", async () => {
		let dispatch = await dispatchServer({ app: teamApp().app, operators: ["member"] });
		let { machine, channel, storage, url, runtime, open } = dispatch;
		let spare = {
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		} as const;
		let busy = await machine("pool-busy", spare);
		let document = (title: string, createdBy: string) =>
			storage.channels.create({
				id: crypto.randomUUID(),
				repositoryId: channel.repositoryId,
				repositoryOwner: channel.repositoryOwner,
				repositoryName: channel.repositoryName,
				title,
				createdBy,
				now: new Date(),
			});
		// Member's own document holds the only runner, so member was served last.
		open.add(channel.id);
		await runtime.plannerAsked(channel.id, "chat-send", "U_member");
		expect(await busy.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// Then member asks for two more, and rival for one after them.
		let first = await document("First", "U_member");
		let second = await document("Second", "U_member");
		let rivals = await document("Rival's", "U_rival");
		for (
			let [id, by] of [[first.id, "U_member"], [second.id, "U_member"], [rivals.id, "U_rival"]]
		) {
			open.add(id!);
			await runtime.plannerAsked(id!, "chat-send", by);
		}
		await busy.poll([channel.id], 50);
		// Rival, never served, goes first, though asked for last.
		let place = async (id: string) => (await runtime.runnerStatus(id))?.position;
		expect([await place(rivals.id), await place(first.id), await place(second.id)]).toEqual([
			1,
			2,
			3,
		]);
		// The one told it is first is the one a spare takes.
		let fresh = await machine("pool-fresh", spare);
		expect(await fresh.poll([])).toEqual({ kind: "planners", planners: [{ id: rivals.id, url }] });
		expect([await place(first.id), await place(second.id)]).toEqual([1, 2]);
	});

	it("a closing runner's attached Planner with files it hasn't saved runs its turns there, whoever asks, and stops once saved (C1)", async () => {
		let { first, visit, channel, url, storage, server, runtime } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// Its last turn isn't saved, so it doesn't stop at once when its document's needs change.
		let link = await ranOneTurn(server, first, channel.id, false);
		await storage.channels.setNeeds({ id: channel.id, needs: ["tool:cuda"] });
		await first.poll([channel.id], 50);
		expect(runtime.runnerState(first.id)).toMatchObject({ vm: "closing", planner: "idle" });
		// A turn started on its link itself, as any caller would, is refused there.
		let started = link.next("start").then(start => {
			link.send({ type: "started", session: start.session });
		});
		let session = await server.links.at(-1)!.startSession("held-session", {
			channelId: channel.id,
			isolated: false,
		});
		cleanups.push(() => session.doDestroy?.());
		await started;
		let turn = session.doPromptTurn({ prompt: "go on", skills: [], tools: [], emit: () => {} });
		let { turn: id } = await link.next("turn");
		link.send({ type: "turn-end", session: "held-session", turn: id, status: "finished" });
		await turn;
		expect(runtime.runnerState(first.id)).toMatchObject({ vm: "closing", planner: "idle" });
		// Saved, it stops there.
		link.send({
			type: "flushed",
			session: "held-session",
			turn: id,
			flushed: true,
			snapshot: "snap-1",
			omitted: [],
		});
		await Bun.sleep(20);
		await first.poll([channel.id], 50);
		expect(runtime.runnerState(first.id).planner).not.toBe("idle");
	});

	it("keeps a lost runner its document's until its Planner's copy there has ended, and only then leases another (C3)", async () => {
		let reachable = false;
		let { machine, visit, channel, url, runtime, skew } = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			repositoryStores: {
				withdrawn: async () => {
					if (!reachable) throw new Error("the database server is out of reach");
				},
				endSlot: async () => {},
			},
		});
		let spare = {
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		} as const;
		let first = await machine("pool-1", spare);
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		await first.credential();
		let second = await machine("pool-2", spare);
		await first.lose();
		// Its Planner never attached there: it is waited for, as it may only be changing connections.
		expect(runtime.runnerState(first.id)).toMatchObject({ vm: "open", connected: false });
		skew.ms += POOL_RUNNER_RECOVERY_MS + 1_000;
		await second.poll([], 50);
		// Gone, but its Planner's copy can't be ended: still its document's, so nothing else is leased.
		expect(runtime.runnerState(first.id)).toMatchObject({ gone: "away", vm: "closing" });
		await visit();
		expect(await second.poll([], 50)).toEqual({ waiting: true });
		expect(await runtime.leasedRunner(second.id)).toBeUndefined();
		// Once it ends, the runner is spent, and the Planner leases the other.
		reachable = true;
		expect(await second.poll([], 300)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(runtime.runnerState(first.id).vm).toBe("spent");
	});

	it("wakes the machines and says so when a released document's Planner is asked for again (H5)", async () => {
		let { first, visit, channel, server, runtime, skew, announced } = await pooled();
		await visit();
		await first.poll([]);
		await ranOneTurn(server, first, channel.id, true);
		await first.poll([channel.id], 50);
		skew.ms += POOL_RUNNER_RELEASE_MS.windows + 1_000;
		expect(await first.poll([channel.id], 300)).toMatchObject({ yielded: [channel.id] });
		await visit();
		announced.length = 0;
		// Open all along, it was in use: a turn asked of it now still wakes and says so.
		await runtime.plannerAsked(channel.id, "chat-send", "U_member");
		expect(announced).toContain(channel.id);
	});

	it("counts in the demand a document per spare it will lease, refuses a VM that reports no size, and shows one kept from before under none", async () => {
		let dispatch = await dispatchServer({ app: teamApp().app, operators: ["member"] });
		let { machine, channel, storage, runtime, open, send, machines } = dispatch;
		await machine("pool-1", {
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		});
		// A VM that reports no size connects to nothing: it is refused, saying what it lacks.
		let sizeless = await machines.pairPool("pool-sizeless");
		let refused = await send("/api/connector/connections", {
			bearer: sizeless.token,
			body: { label: "pool-sizeless", checkouts: [] },
			headers: { ...CONNECTOR, [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64" },
		});
		expect(refused.status).toBe(422);
		expect(await refused.json()).toMatchObject({
			error: "pool-labels-invalid",
			message: expect.stringContaining("size:<cores>"),
		});
		// One kept from before VMs were refused so stands under none, where the deploy sees it.
		await storage.machines.reportCapabilities(sizeless.machine.id, ["os:linux", "arch:x64"]);
		let other = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: channel.repositoryId,
			repositoryOwner: channel.repositoryOwner,
			repositoryName: channel.repositoryName,
			title: "Other",
			createdBy: "U_member",
			now: new Date(),
		});
		for (let id of [channel.id, other.id]) {
			open.add(id);
			await runtime.plannerAsked(id, "chat-send", "U_member");
			await runtime.plannerStarting(id);
		}
		let demand = await (await send("/api/pool/demand", { login: "member" })).json();
		// Two documents wait, and one spare will take the first: one is left for the scaler.
		expect(demand.unplaceable).toEqual([
			expect.objectContaining({ needs: ["os:linux", "size:8"], count: 1 }),
		]);
		expect(demand.counts).toEqual(expect.arrayContaining([
			expect.objectContaining({ os: "linux", spares: 1, waiting: 2 }),
			expect.objectContaining({ os: "none", spares: 0, pairing: 1 }),
		]));
	});

	it("tells a document whose runner was lost that it waits for another, and that the pool has none of its OS left", async () => {
		let { machine, visit, channel, url, runtime, skew, send } = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
		});
		let first = await machine("pool-1", {
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		});
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect((await runtime.runnerStatus(channel.id))?.phase).toBe("connecting");
		await first.lose();
		// Its Planner never attached there: it is waited for, as it may only be changing connections,
		// still its document's runner.
		expect(await runtime.leasedRunner(first.id)).toMatchObject({ document: channel.id });
		expect((await runtime.runnerStatus(channel.id))?.phase).not.toBe("waiting");
		skew.ms += POOL_RUNNER_RECOVERY_MS + 1_000;
		await send("/api/pool/demand", { login: "member" });
		for (let tries = 0; tries < 50; tries++) {
			if ((await runtime.runnerStatus(channel.id))?.phase === "waiting") break;
			await Bun.sleep(10);
		}
		expect(await runtime.runnerStatus(channel.id)).toEqual({
			os: "linux",
			phase: "waiting",
			position: 1,
			reason: "no-machine-for-os",
		});
		expect(await runtime.leasedRunner(first.id)).toBeUndefined();
	});

	it("moves a Planner to another pool machine once its machine is lost", async () => {
		let { first, second, visit, channel, url, runtime, skew } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		await first.lose();
		// Its Planner never attached there: no other machine is given it while it is waited for.
		expect(await second.poll([], 50)).toEqual({ waiting: true });
		skew.ms += POOL_RUNNER_RECOVERY_MS + 1_000;
		for (let tries = 0; tries < 50; tries++) {
			if ((await runtime.plannerStarting(channel.id))?.machineId === second.id) break;
			await second.poll([], 50);
		}
		expect(await second.poll([], 300)).toMatchObject({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
	});

	it("tells a document's people when its Planner's machine stopped before its last turn's files were saved", async () => {
		for (let saved of [false, true]) {
			let { first, second, visit, channel, url, server, notices } = await pooled();
			await visit();
			expect(await first.poll([])).toEqual({
				kind: "planners",
				planners: [{ id: channel.id, url }],
			});
			let link = await ranOneTurn(server, first, channel.id, saved);
			// The machine stops abruptly: its backend's link drops, then its connection.
			link.socket.close();
			await link.closed;
			await first.lose();
			await second.poll([], 300);
			let told: Array<[string, string]> = saved
				? []
				: [[
					channel.id,
					"This session's machine stopped before the last reply's file changes were saved. Its conversation is kept.",
				]];
			expect(notices, String(saved)).toEqual(told);
			// The machine it then went to stops too before it attached: that is told once already.
			await second.lose();
			await visit();
			await first.reconnect();
			await first.poll([], 300);
			expect(notices, String(saved)).toEqual(told);
		}
	});

	it("tells a document's people when the pool machine running its Planner stopped before its last turn's files were saved", async () => {
		for (let saved of [false, true]) {
			let { machine, visit, channel, url, server, notices } = await dispatchServer();
			let laptop = await machine("laptop");
			let desk = await machine("desk");
			await visit();
			expect(await laptop.poll([])).toEqual({
				kind: "planners",
				planners: [{ id: channel.id, url }],
			});
			let link = await ranOneTurn(server, laptop, channel.id, saved);
			// The machine stops abruptly: its backend's link drops, then its connection.
			link.socket.close();
			await link.closed;
			await laptop.lose();
			expect(await desk.poll([], 300), String(saved)).toEqual({ waiting: true });
			expect(notices, String(saved)).toEqual(
				saved
					? []
					: [[
						channel.id,
						"This session's machine stopped before the last reply's file changes were saved. Its conversation is kept.",
					]],
			);
		}
	});

	it("runs one Planner of a person's at a time on the pool where the server caps them", async () => {
		let { first, second, visit, channel, storage, url, runtime } = await pooled({ planners: 1 });
		let notes = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: channel.repositoryId,
			repositoryOwner: channel.repositoryOwner,
			repositoryName: channel.repositoryName,
			title: "Notes document",
			createdBy: "U_member",
			now: new Date(),
		});
		await visit();
		await visit(notes.id);
		let asked = [await first.poll([]), await second.poll([])];
		// member's cap is one Planner: the other document waits, though a machine is free.
		expect(asked).toEqual([{ kind: "planners", planners: [{ id: channel.id, url }] }, {
			waiting: true,
		}]);
		// Its people are told it waits in the pool's line, and where.
		let starting = await runtime.plannerStarting(notes.id);
		expect(starting).toEqual({ login: "Chopin pool", machineId: POOL_CHOICE, waiting: 1 });
		expect(startingRefusal(undefined, starting!.waiting)).toEqual({
			reason: "waiting",
			message: "This session is waiting for a machine, 1st in line, so this message wasn't sent. "
				+ "Send it again once it's running.",
		});
	});

	it("runs each of a person's Planners on the pool at once while it has room, with no cap set", async () => {
		let { first, second, visit, channel, storage, url } = await pooled();
		let notes = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: channel.repositoryId,
			repositoryOwner: channel.repositoryOwner,
			repositoryName: channel.repositoryName,
			title: "Notes document",
			createdBy: "U_member",
			now: new Date(),
		});
		await visit();
		await visit(notes.id);
		let asked = [await first.poll([]), await second.poll([])];
		expect(asked).toEqual([
			{ kind: "planners", planners: [{ id: channel.id, url }] },
			{ kind: "planners", planners: [{ id: notes.id, url }] },
		]);
	});
});

describe("a pool machine taking investigations from the line", () => {
	/** Start an investigation of the document as `login`, which waits in the line for a machine. */
	async function investigate(
		send: (path: string, options: never) => Promise<Response>,
		document: string,
		login: string,
	) {
		let id = crypto.randomUUID();
		await send(`/api/documents/${document}/experiments`, {
			login,
			body: { id, brief: "Measure startup" },
		} as never);
		let started = await send(`/api/documents/${document}/experiments/${id}/run`, {
			login,
			body: {},
		} as never);
		return { id, started };
	}

	it("offers an investigation as a guest launch, and nothing once its machine drains", async () => {
		let { machine, send, channel } = await dispatchServer({ app: teamApp().app });
		let headers: Record<string, string> = {};
		let box = await machine("build-box", { headers });
		let first = await investigate(send as never, channel.id, "member");
		expect(first.started.status).toBe(200);
		expect(await box.call("wait_for_work")).toMatchObject({ id: first.id, kind: "experiment" });
		// member's: its connector runs it apart from everything else on the machine.
		expect(await box.call("claim_experiment", { id: first.id })).toMatchObject({ guest: true });
		let cancelled = await send(`/api/documents/${channel.id}/experiments/${first.id}/cancel`, {
			login: "member",
			body: {},
		});
		expect(cancelled.status).toBe(200);
		// Its connector starts draining: nothing new is offered, and with no other machine to take
		// it, a new one is refused up front.
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await box.call("wait_for_work")).toMatchObject({ waiting: true });
		let second = await investigate(send as never, channel.id, "member");
		expect(second.started.status).toBe(409);
		expect(await second.started.json()).toMatchObject({ error: "no-workspace" });
		expect(await box.call("claim_experiment", { id: second.id })).toMatchObject({
			error: expect.any(String),
		});
	});

	it("offers investigations in turn by person: whoever was served longest ago goes first", async () => {
		let { machine, send, channel } = await dispatchServer({ app: teamApp().app });
		let box = await machine("build-box");
		let first = await investigate(send as never, channel.id, "member");
		expect(await box.call("wait_for_work")).toMatchObject({ id: first.id, kind: "experiment" });
		expect(await box.call("claim_experiment", { id: first.id })).toMatchObject({ guest: true });
		// member asked first again, but their turn was taken by the claim: rival's goes next.
		let again = await investigate(send as never, channel.id, "member");
		let rivals = await investigate(send as never, channel.id, "rival");
		await send(`/api/documents/${channel.id}/experiments/${first.id}/cancel`, {
			login: "member",
			body: {},
		});
		expect(await box.call("wait_for_work")).toMatchObject({ id: rivals.id, kind: "experiment" });
		expect(await box.call("claim_experiment", { id: rivals.id })).toMatchObject({ guest: true });
		await send(`/api/documents/${channel.id}/experiments/${rivals.id}/cancel`, {
			login: "rival",
			body: {},
		});
		expect(await box.call("wait_for_work")).toMatchObject({ id: again.id, kind: "experiment" });
	});

	it("runs a Windows document's Planner and investigations on a Windows pool machine whose connector runs them apart", async () => {
		let { machine, send, visit, storage, channel, url, runtime } = await dispatchServer({
			app: teamApp().app,
		});
		await storage.channels.setNeeds({ id: channel.id, needs: ["os:windows"] });
		let headers = {
			...WINDOWS_SESSIONS,
			[CONNECTOR_GUESTS_HEADER]: "1",
			[CONNECTOR_CAPABILITIES_HEADER]: "os:windows,arch:x64,size:8",
		};
		await visit();
		let pool = await machine("win-pool-1", {
			headers,
		});
		expect(await pool.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect((await runtime.plannerStarting(channel.id))?.machineId).toBe(pool.id);
		let { id, started } = await investigate(send as never, channel.id, "member");
		expect(started.status).toBe(200);
		expect(await pool.call("wait_for_work")).toMatchObject({ id, kind: "experiment" });
	});

	it("hands back what the line gave a machine that it hadn't started when it drains or disconnects", async () => {
		for (let how of ["drains", "disconnects"] as const) {
			let { machine, send, channel, runtime, skew } = await dispatchServer({
				app: teamApp().app,
			});
			let headers: Record<string, string> = {};
			let laptop = await machine("laptop", { headers });
			let { id, started } = await investigate(send as never, channel.id, "member");
			expect(started.status).toBe(200);
			expect(await runtime.service.store.get(id)).toMatchObject({
				state: "queued",
				connectionId: laptop.connectionId,
			});
			if (how === "drains") {
				headers[CONNECTOR_DRAINING_HEADER] = "1";
				expect(await laptop.call("wait_for_work")).toMatchObject({ waiting: true });
				// Back in the line, never interrupted.
				expect(await runtime.service.store.get(id), how).toMatchObject({
					state: "queued",
					connectionId: POOL_CHOICE,
				});
			} else {
				expect((await laptop.disconnect()).status).toBe(200);
				// It hadn't started it, so the machine is waited for, as it may only be changing
				// connections: the investigation stays its own until it has been away for long.
				expect(await runtime.service.store.get(id), how).toMatchObject({
					state: "queued",
					connectionId: laptop.connectionId,
				});
				skew.ms += POOL_RUNNER_RECOVERY_MS + 1_000;
			}
			// The next machine takes it, never interrupted.
			let desk = await machine("desk");
			expect(await desk.call("wait_for_work"), how).toMatchObject({ id, kind: "experiment" });
		}
	});
});

describe("a person asking for a Planner that is not there", () => {
	it("asks the machines again even though the document was already in use, which opening it again does not", async () => {
		let { machine, runtime, channel, visit } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		expect((await laptop.poll([])).kind).toBe("planners");
		// How long a poll that has nothing new to hear waits, once `act` has happened to it.
		let waited = async (act: () => Promise<unknown>) => {
			let began = Date.now();
			let polling = laptop.poll([channel.id], 1_500);
			await Bun.sleep(150);
			await act();
			await polling;
			return Date.now() - began;
		};
		expect(await waited(() => runtime.plannerSeen(channel.id))).toBeGreaterThan(1_200);
		expect(await waited(() => runtime.plannerAsked(channel.id, "chat-retry"))).toBeLessThan(900);
	});

	it("tells the machine that will start it, once, in its next Planner poll, and tells a machine nobody asked nothing", async () => {
		let { machine, runtime, channel, visit, url } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		expect((await laptop.poll([])).kind).toBe("planners");
		let desk = await machine("desk");
		// Opening it again is not asking: the poll hears nothing.
		let polling = laptop.poll([channel.id], 600);
		await Bun.sleep(100);
		await runtime.plannerSeen(channel.id);
		expect(await polling).toEqual({ waiting: true });
		// Asking for it lists it, with the same list it already runs, in the poll that is waiting.
		polling = laptop.poll([channel.id], 3_000);
		await Bun.sleep(100);
		await runtime.plannerAsked(channel.id, "chat-retry");
		expect(await polling).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
			retry: [channel.id],
		});
		// Said once: the next poll hears nothing more of it.
		expect(await laptop.poll([channel.id], 400)).toEqual({ waiting: true });
		// Asked while no poll waits: the first poll after hears it at once.
		await runtime.plannerAsked(channel.id, "chat-retry");
		expect(await laptop.poll([channel.id], 3_000)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
			retry: [channel.id],
		});
		// A machine that was not the one asked is told nothing.
		await runtime.plannerAsked(channel.id, "chat-retry");
		expect(await desk.poll([], 400)).not.toHaveProperty("retry");
	});

	it("gives a Retry its whole minute to be heard from when it is asked, however long finding its machine took", async () => {
		let { machine, runtime, channel, visit, url, storage, skew } = await dispatchServer();
		let laptop = await machine("laptop");
		await visit();
		expect((await laptop.poll([])).kind).toBe("planners");
		// Reading where its Planner starts takes over a minute.
		let read = storage.channels.get.bind(storage.channels);
		let slow = true;
		storage.channels.get = (async (id: string) => {
			if (slow && (new Error().stack ?? "").includes("plannerStarting")) {
				slow = false;
				skew.ms += 61_000;
			}
			return read(id);
		}) as typeof storage.channels.get;
		await runtime.plannerAsked(channel.id, "chat-retry");
		expect(await laptop.poll([channel.id], 3_000)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
			retry: [channel.id],
		});
	});
});

describe("a burst of documents a Planner turn makes", () => {
	it("every document create_document makes with an instruction in one turn leases a pool machine at once, and each one's backend attaches", async () => {
		let dispatch = await dispatchServer();
		let { machine, storage, runtime, channel: source } = dispatch;
		let session = {
			session: { id: "session-U_member", userId: "U_member" },
			user: { id: "U_member", login: "member", avatarUrl: "" },
		} as unknown as AuthenticatedSession;
		let deps: NewDocumentDeps = {
			channel: id => storage.channels.get(id),
			deleting: () => false,
			login: async () => session,
			repository: async () => ({
				id: "R_score",
				owner: "octo-org",
				name: "score",
				fullName: "octo-org/score",
				private: true,
				url: "https://github.test/octo-org/score",
				defaultBranch: "main",
				permissions: { pull: true, push: true, admin: false },
			}),
			branchHead: async () => "0123456789abcdef0123456789abcdef01234567",
			origin: async () => undefined,
			created: async () => undefined,
			create: (creator, input) =>
				createDocument({ storage, clock: () => new Date() }, {}, creator, input),
			modelChoice: async () => undefined,
			invoke: async ({ channel, user }) => {
				await runtime.plannerAsked(channel.id, "chat-send", user.id);
				return undefined;
			},
			appOrigin: "https://chopin.test",
		};
		let burst = 12;
		// The turn's fan-out: many documents all at once, with no per-turn cap.
		let made = await Promise.all(
			Array.from({ length: burst }, (_, index) =>
				createNewDocument(deps, {
					sourceId: source.id,
					creator: {
						userId: "U_member",
						handle: "member",
						claimantSessionId: "session-U_member",
					},
					arguments: {
						idempotencyKey: `part-${index + 1}`,
						title: `Part ${index + 1}`,
						brief: {
							goal: `Part ${index + 1} of the work.`,
							constraints: [],
							settledDecisions: [],
							openQuestions: [],
							repositoryFindings: [],
						},
						document: `# Part ${index + 1}\n\nOne part of the work.\n`,
						instruction: `Draft part ${index + 1}.`,
					},
					announce: async () => {},
				})),
		);
		let ids = made.map(result => {
			if (!result.ok) throw new Error(JSON.stringify(result));
			return result.document.id;
		});
		expect(new Set(ids).size).toBe(burst);
		// Each document leases a pool machine of its own as the spares poll.
		let spares = [];
		let placed: string[] = [];
		for (let index = 0; index < burst; index++) {
			let spare = await machine(`pool-${index + 1}`);
			let asked = await spare.poll([]);
			expect(asked.kind).toBe("planners");
			expect(asked.planners).toHaveLength(1);
			spares.push(spare);
			placed.push(asked.planners[0].id);
		}
		expect(placed.toSorted()).toEqual(ids.toSorted());
		// Each one's backend attaches, all at once, and none is left starting.
		let links = await Promise.all(spares.map((spare, at) => spare.backend(undefined, placed[at])));
		await Promise.all(links.map(link => link.next("attached")));
		for (let id of ids) expect(await runtime.plannerStarting(id)).toBeUndefined();
	});
});
