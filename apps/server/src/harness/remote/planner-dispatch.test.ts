import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { MICROVMS, WINDOWS_SESSIONS } from "../../testing/microvms";
import { testLease } from "../../storage/contract-support";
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
	CONNECTOR_UPDATE_REQUIRED,
	CONNECTOR_VERSION_HEADER,
	POOL_CHOICE,
	resourcesHeaders,
} from "@chopin/protocol/connector";

import { Machines } from "../../auth/machines";
import {
	CONNECTOR_PROTOCOLS,
	NONPORTABLE_YIELD_MS,
	PLANNER_IDLE_MS,
	PLANNER_PATIENCE_MS,
	POOL_PLANNER_YIELD_MS,
	POOL_RECOVERY_MS,
	POOL_RUNNER_MAX_LIFE_MS,
	POOL_RUNNER_RELEASE_MS,
	registerExperimentRoutes,
} from "../../experiments/routes";
import { runnerKey } from "../../experiments/runner-key";
import { Router } from "../../http/router";
import {
	linkAuth,
	linkServer,
	machineToken,
	rawLink,
	upgradeRequest,
} from "../../testing/agent-link";
import { createHumanInput } from "../atomic/human-input";
import { hostInputRoom } from "../../testing/decisions";
import {
	disconnectedMessage,
	notAttachedMessage,
	reconnectingMessage,
	startingMessage,
} from "./attachments";
import { MachinePlanners } from "./machine-planners";
import { RepositoryStores } from "../../machine-store/repositories";
import { FakeMachineStoreServer } from "../../machine-store/fake-server.test-fixtures";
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
	...MICROVMS,
};

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/**
 * A HARNESS=remote server whose accounts pair machines that connect checkouts of octo-org/score,
 * choose them for the linked document, and run its Planner on them over the agent connection.
 */
/** What a turn on a closing runner is refused with, in these tests. */
const RUNNER_HELD = "This document's runner closes; its next turn starts on a fresh one.";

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
	} = {},
) {
	let linked = await linkAuth();
	let { auth, storage, sessions, cookies, channel } = linked;
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	/** Documents open in Chopin now, as `main.ts` says from its rooms; and how far the clock moved. */
	let open = new Set<string>();
	/** The documents whose Planner status was announced to their rooms, in order. */
	let announced: string[] = [];
	/** What was said in documents' Chats about their Planners, by document. */
	let notices: Array<[string, string]> = [];
	let skew = { ms: 0 };
	let clock = () => new Date(Date.now() + skew.ms);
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
			origin: auth.config.origin,
			clientId: "client",
			authorize: async (userId, token) => (await auth.admission.user(token)).id === userId,
			lease: () => lease,
		});
		planners = new MachinePlanners({
			machines,
			sessions,
			storage,
			github: auth.github,
			config: auth.config,
			// As main.ts wires it: every credential a machine is handed passes the routes' one gate.
			machineMay: (machine, purpose, documentId, requester) =>
				runtime.machineMay(machine, purpose, documentId, requester),
		});
		stores = storesServer && new RepositoryStores({
			storage,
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
				turnHeld: async channelId =>
					await runtime?.runnerTurnHeld(channelId) ? RUNNER_HELD : undefined,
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
				pairings: {},
				config: {
					...auth.config,
					...operators ? { operators: new Set(operators) } : {},
					...encryptionKey ? { encryptionKey } : {},
				},
			} as never,
			{
				lease: () => lease,
				changed: () => {},
				context: async () => ({ source: "# Context", revision: 0 }),
				...runsPlanners ? { planners } : {},
				...ai ? { ai: () => ({}) as never } : {},
				...app ? { app } : {},
				...caps ? { caps } : {},
				...repositoryStores ? { repositoryStores: repositoryStores as RepositoryStores } : {},
				...stores ? { repositoryStores: stores } : {},
				attachments: () => server.attachments,
				documentOpen: id => open.has(id),
				plannerStatus: id => announced.push(id),
				plannerNotice: (id, text) => notices.push([id, text]),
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
	// As main.ts wires them: a login that ends releases what it holds, and a teammate's Planner held
	// through a login delegated from a requester's sign-in ends with their last one.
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
	/** Pair a machine for `login` and connect its checkout, as `chopin connect` does. */
	async function machine(
		login: string,
		userId: string,
		label: string,
		connector: {
			plannerCommand?: boolean;
			/** Connect with no checkout, as a connector does where it clones what it needs. */
			bare?: boolean;
			/** The chopin release it says it runs. */
			version?: string;
			/** What else it says on every request, such as its host's size. */
			headers?: Record<string, string>;
			/** A pool machine an operator paired, which `login` and `userId` don't own. */
			pool?: boolean;
		} = {},
	) {
		let { machine, token } = connector.pool
			? await machines.pairPool(label)
			: await machines.pair({
				userId,
				label,
				repositories: [],
				autoRun: false,
				grant: {
					accessToken: machineToken(login),
					accessExpiresIn: 28_800,
					refreshToken: `${login}-${label}-refresh`,
					refreshExpiresIn: 15_897_600,
				},
			});
		/** `chopin connect` on the machine: a connection of its own, as after a restart. */
		async function connect() {
			let opened = await send("/api/connector/connections", {
				bearer: token,
				body: connector.bare
					? { label: "score", checkouts: [] }
					: { repository: "octo-org/score", commit: "a".repeat(40), label: "score" },
				headers: {
					...CONNECTOR,
					[CONNECTOR_VERSION_HEADER]: connector.version ?? "dev",
					...(connector.plannerCommand ?? true ? { [CONNECTOR_PLANNER_COMMAND_HEADER]: "1" } : {}),
					...connector.headers,
				},
			});
			expect(opened.status).toBe(200);
			return (await opened.json()).token as string;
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
		async function poll(planners?: string[], waitMs = 300, leaving?: string[]) {
			let response = await send("/connector/mcp", {
				bearer: connection,
				headers: { ...CONNECTOR, ...connector.headers },
				body: {
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "wait_for_work",
						arguments: planners ? { planners, ...leaving ? { leaving } : {} } : {},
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
		let connectionId = runtime.connections.lookup(connection).connection.id;
		let reconnect = async () => {
			connection = await connect();
		};
		return {
			id: machine.id,
			token,
			connectionId,
			poll,
			told: () => told,
			call,
			credential,
			backend,
			report,
			disconnect,
			reconnect,
		};
	}
	/** Where the document's work runs, as `login` reads it: read-only. */
	let choice = async (login: string) =>
		(await send(`/api/documents/${channel.id}/machine`, { login })).json();
	/** `GET /api/connector/machines` as a signed-in person: their own machines. */
	let listing = async (login: string) =>
		(await (await send("/api/connector/machines", { login })).json()).machines as Array<
			Record<string, unknown>
		>;
	/** Someone opens the document in Chopin; closing it starts its idle time. */
	let visit = async (id = channel.id) => {
		open.add(id);
		await runtime.plannerUsed(id);
	};
	let url = expect.stringContaining(`https://chopin.test/`);
	return {
		...linked,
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
		builds,
		skew,
		send,
		machine,
		choice,
		listing,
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
			let { machine, send, channel } = await dispatchServer({ ai });
			let laptop = await machine("member", "U_member", "laptop");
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
		let laptop = await machine("member", "U_member", "laptop");
		await visit();
		await laptop.poll([]);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "member",
			machineId: laptop.id,
		});

		// One launch that exited is a transient failure: the document still just says starting, and
		// counts the launch it waits on, the second.
		expect((await laptop.report(failing(channel.id, 1))).status).toBe(200);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "member",
			machineId: laptop.id,
			attempt: 2,
		});

		// The second in a row is not. What the backend printed stays on the machine: the document's
		// people read only its kind and how it ended.
		let printed = "unsafe-checkout: ~/src/score's own git configuration sets a credential helper";
		let before = Date.now();
		expect(await (await laptop.report(failing(channel.id, 2, printed))).json())
			.toEqual({ recorded: true });
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "member",
			machineId: laptop.id,
			attempt: 3,
			failure: {
				attempts: 2,
				reason: "It stopped before it connected (exit 1). The machine's log has the details",
				at: expect.any(String),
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
			login: "member",
			machineId: laptop.id,
		});
	});

	it("goes when the connector says its backend stays up, or the machine stops being asked for the document", async () => {
		let { machine, visit, runtime, channel } = await dispatchServer();
		let headers: Record<string, string> = {};
		let laptop = await machine("member", "U_member", "laptop", { headers });
		await visit();
		await laptop.poll([]);
		await laptop.report(failing(channel.id, 3));
		expect((await runtime.plannerStarting(channel.id))?.failure?.attempts).toBe(3);
		// A launch that stays up: no failure to report any more.
		expect(await (await laptop.report({ document: channel.id })).json())
			.toEqual({ recorded: true });
		expect((await runtime.plannerStarting(channel.id))?.failure).toBeUndefined();

		// A failure of the laptop does not follow the document to the desk, once the laptop drains.
		await laptop.report(failing(channel.id, 2));
		let desk = await machine("member", "U_member", "desk");
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await laptop.poll([channel.id])).toMatchObject({ planners: [] });
		await desk.poll([]);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "member",
			machineId: desk.id,
		});
	});

	it("is taken only from a machine Chopin asked to run the document's Planner, for its people to read", async () => {
		let { machine, visit, runtime, channel, send } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let desk = await machine("member", "U_member", "desk");
		let rival = await machine("rival", "U_rival", "rival-box");
		await visit();
		await laptop.poll([]);

		// Not asked: the line placed it on the laptop, so neither the desk nor rival's machine may.
		for (let other of [desk, rival]) {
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
		let laptop = await machine("member", "U_member", "laptop", { version: "0.0.22" });
		await visit();
		await laptop.poll([]);
		await laptop.credential();
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "member",
			machineId: laptop.id,
		});
		// The second credential means the first launch is over, and it never attached.
		await laptop.credential();
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "member",
			machineId: laptop.id,
			attempt: 2,
		});
		// The third: two launches in a row exited, as a connector that could say so would have told.
		await laptop.credential();
		let starting = (await runtime.plannerStarting(channel.id))!;
		expect(starting).toMatchObject({ attempt: 3, failure: { attempts: 2 } });
		expect(starting.failure!.reason).toBe(
			"It started and stopped again before it connected. It runs chopin 0.0.22, "
				+ "which can't say why: run `chopin update` on it",
		);
		expect(Date.parse(starting.failure!.at)).toBeGreaterThan(0);
		// The people of the document are told it as they are told a connector's own report.
		expect(startingMessage(starting.login, starting.failure)).toStartWith(
			"Can't connect to @member's machine: It started and stopped again before it connected.",
		);
	});

	it("never tells the document's people a line the backend printed, only its kind, whatever it echoes", async () => {
		let { machine, visit, runtime, channel } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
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
				let told = JSON.stringify(failure) + startingMessage("member", failure);
				for (let secret of PROVIDER_SECRETS) {
					expect({ shape, leaked: told.includes(secret) }).toEqual({ shape, leaked: false });
				}
			}
			// A program it can't find says so, from the line or from how it ended.
			await laptop.report(failing(channel.id, 2, "bash: atomic-acp: command not found"));
			expect((await runtime.plannerStarting(channel.id))!.failure!.reason)
				.toBe("Its program wasn't found (exit 1). The machine's log has the details");
		} finally {
			warn.mockRestore();
		}
	});

	it("is told from the machine's own launches without asking a current connector to update", async () => {
		let { machine, visit, runtime, channel } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop", { version: "0.0.26" });
		await visit();
		await laptop.poll([]);
		for (let launch = 0; launch < 3; launch++) await laptop.credential();
		let reason = (await runtime.plannerStarting(channel.id))!.failure!.reason;
		expect(reason).toBe("It started and stopped again before it connected");
		// What the connector itself reports is more than this, and is what is told instead.
		await laptop.report({
			document: channel.id,
			failure: { attempts: 3, how: "exit 127", reason: "not-found", at: Date.now() },
		});
		expect((await runtime.plannerStarting(channel.id))!.failure).toEqual({
			attempts: 3,
			reason: "Its program wasn't found (exit 127). The machine's log has the details",
			at: expect.any(String),
		});
	});

	it("goes once the Planner attaches, and a launch that attached is not counted against the next", async () => {
		let { machine, visit, runtime, channel, server } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop", { version: "0.0.22" });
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
			login: "member",
			machineId: laptop.id,
		});
	});

	it("says a machine that was asked and has not answered is not answering, once it has had its time", async () => {
		let { machine, visit, runtime, channel, skew, announced } = await dispatchServer();
		let old = await machine("member", "U_member", "old-box", { version: "0.0.22" });
		await visit();
		await old.poll([]);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "member",
			machineId: old.id,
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
				+ "run `chopin update` on it",
			at: expect.any(String),
		});

		// One that started its backend and has none attached says so instead.
		await old.credential();
		expect((await runtime.plannerStarting(channel.id))!.failure).toMatchObject({
			attempts: 0,
			reason: expect.stringContaining("It started but hasn't connected yet."),
		});
	});

	it("does not run its patience out for a machine that is not the one asked, or for one that attached", async () => {
		let { machine, visit, runtime, channel, skew } = await dispatchServer();
		let headers: Record<string, string> = {};
		let laptop = await machine("member", "U_member", "laptop", { headers });
		await visit();
		await laptop.poll([]);
		await runtime.plannerStarting(channel.id);
		skew.ms += PLANNER_PATIENCE_MS + 1_000;
		expect((await runtime.plannerStarting(channel.id))?.failure?.attempts).toBe(0);
		// The laptop drains, so the document moves to the desk: it has not waited at all yet.
		let desk = await machine("member", "U_member", "desk");
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		await laptop.poll([channel.id]);
		await desk.poll([]);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "member",
			machineId: desk.id,
		});
	});

	it("is what an @chopin request is told while the Planner cannot start, instead of to try again in a moment", () => {
		expect(startingMessage("mona")).toBe(
			"Still connecting to @mona's machine. Try again in a moment.",
		);
		expect(
			startingMessage("mona", {
				attempts: 3,
				reason: "unsafe-checkout: refused",
				at: "2026-11-04T02:00:00.000Z",
			}),
		).toBe(
			"Can't connect to @mona's machine: unsafe-checkout: refused. Try again once that is fixed.",
		);
		// How often it was tried is never said, whether it was or the machine has not answered.
		expect(
			startingMessage("mona", {
				attempts: 0,
				reason: "It hasn't answered yet",
				at: "2026-11-04T02:00:00.000Z",
			}),
		).toBe(
			"Can't connect to @mona's machine: It hasn't answered yet. Try again once that is fixed.",
		);
		// The pool is named as the pool, never as someone's machine.
		expect(startingMessage("Chopin pool", undefined, undefined, true)).toBe(
			"Still connecting to the pool. Try again in a moment.",
		);
		expect(
			startingMessage(
				"Chopin pool",
				{
					attempts: 2,
					reason: "It didn't start on 2 pool machines in a row, within 10 minutes each",
					at: "2026-11-04T02:00:00.000Z",
				},
				undefined,
				true,
			),
		).toBe(
			"Can't start on the pool: It didn't start on 2 pool machines in a row, within 10 minutes each. Send a message to try again.",
		);
	});

	it("refuses in plain words that name none of Chopin's own terms, only a machine and the person's work", () => {
		let internal = /planner|attach|\bheld\b|\bdecisions?\b|@chopin/i;
		let at = "2026-11-04T02:00:00.000Z";
		let messages = [
			notAttachedMessage(
				"https://chopin.test/documents/octo-org/score/plan",
				"octo-org/score",
				true,
			),
			notAttachedMessage("https://chopin.test/documents/octo-org/score/plan", "octo-org/score"),
			disconnectedMessage("mona"),
			disconnectedMessage(undefined),
			reconnectingMessage("mona"),
			reconnectingMessage(undefined),
			startingMessage("mona"),
			// The reason is the machine's own words, kept as reported, so a neutral one is used here.
			startingMessage("mona", { attempts: 3, reason: "exit 127", at }),
			startingMessage("Chopin pool", undefined, undefined, true),
			startingMessage("Chopin pool", { attempts: 2, reason: "exit 127", at }, undefined, true),
		];
		for (let message of messages) expect(internal.test(message), message).toBe(false);
		expect(notAttachedMessage("u", "r", true)).toStartWith("Connect a machine to get a reply.");
		expect(notAttachedMessage("u", "r")).toStartWith("Connect a machine to get a reply.");
		// A refused message is not kept, so what it is told says it was not sent and what to do.
		expect(disconnectedMessage("mona")).toBe(
			"@mona's machine is offline, so this message wasn't sent. Send it again when it's back.",
		);
		expect(disconnectedMessage(undefined)).toBe(
			"The machine is offline, so this message wasn't sent. Send it again when it's back.",
		);
		expect(reconnectingMessage("mona")).toBe(
			"Still connecting to @mona's machine, so this message wasn't sent. Send it again in a moment.",
		);
		expect(reconnectingMessage(undefined)).toBe(
			"Still connecting to the machine, so this message wasn't sent. Send it again in a moment.",
		);
		for (
			let message of [
				disconnectedMessage("mona"),
				disconnectedMessage(undefined),
				reconnectingMessage("mona"),
				reconnectingMessage(undefined),
			]
		) {
			expect(message, message).not.toMatch(/kept|picks up/);
		}
	});

	it("keeps what is told short and plain", async () => {
		let { machine, visit, runtime, channel } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await visit();
		await laptop.poll([]);
		await laptop.report(failing(channel.id, 2, `\u001b[31m${"x".repeat(1_500)}\u0007\r\nend`));
		let reason = (await runtime.plannerStarting(channel.id))!.failure!.reason;
		expect(reason).toBe(
			"It stopped before it connected (exit 1). The machine's log has the details",
		);
		// A report that says nothing about why still says how it ended.
		await laptop.report({
			document: channel.id,
			failure: { attempts: 2, how: "signal SIGKILL", at: Date.now() },
		});
		expect((await runtime.plannerStarting(channel.id))!.failure).toEqual({
			attempts: 2,
			reason: "It stopped before it connected (signal SIGKILL). The machine's log has the details",
			at: expect.any(String),
		});
		// How it ended is told only as an exit code or a signal.
		await laptop.report({
			document: channel.id,
			failure: { attempts: 2, how: "exit 1: Bearer gho_secretvalue1234567890", at: Date.now() },
		});
		expect((await runtime.plannerStarting(channel.id))!.failure!.reason)
			.toBe("It stopped before it connected. The machine's log has the details");
		// Malformed ones are refused.
		for (
			let body of [{ document: channel.id, failure: { attempts: 0, how: "x", at: 1 } }, {
				failure: {},
			}]
		) {
			expect((await laptop.report(body)).status).toBe(409);
		}
	});
});

describe("a document's Planner on the machine the line placed it on", () => {
	it("tells that machine to run it, and stops it there once the machine drains, for another", async () => {
		let { machine, visit, choice, channel, server, url } = await dispatchServer();
		let headers: Record<string, string> = {};
		let laptop = await machine("member", "U_member", "laptop", { headers });
		let desk = await machine("member", "U_member", "desk");
		// Nobody uses the document: no machine runs its Planner.
		expect(await laptop.poll([])).toEqual({ waiting: true });

		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: null, machine: laptop.id });
		// Nothing changed for a connector already running it, or for the machine it isn't on.
		expect(await laptop.poll([channel.id])).toEqual({ waiting: true });
		expect(await desk.poll([])).toEqual({ waiting: true });

		let first = await laptop.backend();
		await first.next("attached");
		expect((await choice("member")).planner)
			.toEqual({ state: "attached", login: "member", machine: laptop.id });

		// The laptop drains: its idle Planner stops there, and the desk takes it from the line.
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await laptop.poll([channel.id])).toMatchObject({ kind: "planners", planners: [] });
		expect(await desk.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await first.next("refused")).toMatchObject({ code: "access-revoked" });
		expect((await first.closed).code).toBe(LINK_CLOSE.forbidden);
		let second = await desk.backend();
		await second.next("attached");
		expect(server.attachments.holder(channel.id)).toBe("member");
	});

	it("tells a machine running a deleted document's Planner who deleted it, and then to forget its disk", async () => {
		let { machine, visit, channel, server, storage, runtime, send, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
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
		let laptop = await machine("member", "U_member", "laptop");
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
		let laptop = await machine("member", "U_member", "laptop", { headers });
		let desk = await machine("member", "U_member", "desk");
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
			stopped: { [channel.id]: "Chopin moved this document's Planner off laptop." },
		});
		// Told once.
		expect(await laptop.poll([], 50)).toEqual({ waiting: true });
	});

	it("keeps why a machine's Planner stopped for its new token when its old one was replaced as a poll answered", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, storage, runtime, send, url } = dispatch;
		let laptop = await machine("member", "U_member", "laptop");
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
			origin: dispatch.auth.config.origin,
			clientId: "client",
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
			body: { repository: "octo-org/score", commit: "a".repeat(40), label: "score" },
			headers: { ...CONNECTOR, [CONNECTOR_PLANNER_COMMAND_HEADER]: "1" },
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
		expect(JSON.parse((await response.json()).result.content[0].text)).toEqual({
			kind: "planners",
			planners: [],
			stopped: {
				[channel.id]: "ana deleted this document, so laptop stopped running its Planner.",
			},
		});
	});

	it("never takes over a Planner another account holds", async () => {
		let { machine, visit, choice, channel, server, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let rivals = await machine("rival", "U_rival", "rival-box");
		let held = await rivals.backend();
		await held.next("attached");

		await visit();
		// Named by the machine it runs on, as anyone else's is.
		expect((await choice("member")).planner).toEqual({
			state: "held",
			login: "rival",
			machine: null,
			label: "rival-box",
			owner: "rival",
		});
		expect(await laptop.poll([])).toEqual({ waiting: true });
		expect(server.attachments.holder(channel.id)).toBe("rival");

		// Once the rival lets go and its grace period ends, the member's machine is asked.
		held.send({ type: "detach" });
		let answer;
		for (let deadline = Date.now() + 4_000; Date.now() < deadline;) {
			// Each change wakes the poll, which waits again while the rival still holds it.
			answer = await laptop.poll([], 1_000);
			if (answer.kind) break;
		}
		expect(answer).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect((await choice("member")).planner.state).toBe("starting");
	});

	it("withdraws a machine's credential once it is no longer asked, so it never attaches later", async () => {
		let { machine, visit, open, runtime, channel, server, url, skew } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		// The laptop's backend has its credential, and has yet to attach when nobody uses the
		// document any more.
		let credential = await laptop.credential();
		open.delete(channel.id);
		skew.ms += PLANNER_IDLE_MS + 1_000;
		await runtime.sweep();
		expect(await laptop.poll([channel.id])).toMatchObject({ kind: "planners", planners: [] });
		expect(await upgrade(server.url, credential)).toBe(401);
		expect(server.attachments.attached(channel.id)).toBe(false);
	});

	it("asks one machine for the Planners of documents in several repositories", async () => {
		let { machine, visit, channel, send, storage, url } = await dispatchServer();
		let notes = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_notes",
			repositoryOwner: "octo-org",
			repositoryName: "notes",
			title: "Notes document",
			createdBy: "U_member",
			now: new Date(),
		});
		// Connected with a checkout of octo-org/score only.
		let laptop = await machine("member", "U_member", "laptop", { bare: true });
		await visit();
		await visit(notes.id);
		let asked = await laptop.poll([]);
		expect(asked.kind).toBe("planners");
		expect(asked.planners.map((item: { id: string }) => item.id).sort())
			.toEqual([channel.id, notes.id].sort());
		expect(asked.planners).toContainEqual({ id: notes.id, url });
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
		let plain = await machine("member", "U_member", "plain", { plannerCommand: false });
		await visit();
		expect(await plain.poll([])).toEqual({ waiting: true });
		expect((await choice("member")).planner.state).not.toBe("starting");
	});

	it("says in each Planner credential when a writer last reset the Planner, so its disk from before goes", async () => {
		let { machine, send, channel, storage } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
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
		let laptop = await dispatch.machine("member", "U_member", "laptop");
		let issue = spyOn(dispatch.planners, "issue");
		let ask = (headers: Record<string, string>) =>
			send("/api/connector/planner", {
				bearer: laptop.token,
				headers,
				body: { document: channel.id },
			});
		// chopin 0.0.30, from before microVMs, is told to update, whatever it says of its agents.
		let older = await ask({
			...CONNECTOR,
			[CONNECTOR_VERSION_HEADER]: "0.0.30",
			[CONNECTOR_PROTOCOL_HEADER]: "7",
		});
		expect(older.status).toBe(409);
		let told = await older.json();
		expect(told.error).toBe(CONNECTOR_UPDATE_REQUIRED);
		expect(told.message).toStartWith("chopin 0.0.30 runs agents outside a microVM");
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

	it("stops the Planner when its machine disconnects or is revoked, and gives it no credential once its owner can't push", async () => {
		let { machine, visit, channel, server, send, auth } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await visit();
		expect((await laptop.poll([])).planners).toHaveLength(1);
		let link = await laptop.backend();
		await link.next("attached");
		expect((await laptop.disconnect()).status).toBe(200);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(server.attachments.attached(channel.id)).toBe(false);

		let desk = await machine("member", "U_member", "desk");
		expect((await desk.poll([])).planners).toHaveLength(1);
		link = await desk.backend();
		await link.next("attached");
		let revoked = await send(`/api/connector/machines/${desk.id}/revoke`, {
			login: "member",
			body: {},
		});
		expect(revoked.status).toBe(200);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });

		let tower = await machine("member", "U_member", "tower");
		expect((await tower.poll([])).planners).toHaveLength(1);
		let access = auth.github.repositoryAccess;
		auth.github.repositoryAccess = async (token, owner, name) => {
			let repository = await access(token, owner, name);
			return repository && token.includes("-machine-")
				? { ...repository, permissions: { ...repository.permissions, push: false } }
				: repository;
		};
		// Its backend's next credential, which it asks for before it attaches or as one runs out.
		let renewed = await send("/api/connector/planner", {
			bearer: tower.token,
			headers: CONNECTOR,
			body: { document: channel.id },
		});
		expect(renewed.status).toBe(403);
		expect(await renewed.json()).toEqual({ error: "repository-forbidden" });
	});
});

describe("a document's Planner, placed by the line", () => {
	it("runs on the first machine that takes it from the line, once someone uses the document", async () => {
		let { machine, visit, choice, channel, runtime, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let desk = await machine("member", "U_member", "desk");
		// Nobody has opened it yet, so no machine runs its Planner.
		expect(await desk.poll([])).toEqual({ waiting: true });
		expect(await runtime.plannerStarting(channel.id)).toBeUndefined();

		await visit();
		expect(await desk.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await laptop.poll([])).toEqual({ waiting: true });
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: null, machine: desk.id });
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "member",
			machineId: desk.id,
		});

		let link = await desk.backend();
		await link.next("attached");
		expect((await choice("member")).planner)
			.toEqual({ state: "attached", login: "member", machine: desk.id });
		expect(await runtime.plannerStarting(channel.id)).toBeUndefined();
	});

	it("after a restart, starts a Planner nowhere else until the machine that ran it keeps it or its copy has ended", async () => {
		let { machine, visit, channel, url, restart, skew, storage } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let desk = await machine("member", "U_member", "desk");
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

	it("keeps naming the machine whose backend holds the Planner, and listing it connected, while a new process has yet to hear from its connector", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, choice, channel, url, listing } = dispatch;
		let desk = await machine("member", "U_member", "desk");
		await visit();
		expect(await desk.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let first = await desk.backend();
		await first.next("attached");

		// A deploy: every connection is forgotten, and the connector has not asked again.
		await dispatch.restart();
		expect((await choice("member")).machines[0]).toMatchObject({ id: desk.id, connected: false });

		// Its backend, with the credential it was given, is back first: the machine is running.
		let second = await desk.backend();
		await second.next("attached");
		let after = await choice("member");
		expect(after.planner).toEqual({ state: "attached", login: "member", machine: desk.id });
		expect(after.machines[0]).toMatchObject({ id: desk.id, connected: true });
		expect((await listing("member")).find(value => value.id === desk.id)).toMatchObject({
			connected: true,
		});
	});

	it("runs nowhere while no machine can run Planners", async () => {
		let { machine, visit, choice, channel, runtime } = await dispatchServer();
		let plain = await machine("member", "U_member", "plain", { plannerCommand: false });
		let rivals = await machine("rival", "U_rival", "rival-box", { plannerCommand: false });
		await visit();
		expect(await plain.poll([])).toEqual({ waiting: true });
		expect(await rivals.poll([])).toEqual({ waiting: true });
		expect((await choice("member")).planner.state).not.toBe("starting");
		expect((await runtime.plannerStarting(channel.id))?.machineId).not.toBe(plain.id);
	});

	it("keeps the Planner on its machine when another comes online, and moves it when that machine disconnects", async () => {
		let { machine, visit, choice, channel, server, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let first = await laptop.backend();
		await first.next("attached");

		// Other machines connect: the Planner stays where it is.
		let desk = await machine("member", "U_member", "desk");
		let tower = await machine("member", "U_member", "tower");
		expect(await desk.poll([])).toEqual({ waiting: true });
		expect(await tower.poll([])).toEqual({ waiting: true });
		expect(await laptop.poll([channel.id])).toEqual({ waiting: true });
		expect(server.attachments.holding(channel.id)?.machineId).toBe(laptop.id);

		// Its machine disconnects: the next machine to take from the line runs it, and no other.
		expect((await laptop.disconnect()).status).toBe(200);
		expect(await first.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(await desk.poll([], 1_000)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(await tower.poll([])).toEqual({ waiting: true });
		let second = await desk.backend();
		await second.next("attached");
		expect((await choice("member")).planner)
			.toEqual({ state: "attached", login: "member", machine: desk.id });
	});

	it("stops the Planner once nobody has used the document for a while", async () => {
		let { machine, visit, channel, runtime, open, skew, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let link = await laptop.backend();
		await link.next("attached");

		// Open, it keeps its Planner however long it stays open.
		skew.ms = PLANNER_IDLE_MS * 2;
		await runtime.sweep();
		expect(await laptop.poll([channel.id])).toEqual({ waiting: true });

		// Closed, it keeps it a while longer, then the Planner stops.
		open.delete(channel.id);
		await runtime.sweep();
		skew.ms += PLANNER_IDLE_MS - 1_000;
		await runtime.sweep();
		expect(await laptop.poll([channel.id])).toEqual({ waiting: true });
		skew.ms += 2_000;
		await runtime.sweep();
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(await laptop.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: expect.stringContaining("Nobody has used this document") },
		});
	});

	/** A Default machine Planner, attached and running a session, on a document nobody has open. */
	async function unwatched(resumable = false) {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, server, runtime, open } = dispatch;
		let laptop = await machine("member", "U_member", "laptop");
		await visit();
		await laptop.poll([]);
		let link = await laptop.backend(resumable ? "resumable-sessions" : undefined);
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
		let { link, room, idle } = await unwatched();
		link.send({
			type: "input-request",
			request: "ship",
			session: "planner-session",
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		let [card] = await room.cards(1);
		expect(await idle(PLANNER_IDLE_MS + 60_000)).toBe(true);
		expect(await idle(PLANNER_IDLE_MS * 4)).toBe(true);
		expect(room.plan.records.get(card!.id)?.status).toBe("open");

		await room.answer(card!.id, [0]);
		expect(await link.next("input-result")).toMatchObject({ status: "answered", value: true });
		expect(await idle(PLANNER_IDLE_MS - 1_000)).toBe(true);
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
		expect(await idle(PLANNER_IDLE_MS + 60_000)).toBe(true);
		expect(await idle(PLANNER_IDLE_MS * 4)).toBe(true);

		link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
		await Bun.sleep(50);
		expect(await idle(PLANNER_IDLE_MS - 1_000)).toBe(true);
		expect(await idle(2_000)).toBe(false);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
	});

	it("keeps a Planner whose machine went quiet, with its work, however long it stays away, and offers its document to no other machine", async () => {
		let { link, room, laptop, idle, machine, channel, runtime, server, url, choice } =
			await unwatched(true);
		link.send({
			type: "input-request",
			request: "ship",
			session: "planner-session",
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		await room.cards(1);
		let desk = await machine("member", "U_member", "desk");
		// The machine sleeps: its backend's link and its connector's connection both end.
		link.socket.close();
		await link.closed;
		await laptop.disconnect();
		await Bun.sleep(100);
		expect(server.attachments.status(channel.id)).toEqual({
			state: "disconnected",
			login: "member",
		});
		// What the document's machine menu reads says the same, not that a Planner is starting.
		expect((await choice("member")).planner)
			.toEqual({ state: "disconnected", login: "member", machine: laptop.id });
		// Hours past the idle period, with nobody viewing: nothing stops it, and no other machine
		// of its owner is asked to take the document over.
		for (let ms of [PLANNER_IDLE_MS + 60_000, PLANNER_IDLE_MS * 4, PLANNER_IDLE_MS * 40]) {
			await runtime.sweep();
			expect(await idle(ms)).toBe(false);
			expect(await desk.poll([])).toEqual({ waiting: true });
			expect(server.attachments.status(channel.id)).toEqual({
				state: "disconnected",
				login: "member",
			});
		}
		// It wakes: its connector is asked for the document again, and its backend resumes.
		await laptop.reconnect();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let back = await laptop.backend("resumable-sessions");
		await back.next("attached");
		back.send({ type: "resume", sessions: [{ session: "planner-session", requests: ["ship"] }] });
		expect(await back.next("resumed")).toEqual({
			type: "resumed",
			sessions: [{ session: "planner-session", requests: ["ship"] }],
		});
	});

	it("gives a quiet teammate's machine back its held Planner only while its owner can still push", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, server, auth, skew } = dispatch;
		let box = await machine("rival", "U_rival", "build-box");
		await visit();
		await box.poll([]);
		let link = await box.backend("resumable-sessions");
		await link.next("attached");
		let room = await hostInputRoom();
		cleanups.push(room.close);
		let started = link.next("start").then(start => {
			link.send({ type: "started", session: start.session });
		});
		let session = await server.links.at(-1)!.startSession("planner-session", {
			channelId: channel.id,
			isolated: false,
			humanInput: report => createHumanInput(room.room, report),
		});
		cleanups.push(() => session.doDestroy?.());
		await started;
		link.send({
			type: "input-request",
			request: "ship",
			session: "planner-session",
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		await room.cards(1);
		// The machine goes quiet with member's work kept for it there.
		link.socket.close();
		await link.closed;
		await box.disconnect();
		await Bun.sleep(100);
		expect(server.attachments.status(channel.id)).toMatchObject({ state: "disconnected" });
		// Meanwhile its owner can no longer push to the repository, as GitHub says when next asked.
		let github = auth.github;
		let asked = github.repositoryAccess;
		github.repositoryAccess = async (token, owner, name) =>
			token.startsWith("rival-machine") ? undefined : asked(token, owner, name);
		skew.ms += 11 * 60_000;
		await box.reconnect();
		expect(await box.poll([])).not.toMatchObject({ planners: [{ id: channel.id }] });
		// Its copy there ends, and the next machine takes the Planner from the line.
		let laptop = await machine("member", "U_member", "laptop");
		expect(await laptop.poll([], 1_000)).toMatchObject({ planners: [{ id: channel.id }] });
	});

	it("does not stop an actively replying Planner when its machine's connector disconnects", async () => {
		let { link, laptop, session, channel, server } = await unwatched(true);
		let turn = session.doPromptTurn({
			prompt: "outline the plan",
			skills: [],
			tools: [],
			emit: () => {},
		});
		let { turn: id } = await link.next("turn");
		await turn;
		expect(server.attachments.waiting(channel.id)).toBe(false);
		expect(server.attachments.busy(channel.id)).toBe(true);
		expect(server.attachments.keeping(channel.id)).toBe(true);

		// The connector drops while the Planner is actively replying with no open question yet.
		await laptop.disconnect();
		await Bun.sleep(100);
		expect(server.attachments.attached(channel.id)).toBe(true);
		expect(link.messages.some(message => message.type === "refused")).toBe(false);

		link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
		await Bun.sleep(50);
	});

	it("includes a machine's restored/parked holds in plannerDocuments after a server restart even when inUse is empty", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, url, restart } = dispatch;
		let laptop = await machine("member", "U_member", "laptop");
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

		// Cut and restore holds in a fresh server process WITHOUT calling visit()/plannerUsed()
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
});

describe("a teammate's machine, which runs anyone's work from the line", () => {
	it("runs the Planner of a document whose creator has no machine, for its creator, never as its owner", async () => {
		let { machine, visit, choice, channel, runtime, server, url } = await dispatchServer();
		// The creator's own machine can't run Planners, so it doesn't count as theirs here.
		let plain = await machine("member", "U_member", "plain", { plannerCommand: false });
		let box = await machine("rival", "U_rival", "build-box");
		await visit();
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect((await choice("member")).planner)
			.toEqual({
				state: "starting",
				login: "rival",
				machine: null,
				label: "build-box",
				owner: "rival",
			});
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "rival",
			machineId: box.id,
		});

		expect(await plain.poll([])).toEqual({ waiting: true });

		let link = await box.backend();
		await link.next("attached");
		// A teammate's Planner on the machine is its requester's: the creator holds it, not rival.
		expect(server.attachments.holder(channel.id)).toBe("member");
		expect((await choice("member")).planner)
			.toEqual({
				state: "attached",
				login: "member",
				machine: null,
				label: "build-box",
				owner: "rival",
			});
	});

	it("starts a teammate's Planner only while its requester is signed in to Chopin, as a guest launch", async () => {
		let { machine, visit, channel, send, signOut } = await dispatchServer();
		let box = await machine("rival", "U_rival", "build-box");
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners" });
		let ask = () =>
			send("/api/connector/planner", {
				bearer: box.token,
				headers: CONNECTOR,
				body: { document: channel.id },
			});
		// The connector runs it apart from everything of rival's.
		expect(await (await ask()).json()).toMatchObject({ guest: true });
		// Without member's own sign-in there is nothing to hold it with, and rival's is never used.
		await signOut("member");
		let refused = await ask();
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({
			error: "requester-sign-in-required",
			message: "@member isn't signed in to Chopin now, so their Planner can't run on this machine.",
		});
	});

	it("gives a teammate's Planner tokens for its requester while it runs there, and none once it is withdrawn", async () => {
		let { app, minted, revoked } = teamApp();
		let { machine, visit, channel, send } = await dispatchServer({ app });
		let headers: Record<string, string> = {};
		let box = await machine("rival", "U_rival", "build-box", { headers });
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
		// token, and none of rival's in member's place.
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await box.poll([channel.id])).toMatchObject({ planners: [] });
		let renewed = await token();
		expect(renewed.status).toBe(409);
		expect(await renewed.json()).toMatchObject({ error: "run-unknown" });
		// Nor does its connector get a credential for it as rival's own Planner meanwhile.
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

	it("withdraws a teammate's Planner at once when a token renewal finds its machine's owner can no longer push", async () => {
		let { app } = teamApp();
		let { machine, visit, channel, send, auth } = await dispatchServer({ app });
		let box = await machine("rival", "U_rival", "build-box");
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners", planners: [{ id: channel.id }] });
		await box.credential();
		let token = () =>
			send("/api/connector/github-token", {
				bearer: box.token,
				headers: CONNECTOR,
				body: { repository: "octo-org/score", purpose: "planner", document: channel.id },
			});
		expect((await token()).status).toBe(200);
		// rival loses push access; GitHub says so to the renewal, well within the time a pass is held.
		let github = auth.github;
		let asked = github.repository!.bind(github);
		github.repository = async (token, owner, name) => {
			let found = await asked(token, owner, name);
			return token.startsWith("rival-machine") && found
				? { ...found, permissions: { ...found.permissions, push: false } }
				: found;
		};
		expect(await (await token()).json()).toMatchObject({ error: "repository-forbidden" });
		// The machine's next poll no longer runs it.
		expect(await box.poll([channel.id], 300)).toMatchObject({ kind: "planners", planners: [] });
	});

	it("withdraws a teammate's Planner at once when a credential renewal finds its machine's owner can no longer push", async () => {
		let { app } = teamApp();
		let { machine, visit, channel, send, auth } = await dispatchServer({ app });
		let box = await machine("rival", "U_rival", "build-box");
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners", planners: [{ id: channel.id }] });
		await box.credential();
		// rival loses push access; GitHub says so to the renewal, well within the time a pass is held.
		let github = auth.github;
		let asked = github.repositoryAccess.bind(github);
		github.repositoryAccess = async (token, owner, name) => {
			let found = await asked(token, owner, name);
			return token.startsWith("rival-machine") && found
				? { ...found, permissions: { ...found.permissions, push: false } }
				: found;
		};
		let renewed = await send("/api/connector/planner", {
			bearer: box.token,
			headers: CONNECTOR,
			body: { document: channel.id },
		});
		expect(await renewed.json()).toMatchObject({ error: "repository-forbidden" });
		// The machine's next poll no longer runs it.
		expect(await box.poll([channel.id], 300)).toMatchObject({ kind: "planners", planners: [] });
	});

	it("gives no credential for a teammate's Planner withdrawn before its connector asked for one, rival's least of all", async () => {
		let { machine, visit, channel, send } = await dispatchServer();
		let headers: Record<string, string> = {};
		let box = await machine("rival", "U_rival", "build-box", { headers });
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

	it("ends a teammate's Planner with its requester's last sign-in, rather than hold their token", async () => {
		let { machine, visit, channel, server, signOut, storage, sessions } = await dispatchServer();
		let box = await machine("rival", "U_rival", "build-box");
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
		let box = await machine("rival", "U_rival", "build-box");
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
		let box = await machine("rival", "U_rival", "build-box");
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

	it("never lets a teammate's Planner run on its machine's own AI setup", async () => {
		let { machine, visit, server, channel } = await dispatchServer({ sharedSetup: false });
		let box = await machine("rival", "U_rival", "build-box");
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners" });
		// A client that takes no launches would run every turn on rival's models or keys.
		let link = await box.backend();
		expect(await link.next("refused")).toMatchObject({
			code: "unsupported-version",
			message: GUEST_PLANNER_OUTDATED,
		});
		expect(server.attachments.holder(channel.id)).toBeUndefined();
	});

	it("finds a teammate's machine that connects after the document was opened", async () => {
		let { machine, visit, channel, url } = await dispatchServer();
		await visit();
		let box = await machine("rival", "U_rival", "build-box");
		expect(await box.poll([], 1_000)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
	});

	it("stops an idle Planner when its machine drains, and tells the machine why", async () => {
		let { machine, visit, channel, url } = await dispatchServer();
		let headers: Record<string, string> = {};
		let box = await machine("rival", "U_rival", "build-box", { headers });
		await visit();
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let link = await box.backend();
		await link.next("attached");

		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await box.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: "Chopin moved this document's Planner off build-box." },
		});
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
	});

	it("keeps an attached Planner on the teammate's machine when the creator's own comes online", async () => {
		let { machine, visit, channel, server, url } = await dispatchServer();
		let box = await machine("rival", "U_rival", "build-box");
		await visit();
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let link = await box.backend();
		await link.next("attached");
		let laptop = await machine("member", "U_member", "laptop");
		expect(await laptop.poll([])).toEqual({ waiting: true });
		expect(await box.poll([channel.id])).toEqual({ waiting: true });
		expect(server.attachments.holding(channel.id)?.machineId).toBe(box.id);
	});

	it("passes over a teammate's machine whose owner can't push to the repository", async () => {
		let { machine, visit, choice } = await dispatchServer();
		// A machine connects for any repository, whatever its owner can push to.
		let box = await machine("viewer", "U_viewer", "viewer-box");
		await visit();
		expect(await box.poll([])).toEqual({ waiting: true });
		expect((await choice("member")).planner.state).not.toBe("starting");
	});

	/**
	 * rival's build-box runs the member's document's Planner, attached with a live session.
	 * `headers`: what build-box's connector says on every request, which a test may change.
	 */
	async function attachedOnTeammates(headers: Record<string, string> = {}) {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, server } = dispatch;
		let box = await machine("rival", "U_rival", "build-box", { headers });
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

	it("keeps a teammate's Planner through an open question when its machine drains, then stops it", async () => {
		let headers: Record<string, string> = {};
		let { link, room, afterSweep, stillRuns, choice, channel } = await attachedOnTeammates(headers);
		link.send({
			type: "input-request",
			request: "ship",
			session: "planner-session",
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		let [card] = await room.cards(1);
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await stillRuns()).toBe(true);
		expect((await choice("member")).planner)
			.toEqual({
				state: "attached",
				login: "member",
				machine: null,
				label: "build-box",
				owner: "rival",
			});

		await room.answer(card!.id, [0]);
		expect(await link.next("input-result")).toMatchObject({ status: "answered", value: true });
		expect(await afterSweep()).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: "Chopin moved this document's Planner off build-box." },
		});
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
	});

	it("keeps a teammate's Planner through its reply when its machine drains, then stops it", async () => {
		let headers: Record<string, string> = {};
		let { link, session, stillRuns } = await attachedOnTeammates(headers);
		let turn = session.doPromptTurn({
			prompt: "outline the plan",
			skills: [],
			tools: [],
			emit: () => {},
		});
		let { turn: id } = await link.next("turn");
		await turn;
		// Its connector starts draining, which it says on every request from now on.
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await stillRuns()).toBe(true);
		link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
		await Bun.sleep(50);
		expect(await stillRuns()).toBe(false);
	});

	it("keeps it through an open question when its machine stops draining meanwhile, and stops nothing later", async () => {
		let headers: Record<string, string> = {};
		let { link, room, stillRuns } = await attachedOnTeammates(headers);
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

describe("the pool", () => {
	/** Two pool machines, connected, and a document whose creator, member, has no machine. */
	async function pooled(caps?: Caps, more: Parameters<typeof dispatchServer>[0] = {}) {
		let dispatch = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			...caps ? { caps } : {},
			...more,
		});
		let headers = { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" };
		let first = await dispatch.machine("operator", "U_operator", "pool-1", {
			bare: true,
			pool: true,
			headers,
		});
		let second = await dispatch.machine("operator", "U_operator", "pool-2", {
			bare: true,
			pool: true,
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
		expect(await storage.machines.spend(first.id, new Date())).toBe(true);
		let refused = await planner(first);
		expect(refused.status).toBe(409);
		expect((await refused.json()).error).toBe("run-unknown");
		expect((await github(first)).status).toBe(409);
		await expect(rawLink(server.url, credential)).rejects.toThrow("raw link failed");
	});

	it("refuses or stops every credential of a spent runner's launch, of each kind machineMay is asked for", async () => {
		let databases = new FakeMachineStoreServer();
		let world = await pooled(undefined, {
			storesServer: databases,
			revalidateMs: 30,
			encryptionKey: new Uint8Array(32).fill(3),
		});
		let { first, visit, channel, url, storage, send, server, runtime, auth } = world;
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let { planner, github } = asks(send, channel.id);
		let ask = (path: string, body: unknown) =>
			send(path, { bearer: first.token, headers: CONNECTOR, body });
		// Everything the runner's Planner is handed, each working as it is handed.
		let credential = await first.credential();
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
		expect(await storage.machines.spend(first.id, new Date())).toBe(true);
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
			bare: true,
			pool: true,
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: capabilities },
		} as const);
		let pool = await machine("operator", "U_operator", "pool-1", spare("os:linux,arch:x64,size:8"));
		await visit();
		expect(await pool.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let { planner, github } = asks(send, channel.id);
		let credential = await pool.credential();
		expect((await github(pool)).status).toBe(200);
		// Its document now needs what this runner lacks: it closes, and its Planner stops there.
		await storage.channels.setNeeds({ id: channel.id, needs: ["tool:verus"] });
		let verus = await machine(
			"operator",
			"U_operator",
			"pool-verus",
			spare("os:linux,arch:x64,size:8,tool:verus"),
		);
		await visit();
		expect(JSON.stringify(await pool.poll([channel.id], 300))).not.toContain(`"planners":[{`);
		// Before the document has another runner, its stopped copy gets nothing, and can't attach again.
		expect(await runtime.leasedRunner(verus.id)).toBeUndefined();
		expect((await planner(pool)).status).toBe(409);
		expect((await github(pool)).status).toBe(409);
		await expect(rawLink(server.url, credential)).rejects.toThrow("raw link failed");
		// The document's next Planner leases the one that has what it needs; the old copy still gets
		// nothing.
		await visit();
		expect(await verus.poll([], 300)).toEqual({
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
		skew.ms += POOL_RUNNER_RELEASE_MS + 1_000;
		expect(await first.poll([channel.id], 300)).toMatchObject({ yielded: [channel.id] });
		// Before the document has another runner, its old copy gets nothing, and can't attach again.
		expect(await runtime.leasedRunner(second.id)).toBeUndefined();
		expect((await planner(first)).status).toBe(409);
		expect((await github(first)).status).toBe(409);
		await expect(rawLink(server.url, credential)).rejects.toThrow("raw link failed");
		// The document's next turn leases the other for its Planner; the spent one still gets nothing.
		await runtime.plannerUsed(channel.id, true, "U_member");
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
		skew.ms += POOL_RUNNER_RELEASE_MS + 1_000;
		expect(await first.poll([channel.id], 300)).toMatchObject({ yielded: [channel.id] });
		expect(world.runtime.runnerState(first.id).vm).toBe("spent");
		expect(ended).toEqual([`AI launches of ${first.id}`, `database logins of ${first.id}`]);
	});

	it("runs the Planner for whoever asked for it first, never as the document's creator", async () => {
		let { first, open, runtime, channel, url, server, choice } = await pooled();
		// rival edits member's document, and opens it first.
		open.add(channel.id);
		await runtime.plannerUsed(channel.id, false, "U_rival");
		await runtime.plannerUsed(channel.id, false, "U_member");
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
		await first.disconnect();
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
		await first.disconnect();
		await second.disconnect();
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
			bare: true,
			pool: true,
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		} as const;
		let pool = await machine("operator", "U_operator", "pool-1", spare);
		let other = await machine("operator", "U_operator", "pool-2", spare);
		await visit();
		expect(await pool.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// Its Planner ran a turn, and what the turn left is saved.
		await ranOneTurn(server, pool, channel.id, true);
		await pool.poll([channel.id], 50);
		// Idle long enough, but its copy can't be ended: the runner stays its document's, its machine
		// isn't asked to run the Planner again, and no other machine starts it.
		skew.ms += POOL_RUNNER_RELEASE_MS + 1_000;
		expect(await pool.poll([channel.id], 50)).toMatchObject({ kind: "planners", planners: [] });
		await visit();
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
		await visit();
		expect(await other.poll([], 50)).toEqual({ waiting: true });
		await runtime.plannerUsed(channel.id, false, "U_member", true);
		expect(await other.poll([], 300)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(JSON.stringify(await pool.poll([], 50))).not.toContain(`"planners":[{`);
	});

	it("never moves a Planner off a machine for a yield that began on another it has left", async () => {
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
			bare: true,
			pool: true,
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
		let first = await machine("operator", "U_operator", "pool-1", sized);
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
		// That machine is lost; its copy ends once storage answers, and the Planner waits again.
		reachable = true;
		await first.disconnect();
		let second = await machine("operator", "U_operator", "pool-2", sized);
		expect(await second.poll([])).toMatchObject({ planners: [{ id: channel.id, url }] });
		// There, its last turn isn't saved: idle however long, it keeps its room.
		await ranOneTurn(server, second, channel.id, false);
		await second.poll([channel.id], 50);
		skew.ms += POOL_PLANNER_YIELD_MS + 1_000;
		expect(await second.poll([channel.id], 300)).toEqual({ waiting: true });
		expect((await runtime.plannerStarting(notes.id))?.waiting).toBe(1);
	});

	it("moves an idle, saved Planner off someone's own machine too, to make room for what waits", async () => {
		let { machine, visit, channel, storage, url, skew, server } = await dispatchServer();
		// member's laptop, with room for one Planner.
		let laptop = await machine("member", "U_member", "laptop", {
			headers: resourcesHeaders({
				host: { processors: 16, memoryMib: 32_768, multiVcpu: true },
				applied: {
					cpus: 8,
					memoryMib: 20_480,
					capped: true,
					agentProcessors: 4,
					agentMemoryMib: 16_384,
				},
			}),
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
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		// Saved once its background work stopped: its later word for the turn is the one that counts.
		let link = await ranOneTurn(server, laptop, channel.id, true, true);
		await visit(notes.id);
		expect(await laptop.poll([channel.id], 50)).toEqual({ waiting: true });
		skew.ms += POOL_PLANNER_YIELD_MS + 1_000;
		// Its link closes first; the connector then hears it yielded, and runs the one that waited.
		expect(await laptop.poll([channel.id], 300)).toMatchObject({
			planners: [{ id: notes.id, url }],
			yielded: [channel.id],
		});
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
		// Told once; and its poll, naming what it still removes of the one that yielded, is taken.
		expect(await laptop.poll([notes.id], 50, [channel.id])).toEqual({ waiting: true });
	});

	it("tells a machine an idle Planner yielded on its next poll when it gave up on the one that would have, even when its list matches", async () => {
		let dispatch = await dispatchServer();
		let { machine, visit, channel, storage, url, skew, server } = dispatch;
		let laptop = await machine("member", "U_member", "laptop", {
			headers: resourcesHeaders({
				host: { processors: 16, memoryMib: 32_768, multiVcpu: true },
				applied: {
					cpus: 8,
					memoryMib: 20_480,
					capped: true,
					agentProcessors: 4,
					agentMemoryMib: 16_384,
				},
			}),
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
		expect(await laptop.poll([])).toMatchObject({ planners: [{ id: channel.id, url }] });
		await ranOneTurn(server, laptop, channel.id, true);
		await visit(notes.id);
		await laptop.poll([channel.id], 50);
		skew.ms += POOL_PLANNER_YIELD_MS + 1_000;
		givesUpNextPoll(dispatch.machines);
		await laptop.poll([channel.id], 20);
		// Its next poll already names what Chopin lists, and is still told.
		expect(await laptop.poll([notes.id], 300)).toEqual({
			kind: "planners",
			planners: [{ id: notes.id, url }],
			stopped: { [channel.id]: expect.stringContaining("let someone else's work run") },
			yielded: [channel.id],
		});
		expect(await laptop.poll([notes.id], 50)).toEqual({ waiting: true });
	});

	it("never moves an idle Planner whose last turn isn't saved, whose worktree a background job left unsaved since, whose next turn was cut short, or whose client can't say, to make room", async () => {
		for (let how of ["unsaved", "unsaved since", "cut short", "unsaid"] as const) {
			let dispatch = await dispatchServer({ app: teamApp().app, operators: ["member"] });
			let { machine, visit, channel, storage, url, skew, runtime, server } = dispatch;
			let pool = await machine("operator", "U_operator", "pool-1", {
				bare: true,
				pool: true,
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
			// One whose client said it isn't saved keeps its runner, which is its document's alone, until
			// 4 hours idle: then the runner is released, and what it hadn't saved is dropped.
			skew.ms += NONPORTABLE_YIELD_MS;
			expect(await pool.poll([channel.id], 300), how).toMatchObject({ yielded: [channel.id] });
		}
	});

	it("releases the runner of a Planner whose client can't say whether it saved only after 4 hours idle, and says what was dropped", async () => {
		let dispatch = await dispatchServer({ app: teamApp().app, operators: ["member"] });
		let { machine, visit, channel, url, skew, open, notices, runtime } = dispatch;
		let spare = {
			bare: true,
			pool: true,
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		} as const;
		let pool = await machine("operator", "U_operator", "pool-1", spare);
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
		// Just short of 4 hours idle: it keeps its runner.
		skew.ms += NONPORTABLE_YIELD_MS - 60_000;
		expect(await pool.poll([channel.id], 300)).toEqual({ waiting: true });
		expect(notices).toEqual([]);
		// Past 4 hours idle, the runner is released, and its document is told what that dropped. It
		// takes a fresh runner.
		skew.ms += 2 * 60_000;
		expect(await pool.poll([channel.id], 300)).toMatchObject({ yielded: [channel.id] });
		expect(notices).toEqual([[
			channel.id,
			"This Planner's machine was released after 4 hours idle; files it hadn't saved there were dropped.",
		]]);
		let fresh = await machine("operator", "U_operator", "pool-2", spare);
		await runtime.plannerUsed(channel.id, false, "U_member", true);
		expect(await fresh.poll([], 300)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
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
			bare: true,
			pool: true,
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: capabilities },
		} as const);
		let pool = await machine("operator", "U_operator", "pool-1", spare("os:linux,arch:x64,size:8"));
		await visit();
		expect(await pool.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// Its document now needs what this runner lacks: it closes. Its Planner, not running a turn, stops
		// there, but its copy can't be ended yet, so the runner isn't spent and nothing leases another.
		await storage.channels.setNeeds({ id: channel.id, needs: ["tool:verus"] });
		let verus = await machine(
			"operator",
			"U_operator",
			"pool-verus",
			spare("os:linux,arch:x64,size:8,tool:verus"),
		);
		await visit();
		expect(JSON.stringify(await pool.poll([channel.id], 50))).not.toContain(`"planners":[{`);
		expect(await verus.poll([], 50)).toEqual({ waiting: true });
		// Once its copy has ended, it is spent, and the document's Planner leases the one that has it.
		reachable = true;
		await pool.poll([], 300);
		await visit();
		expect(await verus.poll([], 300)).toEqual({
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
		skew.ms += POOL_RUNNER_RELEASE_MS + 1_000;
		await first.poll([channel.id], 300);
		await first.poll([], 50);
		expect((await manage(first, "drain")).status).toBe(204);
		expect((await manage(first, "retire")).status).toBe(204);
	});

	it("leases no runner to a document whose Planner lives on a person's own machine, before people's own machines go", async () => {
		let { machine, visit, channel, url, runtime, builds } = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
		});
		let laptop = await machine("member", "U_member", "laptop");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let spare = await machine("operator", "U_operator", "pool-1", {
			bare: true,
			pool: true,
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		});
		// A build of the document waits in the line: the spare takes nothing of it, and stays a spare.
		let build = {
			id: crypto.randomUUID(),
			user: "U_member",
			repositoryId: channel.repositoryId,
			createdAt: new Date().toISOString(),
		};
		builds.set(build.id, { state: "queued", connectionId: POOL_CHOICE });
		await runtime.pool.waiting(build as never, channel.id);
		expect(await spare.poll([], 50)).toEqual({ waiting: true });
		expect(await runtime.leasedRunner(spare.id)).toBeUndefined();
		expect((await runtime.runnerStatus(channel.id))?.phase).toBeUndefined();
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
			bare: true,
			pool: true,
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		} as const;
		let { machine, visit, channel, storage, url, skew, server, runtime } = dispatch;
		let busy = await machine("operator", "U_operator", "pool-busy", spare);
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
		let fresh = await machine("operator", "U_operator", "pool-fresh", spare);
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
		skew.ms += POOL_RUNNER_RELEASE_MS + 1_000;
		expect(await fresh.poll([channel.id], 300)).toMatchObject({ yielded: [channel.id] });
		await visit();
		await busy.poll([], 50);
		expect(await runtime.runnerStatus(channel.id)).toEqual({ os: "linux" });
		// Its next turn takes a fresh runner: it waits for one.
		await runtime.plannerUsed(channel.id, false, "U_member", true);
		await busy.poll([], 50);
		expect((await runtime.runnerStatus(channel.id))?.phase).toBe("waiting");
		void url;
	});

	it("tells each document its place in the order the line leases runners in: a person served less recently first", async () => {
		let dispatch = await dispatchServer({ app: teamApp().app, operators: ["member"] });
		let { machine, channel, storage, url, runtime, open } = dispatch;
		let spare = {
			bare: true,
			pool: true,
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		} as const;
		let busy = await machine("operator", "U_operator", "pool-busy", spare);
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
		await runtime.plannerUsed(channel.id, false, "U_member");
		expect(await busy.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// Then member asks for two more, and rival for one after them.
		let first = await document("First", "U_member");
		let second = await document("Second", "U_member");
		let rivals = await document("Rival's", "U_rival");
		for (
			let [id, by] of [[first.id, "U_member"], [second.id, "U_member"], [rivals.id, "U_rival"]]
		) {
			open.add(id!);
			await runtime.plannerUsed(id!, false, by);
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
		let fresh = await machine("operator", "U_operator", "pool-fresh", spare);
		expect(await fresh.poll([])).toEqual({ kind: "planners", planners: [{ id: rivals.id, url }] });
		expect([await place(first.id), await place(second.id)]).toEqual([1, 2]);
	});

	it("a closing runner's attached Planner starts no turn on its link, whoever asks (C1)", async () => {
		let { first, visit, channel, url, storage, server, runtime } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// Its last turn isn't saved, so it doesn't stop at once when its document's needs change.
		let link = await ranOneTurn(server, first, channel.id, false);
		await storage.channels.setNeeds({ id: channel.id, needs: ["tool:verus"] });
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
		await expect(
			Promise.resolve(
				session.doPromptTurn({ prompt: "go on", skills: [], tools: [], emit: () => {} }),
			),
		).rejects.toThrow(RUNNER_HELD);
	});

	it("keeps a lost runner its document's until its Planner's copy there has ended, and only then leases another (C3)", async () => {
		let reachable = false;
		let { machine, visit, channel, url, runtime } = await dispatchServer({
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
			bare: true,
			pool: true,
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		} as const;
		let first = await machine("operator", "U_operator", "pool-1", spare);
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		await first.credential();
		let second = await machine("operator", "U_operator", "pool-2", spare);
		await first.disconnect();
		for (let tries = 0; tries < 50 && !runtime.runnerState(first.id).gone; tries++) {
			await Bun.sleep(10);
		}
		// Lost, but its Planner's copy can't be ended: still its document's, so nothing else is leased.
		expect(runtime.runnerState(first.id)).toMatchObject({ gone: "lost", vm: "closing" });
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
		skew.ms += POOL_RUNNER_RELEASE_MS + 1_000;
		expect(await first.poll([channel.id], 300)).toMatchObject({ yielded: [channel.id] });
		await visit();
		announced.length = 0;
		// Open all along, it was in use: a turn asked of it now still wakes and says so.
		await runtime.plannerUsed(channel.id, false, "U_member", true);
		expect(announced).toContain(channel.id);
	});

	it("after a restart, leases no runner to a document whose Planner a person's machine held before it, until that copy is settled (H6)", async () => {
		let dispatch = await dispatchServer({ app: teamApp().app, operators: ["member"] });
		let { machine, visit, channel, url, restart, builds, runtime } = dispatch;
		let laptop = await machine("member", "U_member", "laptop");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		await laptop.credential();
		await restart();
		// After the restart, before the laptop comes back: a build of the document waits, and a spare
		// polls first.
		let spare = await dispatch.machine("operator", "U_operator", "pool-1", {
			bare: true,
			pool: true,
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		});
		let build = {
			id: crypto.randomUUID(),
			user: "U_member",
			repositoryId: channel.repositoryId,
			createdAt: new Date().toISOString(),
		};
		builds.set(build.id, { state: "queued", connectionId: POOL_CHOICE });
		await dispatch.runtime.pool.waiting(build as never, channel.id);
		await visit();
		expect(await spare.poll([], 50)).toEqual({ waiting: true });
		expect(await dispatch.runtime.leasedRunner(spare.id)).toBeUndefined();
		void runtime;
	});

	it("counts in the demand a document per spare it will lease, refuses a VM that reports no size, and shows one kept from before under none", async () => {
		let dispatch = await dispatchServer({ app: teamApp().app, operators: ["member"] });
		let { machine, channel, storage, runtime, open, send, machines } = dispatch;
		await machine("operator", "U_operator", "pool-1", {
			bare: true,
			pool: true,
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
			await runtime.plannerUsed(id, false, "U_member");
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
		let { machine, visit, channel, url, runtime } = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
		});
		let first = await machine("operator", "U_operator", "pool-1", {
			bare: true,
			pool: true,
			headers: { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		});
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect((await runtime.runnerStatus(channel.id))?.phase).toBe("connecting");
		await first.disconnect();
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
		let { first, second, visit, channel, url, runtime } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		await first.disconnect();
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
			await first.disconnect();
			await second.poll([], 300);
			let told: Array<[string, string]> = saved
				? []
				: [[
					channel.id,
					"The last turn's file changes were on a machine that stopped before they were saved; its messages are kept.",
				]];
			expect(notices, String(saved)).toEqual(told);
			// The machine it then went to stops too before it attached: that is told once already.
			await second.disconnect();
			await visit();
			await first.reconnect();
			await first.poll([], 300);
			expect(notices, String(saved)).toEqual(told);
		}
	});

	it("tells a document's people when someone's own machine running its Planner stopped before its last turn's files were saved", async () => {
		for (let saved of [false, true]) {
			let { machine, visit, channel, url, server, notices } = await dispatchServer();
			let laptop = await machine("member", "U_member", "laptop");
			let desk = await machine("member", "U_member", "desk");
			await visit();
			expect(await laptop.poll([])).toEqual({
				kind: "planners",
				planners: [{ id: channel.id, url }],
			});
			let link = await ranOneTurn(server, laptop, channel.id, saved);
			// The machine stops abruptly: its backend's link drops, then its connection.
			link.socket.close();
			await link.closed;
			await laptop.disconnect();
			expect(await desk.poll([], 300), String(saved)).toMatchObject({
				planners: [{ id: channel.id, url }],
			});
			expect(notices, String(saved)).toEqual(
				saved
					? []
					: [[
						channel.id,
						"The last turn's file changes were on a machine that stopped before they were saved; its messages are kept.",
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
		expect(startingMessage(starting!.login, undefined, starting!.waiting, true)).toBe(
			"This document waits for a pool machine with room, number 1 in line. It starts as soon as "
				+ "one has room.",
		);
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

describe("a teammate's machine, taking builds and investigations from the line", () => {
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

	it("offers a teammate's investigation as a guest launch, and nothing once its machine drains", async () => {
		let { machine, send, channel } = await dispatchServer({ app: teamApp().app });
		let headers: Record<string, string> = {};
		let box = await machine("guest", "U_guest", "build-box", { bare: true, headers });
		let first = await investigate(send as never, channel.id, "member");
		expect(first.started.status).toBe(200);
		expect(await box.call("wait_for_work")).toMatchObject({ id: first.id, kind: "experiment" });
		// member's, not the machine owner's: its connector runs it apart from the owner's.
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
		let box = await machine("guest", "U_guest", "build-box", { bare: true });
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

	it("starts nothing on a machine that drains: the work waits in the line", async () => {
		let { machine, send, channel, runtime } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop", {
			headers: { [CONNECTOR_DRAINING_HEADER]: "1" },
		});
		let { id, started } = await investigate(send as never, channel.id, "member");
		expect(started.status).toBe(200);
		expect(await runtime.service.store.get(id)).toMatchObject({
			state: "queued",
			connectionId: POOL_CHOICE,
		});
		expect(await laptop.call("wait_for_work")).toMatchObject({ waiting: true });
	});

	it("runs no teammate's work on a machine whose chopin can't run it apart from its owner's", async () => {
		let { machine, send, channel, runtime, listing, visit } = await dispatchServer({
			app: teamApp().app,
		});
		// Its chopin is from before guest launches: it would hand the teammate the owner's checkout.
		let older = await machine("rival", "U_rival", "build-box", {
			bare: true,
			headers: { [CONNECTOR_GUESTS_HEADER]: "0" },
		});
		// Its owner is told teammates' work won't run there until they update it.
		expect((await listing("rival")).find(value => value.id === older.id)?.guestsUpdate).toBe(true);
		await visit();
		expect(await older.poll([])).toEqual({ waiting: true });
		// With no other machine to take it, an investigation is refused up front.
		let { id, started } = await investigate(send as never, channel.id, "member");
		expect(started.status).toBe(409);
		expect(await started.json()).toMatchObject({ error: "no-workspace" });
		expect(await older.call("wait_for_work")).toMatchObject({ waiting: true });
		expect((await runtime.service.store.get(id))?.connectionId).toBeUndefined();
	});

	it("runs no one else's work on a Windows machine, whatever its connector says", async () => {
		let { machine, send, channel, runtime, visit } = await dispatchServer({ app: teamApp().app });
		let box = await machine("rival", "U_rival", "win-box", {
			bare: true,
			headers: { ...WINDOWS_SESSIONS, [CONNECTOR_GUESTS_HEADER]: "1" },
		});
		await visit();
		expect(await box.poll([])).toEqual({ waiting: true });
		let { id, started } = await investigate(send as never, channel.id, "member");
		expect(started.status).toBe(409);
		expect(await started.json()).toMatchObject({ error: "no-workspace" });
		expect((await runtime.service.store.get(id))?.connectionId).toBeUndefined();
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
		// A person's own Windows machine takes none of it, whatever its connector says.
		let box = await machine("rival", "U_rival", "win-box", { bare: true, headers });
		await visit();
		expect(await box.poll([])).toEqual({ waiting: true });
		// A Windows pool machine, which holds no one's folders, does.
		let pool = await machine("operator", "U_operator", "win-pool-1", {
			bare: true,
			pool: true,
			headers,
		});
		expect(await pool.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect((await runtime.plannerStarting(channel.id))?.machineId).toBe(pool.id);
		let { id, started } = await investigate(send as never, channel.id, "member");
		expect(started.status).toBe(200);
		expect(await pool.call("wait_for_work")).toMatchObject({ id, kind: "experiment" });
		expect(await box.call("wait_for_work")).toMatchObject({ waiting: true });
	});

	it("hands back what the line gave someone's machine that it hadn't started when it drains or disconnects", async () => {
		for (let how of ["drains", "disconnects"] as const) {
			let { machine, send, channel, runtime } = await dispatchServer();
			let headers: Record<string, string> = {};
			let laptop = await machine("member", "U_member", "laptop", { headers });
			let { id, started } = await investigate(send as never, channel.id, "member");
			expect(started.status).toBe(200);
			expect(await runtime.service.store.get(id)).toMatchObject({
				state: "queued",
				connectionId: laptop.connectionId,
			});
			if (how === "drains") {
				headers[CONNECTOR_DRAINING_HEADER] = "1";
				expect(await laptop.call("wait_for_work")).toMatchObject({ waiting: true });
			} else expect((await laptop.disconnect()).status).toBe(200);
			// Back in the line, never interrupted, and the next machine takes it.
			expect(await runtime.service.store.get(id), how).toMatchObject({
				state: "queued",
				connectionId: POOL_CHOICE,
			});
			let desk = await machine("member", "U_member", "desk");
			expect(await desk.call("wait_for_work"), how).toMatchObject({ id, kind: "experiment" });
		}
	});

	it("runs one of a person's Planners at a time on others' machines where the server caps them, and the next once that one leaves", async () => {
		let { machine, visit, storage, channel, url, runtime, announced, listing } =
			await dispatchServer({ caps: { planners: 1, runs: 2 } });
		let box = await machine("rival", "U_rival", "build-box", { bare: true });
		let second = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: channel.repositoryId,
			repositoryOwner: channel.repositoryOwner,
			repositoryName: channel.repositoryName,
			title: "Second document",
			createdBy: "U_member",
			now: new Date(),
		});
		await visit();
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		announced.length = 0;
		await visit(second.id);
		// member may run one Planner at a time: the second waits in the line, first of member's.
		expect(await box.poll([channel.id])).toEqual({ waiting: true });
		expect(await runtime.plannerStarting(second.id)).toMatchObject({ waiting: 1 });
		expect(announced).toContain(second.id);
		// Its owner sees the one it was asked to start, before it attaches, as member's.
		let listed = (await listing("rival")).find(value => value.id === box.id);
		expect(listed?.work).toEqual([{
			kind: "planner",
			id: channel.id,
			login: "member",
			document: { id: channel.id, title: expect.any(String), url: expect.any(String) },
		}]);
		// The first document is archived, so its Planner leaves: the second starts.
		await storage.channels.archive({
			id: channel.id,
			now: new Date(),
			lease: await testLease(storage),
		});
		let next = await box.poll([channel.id]);
		expect(next.planners).toEqual([{ id: second.id, url }]);
		expect(await runtime.plannerStarting(second.id)).toEqual({ login: "rival", machineId: box.id });
	});

	it("offers its Planner no more, and stops asking it, once its owner can no longer push", async () => {
		let { auth, visit, machine, skew, channel, runtime } = await dispatchServer();
		let box = await machine("guest", "U_guest", "build-box", { bare: true });
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners" });
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "guest",
			machineId: box.id,
		});
		// GitHub now refuses its owner's token, which Chopin finds out when it next asks.
		let github = auth.github;
		let asked = github.repositoryAccess;
		github.repositoryAccess = async (token, owner, name) =>
			token.startsWith("guest-machine") ? undefined : asked(token, owner, name);
		skew.ms = 11 * 60_000;
		// Its connector, still running the Planner, is told to stop.
		expect(await box.poll([channel.id])).toMatchObject({ kind: "planners", planners: [] });
		expect((await runtime.plannerStarting(channel.id))?.machineId).not.toBe(box.id);
	});
});

describe("a machine's GitHub token", () => {
	it("goes only to the owner's machine, for a repository its owner can push to", async () => {
		let { machine, machines, send } = await dispatchServer();
		let ask = (bearer: string, repository: string) =>
			send("/api/connector/github-token", {
				bearer,
				headers: CONNECTOR,
				body: { repository },
			});
		let member = await machine("member", "U_member", "box");
		let issued = await ask(member.token, "octo-org/score");
		expect(issued.status).toBe(200);
		let body = await issued.json();
		// The machine's own access token, never its refresh token: an older connector's, marked so.
		expect(body).toEqual({
			token: machineToken("member"),
			expiresAt: expect.any(Number),
			legacy: true,
		});
		expect(JSON.stringify(body)).not.toContain("refresh");
		// A viewer can't push, so its machine gets none; neither does a bearer that isn't a machine.
		let viewer = await machines.pair({
			userId: "U_viewer",
			label: "box",
			repositories: [],
			autoRun: false,
			grant: {
				accessToken: machineToken("viewer"),
				accessExpiresIn: 28_800,
				refreshToken: "viewer-refresh",
				refreshExpiresIn: 15_897_600,
			},
		});
		expect((await ask(viewer.token, "octo-org/score")).status).toBe(403);
		expect((await ask("chopin_m_unknown", "octo-org/score")).status).toBe(401);
	});
});

describe("a person asking for a Planner that is not there", () => {
	it("asks the machines again even though the document was already in use, which opening it again does not", async () => {
		let { machine, runtime, channel, visit } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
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
		expect(await waited(() => runtime.plannerUsed(channel.id))).toBeGreaterThan(1_200);
		expect(await waited(() => runtime.plannerUsed(channel.id, true))).toBeLessThan(900);
	});

	it("tells the machine that will start it, once, in its next Planner poll, and tells a machine nobody asked nothing", async () => {
		let { machine, runtime, channel, visit, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await visit();
		expect((await laptop.poll([])).kind).toBe("planners");
		let desk = await machine("member", "U_member", "desk");
		// Opening it again is not asking: the poll hears nothing.
		let polling = laptop.poll([channel.id], 600);
		await Bun.sleep(100);
		await runtime.plannerUsed(channel.id);
		expect(await polling).toEqual({ waiting: true });
		// Asking for it lists it, with the same list it already runs, in the poll that is waiting.
		polling = laptop.poll([channel.id], 3_000);
		await Bun.sleep(100);
		await runtime.plannerUsed(channel.id, true);
		expect(await polling).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
			retry: [channel.id],
		});
		// Said once: the next poll hears nothing more of it.
		expect(await laptop.poll([channel.id], 400)).toEqual({ waiting: true });
		// Asked while no poll waits: the first poll after hears it at once.
		await runtime.plannerUsed(channel.id, true);
		expect(await laptop.poll([channel.id], 3_000)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
			retry: [channel.id],
		});
		// A machine that was not the one asked is told nothing.
		await runtime.plannerUsed(channel.id, true);
		expect(await desk.poll([], 400)).not.toHaveProperty("retry");
	});
});

describe("a burst of documents a Planner turn makes", () => {
	it("every document create_document makes with an instruction in one turn is asked of a machine at once, and each one's backend attaches", async () => {
		let dispatch = await dispatchServer();
		let { machine, storage, runtime, channel: source } = dispatch;
		let desk = await machine("member", "U_member", "desk", { bare: true });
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
			// As the server wires it: a document made with an instruction is in use at once, so its
			// Planner is asked for as New document's is.
			create: (creator, input, instructed) =>
				createDocument(
					{ storage, clock: () => new Date() },
					{
						onChannelCreated: channel => {
							if (instructed) void runtime.plannerUsed(channel.id);
						},
					},
					creator,
					input,
				),
			modelChoice: async () => undefined,
			invoke: async () => undefined,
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
		// Chopin asks the creator's machine for all of them in one answer.
		let asked = await desk.poll([]);
		expect(asked.kind).toBe("planners");
		expect((asked.planners as Array<{ id: string }>).map(planner => planner.id).sort())
			.toEqual([...ids].sort());
		// Each one's backend attaches, all at once, and none is left starting.
		let links = await Promise.all(ids.map(id => desk.backend(undefined, id)));
		await Promise.all(links.map(link => link.next("attached")));
		for (let id of ids) expect(await runtime.plannerStarting(id)).toBeUndefined();
	});
});
