import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { MICROVMS, WINDOWS_SESSIONS } from "../../testing/microvms";
import { testLease } from "../../storage/contract-support";
import {
	PROVIDER_SECRETS,
	providerWordsWithSecrets,
} from "../../chat/provider-secrets.test-fixtures";
import { AGENT_VERSION, LINK_CLOSE } from "@chopin/agent-link";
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
	guestsRefusedMessage,
	offlineMessage,
	PLANNER_IDLE_MS,
	PLANNER_PATIENCE_MS,
	POOL_PLANNER_YIELD_MS,
	POOL_RECOVERY_MS,
	registerExperimentRoutes,
	unavailableMessage,
} from "../../experiments/routes";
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
import { GUEST_PLANNER_OUTDATED } from "../../ai/payer";
import { createDocument } from "../../mcp/hosted";
import { createNewDocument } from "../../agent/new-documents";

import type { Caps } from "../../experiments/fair-share";
import type { GitHubApp } from "../../github/app";
import type { RepositoryStores } from "../../machine-store/repositories";
import type { RepositoryPage } from "../../github/client";
import type { RemotePlanner } from "./registry";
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
	} = {},
) {
	let linked = await linkAuth();
	let { auth, storage, sessions, cookies, channel } = linked;
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	/** Documents open in Chopin now, as `main.ts` says from its rooms; and how far the clock moved. */
	let open = new Set<string>();
	/** The documents whose Planner status was announced to their rooms, in order. */
	let announced: string[] = [];
	let skew = { ms: 0 };
	let clock = () => new Date(Date.now() + skew.ms);
	let machines!: Machines;
	let planners!: MachinePlanners;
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
		});
		server = linkServer(
			auth,
			2_000,
			undefined,
			graceMs,
			undefined,
			planners,
			sharedSetup === false ? { sharedSetup } : {},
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
				...operators ? { config: { ...auth.config, operators: new Set(operators) } } : {},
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
				attachments: () => server.attachments,
				documentOpen: id => open.has(id),
				plannerStatus: id => announced.push(id),
				// No builds wait anywhere; only the Planner poll is exercised.
				implementations: () =>
					({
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
			shared?: boolean;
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
				...(connector.shared ? { shared: true } : {}),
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
		/**
		 * One `wait_for_work` long poll on the connection: with `planners`, the Planner poll a
		 * protocol 4 connector makes naming the documents whose Planners it runs. A poll with no
		 * change gives up after `waitMs`.
		 */
		async function poll(planners?: string[], waitMs = 300) {
			let response = await send("/connector/mcp", {
				bearer: connection,
				headers: { ...CONNECTOR, ...connector.headers },
				body: {
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "wait_for_work", arguments: planners ? { planners } : {} },
				},
			}, AbortSignal.timeout(waitMs));
			let answer = await response.json();
			// A connection Chopin refuses outright answers with the HTTP error, not a tool result.
			if (answer.error) return { error: answer.error as string };
			let result = answer.result;
			let text = result.content[0].text as string;
			return result.isError ? { error: text } : JSON.parse(text);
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
			call,
			credential,
			backend,
			report,
			disconnect,
			reconnect,
		};
	}
	let path = `/api/documents/${channel.id}/machine`;
	let choose = async (login: string, machine: string | null) => {
		let response = await send(path, { login, body: { machine } });
		expect(response.status).toBe(200);
		return response.json();
	};
	let choice = async (login: string) => (await send(path, { login })).json();
	/** Star a machine as its owner's favorite, which Default machine prefers, or clear it. */
	let favor = async (login: string, machine: string, favorite = true) => {
		let response = await send(`/api/connector/machines/${machine}/favorite`, {
			login,
			body: { favorite },
		});
		expect(response.status).toBe(200);
	};
	/** Share a machine with teammates as its owner, or stop. */
	let share = async (login: string, machine: string, shared = true) => {
		let response = await send(`/api/connector/machines/${machine}/shared`, {
			login,
			body: { shared },
		});
		return response.status;
	};
	/** `GET /api/connector/machines` as a signed-in person: their own and their teammates'. */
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
		restart,
		open,
		announced,
		skew,
		send,
		machine,
		choose,
		choice,
		favor,
		share,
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

/**
 * Count the GitHub calls each token makes: repository checks (`asked`), and the installation and
 * repository listings that make up a list of what someone can push to (`listed`); and how many
 * repository checks run at once.
 */
function counting(github: {
	repositoryAccess: (token: string, owner: string, name: string) => Promise<unknown>;
	installations: (token: string, page: number) => Promise<unknown>;
	installationRepositories: (token: string, installation: string, page: number) => Promise<unknown>;
}) {
	let asked = new Map<string, number>();
	let listed = new Map<string, number>();
	let running = { now: 0, most: 0 };
	let access = github.repositoryAccess;
	github.repositoryAccess = async (token, owner, name) => {
		asked.set(token, (asked.get(token) ?? 0) + 1);
		running.now++;
		running.most = Math.max(running.most, running.now);
		try {
			await Bun.sleep(5);
			return await access(token, owner, name);
		} finally {
			running.now--;
		}
	};
	let installations = github.installations;
	github.installations = async (token, page) => {
		listed.set(token, (listed.get(token) ?? 0) + 1);
		await Bun.sleep(5);
		return installations(token, page);
	};
	let repositories = github.installationRepositories;
	github.installationRepositories = async (token, installation, page) => {
		listed.set(token, (listed.get(token) ?? 0) + 1);
		await Bun.sleep(5);
		return repositories(token, installation, page);
	};
	return {
		asked: (token: string) => asked.get(token) ?? 0,
		listed: (token: string) => listed.get(token) ?? 0,
		running,
	};
}

/**
 * What GitHub lists of the App's one installation: for each token the repositories of octo-org
 * `names` gives, all of them pushable, a hundred to a page; for a token it names none, what the
 * account can really do.
 */
function installed(
	github: {
		installationRepositories: (
			token: string,
			installation?: string,
			page?: number,
		) => Promise<RepositoryPage>;
	},
	names: (token: string) => string[] | undefined,
) {
	let original = github.installationRepositories;
	github.installationRepositories = async (token, installation, page = 1) => {
		let all = names(token);
		if (!all) return original(token, installation, page);
		let first = (page - 1) * 100;
		return {
			repositories: all.slice(first, first + 100).map(name => ({
				id: `R_${name}`,
				owner: "octo-org",
				name,
				fullName: `octo-org/${name}`,
				private: true,
				url: `https://github.test/octo-org/${name}`,
				defaultBranch: "main",
				permissions: { pull: true, push: true, admin: false },
			})),
			nextPage: first + 100 < all.length ? page + 1 : undefined,
		};
	};
}

/** GitHub failing to list installations for the tokens that start with `prefix`, while `down.now`. */
function unavailable(
	github: { installations: (token: string, page: number) => Promise<unknown> },
	prefix: string,
) {
	let down = { now: true };
	let listed = github.installations;
	github.installations = async (token, page) => {
		if (down.now && token.startsWith(prefix)) throw new Error("GitHub is unavailable");
		return listed(token, page);
	};
	return down;
}

/** `count` repositories, `repo-0` on, then the ones named in `last`. */
function others(count: number, ...last: string[]) {
	return [...Array.from({ length: count }, (_, index) => `repo-${index}`), ...last];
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
		let { machine, choose, runtime, channel, server } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await choose("member", laptop.id);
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
		let { machine, choose, runtime, channel } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let desk = await machine("member", "U_member", "desk");
		await choose("member", laptop.id);
		await laptop.poll([]);
		await laptop.report(failing(channel.id, 3));
		expect((await runtime.plannerStarting(channel.id))?.failure?.attempts).toBe(3);
		// A launch that stays up: no failure to report any more.
		expect(await (await laptop.report({ document: channel.id })).json())
			.toEqual({ recorded: true });
		expect((await runtime.plannerStarting(channel.id))?.failure).toBeUndefined();

		// A failure of the laptop does not follow the document to the desk, or back again.
		await laptop.report(failing(channel.id, 2));
		await choose("member", desk.id);
		expect((await runtime.plannerStarting(channel.id))?.failure).toBeUndefined();
		await choose("member", laptop.id);
		await laptop.poll([]);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "member",
			machineId: laptop.id,
		});
	});

	it("is taken only from a machine Chopin asked to run the document's Planner, for its people to read", async () => {
		let { machine, choose, runtime, channel, send } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let desk = await machine("member", "U_member", "desk");
		let rival = await machine("rival", "U_rival", "rival-box");
		await choose("member", laptop.id);
		await laptop.poll([]);

		// Not asked: the desk was never chosen, and the rival's machine cannot touch the document.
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
		let { machine, choose, runtime, channel } = await dispatchServer();
		// chopin 0.0.22 asks for a credential before each launch of its backend, as every release does,
		// and has no way to report that the backend exited before it attached.
		let laptop = await machine("member", "U_member", "laptop", { version: "0.0.22" });
		await choose("member", laptop.id);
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
		let { machine, choose, runtime, channel } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await choose("member", laptop.id);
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
		let { machine, choose, runtime, channel } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop", { version: "0.0.26" });
		await choose("member", laptop.id);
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
		let { machine, choose, runtime, channel, server } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop", { version: "0.0.22" });
		await choose("member", laptop.id);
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
		let { machine, choose, runtime, channel, skew, announced } = await dispatchServer();
		let old = await machine("member", "U_member", "old-box", { version: "0.0.22" });
		await choose("member", old.id);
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
		let { machine, choose, runtime, channel, skew } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let desk = await machine("member", "U_member", "desk");
		await choose("member", laptop.id);
		await laptop.poll([]);
		await runtime.plannerStarting(channel.id);
		skew.ms += PLANNER_PATIENCE_MS + 1_000;
		expect((await runtime.plannerStarting(channel.id))?.failure?.attempts).toBe(0);
		// The document moves to the desk: it has not waited at all yet.
		await choose("member", desk.id);
		await desk.poll([]);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "member",
			machineId: desk.id,
		});
		// And back: the laptop's wait does not carry over.
		await choose("member", laptop.id);
		await laptop.poll([]);
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "member",
			machineId: laptop.id,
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
		let { machine, choose, runtime, channel } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await choose("member", laptop.id);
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

describe("choosing a machine for a document", () => {
	it("tells that machine to run the document's Planner, and stops it when another is chosen", async () => {
		let { machine, choose, choice, channel, server, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let desk = await machine("member", "U_member", "desk");
		// Automatic runs no Planner anywhere.
		expect(await laptop.poll([])).toEqual({ waiting: true });

		let chosen = await choose("member", laptop.id);
		expect(chosen.planner).toEqual({ state: "starting", login: null, machine: laptop.id });
		expect(chosen.machines.map((item: { runsPlanners: boolean }) => item.runsPlanners))
			.toEqual([true, true]);
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		// Nothing changed for a connector already running it, or for the machine not chosen.
		expect(await laptop.poll([channel.id])).toEqual({ waiting: true });
		expect(await desk.poll([])).toEqual({ waiting: true });

		let first = await laptop.backend();
		await first.next("attached");
		expect((await choice("member")).planner)
			.toEqual({ state: "attached", login: "member", machine: laptop.id });

		// Choosing the desk closes the laptop's link at once and tells each connector.
		await choose("member", desk.id);
		expect(await first.next("refused")).toMatchObject({ code: "access-revoked" });
		expect((await first.closed).code).toBe(LINK_CLOSE.forbidden);
		expect(await laptop.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: expect.stringContaining("stopped running its Planner") },
		});
		expect(await desk.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let second = await desk.backend();
		await second.next("attached");
		expect(server.attachments.holder(channel.id)).toBe("member");

		// Automatic stops it too.
		expect((await choose("member", null)).planner).toEqual({
			state: "none",
			login: null,
			machine: null,
		});
		expect(await second.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(await desk.poll([channel.id])).toMatchObject({ kind: "planners", planners: [] });
		expect(server.attachments.attached(channel.id)).toBe(false);
	});

	it("tells a machine running a deleted document's Planner who deleted it, and then to forget its disk", async () => {
		let { machine, choose, channel, server, storage, runtime, send, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await choose("member", laptop.id);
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
		let { machine, choose, channel, storage } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await choose("member", laptop.id);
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

	it("never takes over a Planner another account holds", async () => {
		let { machine, choose, choice, channel, server, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let rivals = await machine("rival", "U_rival", "rival-box");
		let held = await rivals.backend();
		await held.next("attached");

		let chosen = await choose("member", laptop.id);
		expect(chosen.planner).toEqual({ state: "held", login: "rival", machine: null });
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

	it("lets the creator's choice take the Planner from a machine another member chose", async () => {
		let { machine, choose, choice, channel, server, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let rivals = await machine("rival", "U_rival", "rival-box");
		// The other member chose their machine first, and its Planner attached.
		await choose("rival", rivals.id);
		expect(await rivals.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let theirs = await rivals.backend();
		await theirs.next("attached");
		expect(server.attachments.holding(channel.id)?.machineId).toBe(rivals.id);

		// The creator chooses their own machine: the other member's Planner stops and their choice goes.
		let chosen = await choose("member", laptop.id);
		expect(chosen.planner).toEqual({ state: "starting", login: null, machine: laptop.id });
		expect(await theirs.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(await rivals.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: expect.stringContaining("member chose another machine") },
		});
		expect((await choice("rival")).choice).toBeNull();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let mine = await laptop.backend();
		await mine.next("attached");
		expect(server.attachments.holder(channel.id)).toBe("member");
		expect((await choice("member")).planner)
			.toEqual({ state: "attached", login: "member", machine: laptop.id });
	});

	it("never lets another member's choice keep the Planner from the creator's chosen machine", async () => {
		let { machine, choose, choice, channel, server, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let rivals = await machine("rival", "U_rival", "rival-box");
		await choose("member", laptop.id);
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});

		// Chosen after the creator's, the other member's machine is never asked.
		let theirs = await choose("rival", rivals.id);
		expect(theirs.choice).toBe(rivals.id);
		expect(theirs.planner).toEqual({ state: "none", login: null, machine: null });
		expect(await rivals.poll([])).toEqual({ waiting: true });
		let mine = await laptop.backend();
		await mine.next("attached");
		expect(server.attachments.holder(channel.id)).toBe("member");
		expect((await choice("rival")).planner).toEqual({
			state: "held",
			login: "member",
			machine: null,
		});
	});

	it("lets the creator take the Planner back with Default machine from a member's choice", async () => {
		let { machine, choose, choice, visit, channel, server, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let rivals = await machine("rival", "U_rival", "rival-box");
		await visit();
		await choose("rival", rivals.id);
		expect(await rivals.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let theirs = await rivals.backend();
		await theirs.next("attached");
		expect(server.attachments.holding(channel.id)?.machineId).toBe(rivals.id);

		// The creator has chosen no machine, yet asking for Default machine claims the document.
		let back = await choose("member", null);
		expect(back.planner).toEqual({ state: "starting", login: null, machine: laptop.id });
		expect(await theirs.next("refused")).toMatchObject({ code: "access-revoked" });
		expect((await choice("rival")).choice).toBeNull();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let mine = await laptop.backend();
		await mine.next("attached");
		expect(server.attachments.holder(channel.id)).toBe("member");
	});

	it("keeps the creator's Planner when they go back to Default machine after a member chose", async () => {
		let { machine, choose, choice, visit, channel, server, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let rivals = await machine("rival", "U_rival", "rival-box");
		await visit();
		await choose("member", laptop.id);
		let mine = await laptop.backend();
		await mine.next("attached");
		// Inert while the creator's choice stands, and still stored for the member's own builds.
		await choose("rival", rivals.id);
		expect(await rivals.poll([], 300)).toEqual({ waiting: true });

		// Default machine gives the Planner to the same machine, so it stays; the member's choice
		// does not revive and take the document.
		expect((await choose("member", null)).planner.state).toBe("attached");
		expect(await rivals.poll([], 300)).toEqual({ waiting: true });
		expect(server.attachments.holder(channel.id)).toBe("member");
		expect((await choice("rival")).choice).toBe(rivals.id);

		// The creator chose no machine now, so the member's stored choice counts again: it is asked
		// once the Planner on Default machine has ended, and Default machine no more.
		mine.send({ type: "detach" });
		for (let deadline = Date.now() + 4_000; server.attachments.holder(channel.id);) {
			expect(Date.now()).toBeLessThan(deadline);
			await Bun.sleep(50);
		}
		expect(await rivals.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(await laptop.poll([channel.id])).toEqual({ kind: "planners", planners: [] });
	});

	it("withdraws a machine's credential once it is no longer asked, so it never attaches after Automatic", async () => {
		let { machine, choose, channel, server, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let rivals = await machine("rival", "U_rival", "rival-box");
		await choose("member", laptop.id);
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		// The laptop's backend has its credential, and has yet to attach when the rival's does.
		let credential = await laptop.credential();
		let held = await rivals.backend();
		await held.next("attached");
		// So the laptop is no longer asked to run it; then its owner chooses Automatic.
		expect(await laptop.poll([channel.id])).toMatchObject({ kind: "planners", planners: [] });
		await choose("member", null);
		held.send({ type: "detach" });
		for (let deadline = Date.now() + 4_000; server.attachments.holder(channel.id);) {
			expect(Date.now()).toBeLessThan(deadline);
			await Bun.sleep(50);
		}
		// With the document free, the laptop's old credential still opens no link.
		expect(await upgrade(server.url, credential)).toBe(401);
		expect(server.attachments.attached(channel.id)).toBe(false);
	});

	it("withdraws the credential a machine got for the document when its owner chooses another, asked or not", async () => {
		let { machine, choose, server } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await choose("member", laptop.id);
		// A credential got before the laptop's connector was ever asked to run the Planner.
		let credential = await laptop.credential();
		await choose("member", null);
		expect(await upgrade(server.url, credential)).toBe(401);
	});

	it("asks one machine for the Planners of documents in several repositories", async () => {
		let { machine, choose, channel, send, storage, url } = await dispatchServer();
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
		let laptop = await machine("member", "U_member", "laptop");
		let chooseNotes = async (machineId: string) => {
			let response = await send(`/api/documents/${notes.id}/machine`, {
				login: "member",
				body: { machine: machineId },
			});
			expect(response.status).toBe(200);
			return response.json();
		};
		await choose("member", laptop.id);
		let chosen = await chooseNotes(laptop.id);
		expect(chosen.planner).toEqual({ state: "starting", login: null, machine: laptop.id });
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
		let { machine, choose } = await dispatchServer();
		let plain = await machine("member", "U_member", "plain", { plannerCommand: false });
		let chosen = await choose("member", plain.id);
		expect(chosen.planner).toEqual({ state: "none", login: null, machine: null });
		expect(
			chosen.machines.map((item: { label: string; runsPlanners: boolean }) => [
				item.label,
				item.runsPlanners,
			]),
		).toEqual([["plain", false]]);
		expect(await plain.poll([])).toEqual({ waiting: true });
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

	it("stops the Planner when the chosen machine disconnects or is revoked, and gives it no credential once its owner can't push", async () => {
		let { machine, choose, choice, channel, server, send, auth } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await choose("member", laptop.id);
		expect((await laptop.poll([])).planners).toHaveLength(1);
		let link = await laptop.backend();
		await link.next("attached");
		expect((await laptop.disconnect()).status).toBe(200);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(server.attachments.attached(channel.id)).toBe(false);

		let desk = await machine("member", "U_member", "desk");
		await choose("member", desk.id);
		expect((await desk.poll([])).planners).toHaveLength(1);
		link = await desk.backend();
		await link.next("attached");
		let revoked = await send(`/api/connector/machines/${desk.id}/revoke`, {
			login: "member",
			body: {},
		});
		expect(revoked.status).toBe(200);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
		expect((await choice("member")).choice).toBeNull();

		let tower = await machine("member", "U_member", "tower");
		await choose("member", tower.id);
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

describe("a document on Default machine", () => {
	it("runs its Planner on its creator's favorite machine without anyone choosing it", async () => {
		let { machine, favor, visit, choice, channel, runtime, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let desk = await machine("member", "U_member", "desk");
		await favor("member", desk.id);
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

	it("keeps naming the machine whose backend holds the Planner, and listing it connected, while a new process has yet to hear from its connector", async () => {
		let dispatch = await dispatchServer();
		let { machine, favor, visit, choice, channel, url, listing } = dispatch;
		let desk = await machine("member", "U_member", "desk");
		await favor("member", desk.id);
		await visit();
		expect(await desk.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let first = await desk.backend();
		await first.next("attached");
		expect((await choice("member")).automatic).toMatchObject({ id: desk.id, label: "desk" });

		// A deploy: every connection is forgotten, and the connector has not asked again.
		await dispatch.restart();
		expect((await choice("member")).machines[0]).toMatchObject({ id: desk.id, connected: false });
		expect((await choice("member")).automatic).toBeNull();

		// Its backend, with the credential it was given, is back first: the machine is running.
		let second = await desk.backend();
		await second.next("attached");
		let after = await choice("member");
		expect(after.planner).toEqual({ state: "attached", login: "member", machine: desk.id });
		expect(after.automatic).toMatchObject({ id: desk.id, label: "desk" });
		expect(after.machines[0]).toMatchObject({ id: desk.id, connected: true });
		expect((await listing("member")).find(value => value.id === desk.id)).toMatchObject({
			connected: true,
		});
	});

	it("falls back to the machine last used for the document, then any machine that can run Planners", async () => {
		let { machine, favor, visit, channel, runtime, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let desk = await machine("member", "U_member", "desk");
		// The favorite can't run Planners, so it is passed over.
		let plain = await machine("member", "U_member", "plain", { plannerCommand: false });
		await favor("member", plain.id);
		runtime.connections.use(channel.id, laptop.connectionId);
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(await desk.poll([])).toEqual({ waiting: true });
		expect(await plain.poll([])).toEqual({ waiting: true });

		// Another document nobody built anywhere goes to any machine that can run Planners.
		let other = await dispatchServer();
		let tower = await other.machine("member", "U_member", "tower");
		let box = await other.machine("member", "U_member", "box", { plannerCommand: false });
		await other.visit();
		expect(await tower.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: other.channel.id, url }],
		});
		expect(await box.poll([])).toEqual({ waiting: true });
	});

	it("runs nowhere when none of its creator's machines can run Planners, nor on anyone else's", async () => {
		let { machine, visit, choice, channel, runtime } = await dispatchServer();
		let plain = await machine("member", "U_member", "plain", { plannerCommand: false });
		let rivals = await machine("rival", "U_rival", "rival-box");
		await visit();
		expect(await plain.poll([])).toEqual({ waiting: true });
		expect(await rivals.poll([])).toEqual({ waiting: true });
		expect((await choice("member")).planner).toEqual({ state: "none", login: null, machine: null });
		expect(await runtime.plannerStarting(channel.id)).toBeUndefined();
	});

	it("keeps the Planner on its machine when another comes online, and moves it when that machine disconnects", async () => {
		let { machine, favor, visit, choice, channel, server, url } = await dispatchServer();
		// The creator's favorite is offline, so their other machine takes the Planner.
		let desk = await machine("member", "U_member", "desk");
		await favor("member", desk.id);
		expect((await desk.disconnect()).status).toBe(200);
		let laptop = await machine("member", "U_member", "laptop");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let first = await laptop.backend();
		await first.next("attached");

		// The favorite comes back online, and another machine connects: the Planner stays where it is.
		await desk.reconnect();
		let tower = await machine("member", "U_member", "tower");
		expect(await desk.poll([])).toEqual({ waiting: true });
		expect(await tower.poll([])).toEqual({ waiting: true });
		expect(await laptop.poll([channel.id])).toEqual({ waiting: true });
		expect(server.attachments.holding(channel.id)?.machineId).toBe(laptop.id);

		// Its machine disconnects: the creator's favorite is asked, and nothing else.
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

	it("moves the Planner when its creator's favorite changes, and keeps it when they choose the machine it runs on", async () => {
		let { machine, favor, visit, choose, choice, channel, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let desk = await machine("member", "U_member", "desk");
		await favor("member", laptop.id);
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let link = await laptop.backend();
		await link.next("attached");

		// Choosing the machine it already runs on, then Default machine again, never restarts it.
		await choose("member", laptop.id);
		await choose("member", null);
		expect(await laptop.poll([channel.id])).toEqual({ waiting: true });
		expect((await choice("member")).planner)
			.toEqual({ state: "attached", login: "member", machine: laptop.id });

		// A new favorite takes it over.
		await favor("member", desk.id);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(await laptop.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: expect.stringContaining("changed their favorite machine") },
		});
		expect(await desk.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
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

describe("a teammate's machine shared with teammates", () => {
	it("runs the Planner of a document whose creator has no machine, for its creator, never as its owner", async () => {
		let { machine, share, visit, choice, channel, runtime, server, url } = await dispatchServer();
		// The creator's own machine can't run Planners, so it doesn't count as theirs here.
		let plain = await machine("member", "U_member", "plain", { plannerCommand: false });
		let box = await machine("rival", "U_rival", "build-box");
		// Not shared: a teammate's machine is never anyone else's Default machine.
		await visit();
		expect(await box.poll([])).toEqual({ waiting: true });
		expect((await choice("member")).planner).toEqual({ state: "none", login: null, machine: null });

		expect(await share("rival", box.id)).toBe(200);
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: "rival", machine: box.id });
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
			.toEqual({ state: "attached", login: "member", machine: null });
	});

	it("starts a teammate's Planner only while its requester is signed in to Chopin, as a guest launch", async () => {
		let { machine, share, visit, channel, send, signOut } = await dispatchServer();
		let box = await machine("rival", "U_rival", "build-box");
		await share("rival", box.id);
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
		let { machine, share, visit, channel, send } = await dispatchServer({ app });
		let box = await machine("rival", "U_rival", "build-box");
		await share("rival", box.id);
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
		// rival stops sharing: build-box no longer runs it. A renewal racing its stop gets no token,
		// and none of rival's in member's place.
		expect(await share("rival", box.id, false)).toBe(200);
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

	it("gives no credential for a teammate's Planner withdrawn before its connector asked for one, rival's least of all", async () => {
		let { machine, share, visit, channel, send } = await dispatchServer();
		let box = await machine("rival", "U_rival", "build-box");
		await share("rival", box.id);
		await visit();
		expect(await box.poll([])).toMatchObject({ kind: "planners" });
		// rival stops sharing before the connector's first credential request lands.
		expect(await share("rival", box.id, false)).toBe(200);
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
		let { machine, share, visit, channel, server, signOut, storage, sessions } =
			await dispatchServer();
		let box = await machine("rival", "U_rival", "build-box");
		await share("rival", box.id);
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
		let { machine, share, visit, channel, send, server, runtime } = await dispatchServer({ app });
		let box = await machine("rival", "U_rival", "build-box");
		await share("rival", box.id);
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
		let { machine, share, visit, channel, server, runtime } = await dispatchServer({
			graceMs: 60_000,
		});
		let box = await machine("rival", "U_rival", "build-box");
		await share("rival", box.id);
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
		let { machine, share, visit, server, channel } = await dispatchServer({ sharedSetup: false });
		let box = await machine("rival", "U_rival", "build-box");
		await share("rival", box.id);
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

	it("takes a machine shared as it pairs, and finds it for a document opened before it connected", async () => {
		let { machine, machines, visit, channel, url } = await dispatchServer();
		await visit();
		// Shared from the start, as the pairing page's switch pairs it, and connected only now.
		let box = await machine("rival", "U_rival", "build-box", { shared: true });
		expect((await machines.current(box.id)).shared).toBe(true);
		expect(await box.poll([], 1_000)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
	});

	it("stops the Planner when its owner stops sharing, and tells the machine why", async () => {
		let { machine, share, visit, choice, channel, url } = await dispatchServer();
		let box = await machine("rival", "U_rival", "build-box");
		await share("rival", box.id);
		await visit();
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let link = await box.backend();
		await link.next("attached");

		expect(await share("rival", box.id, false)).toBe(200);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(await box.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: expect.stringContaining("stopped sharing build-box") },
		});
		expect((await choice("member")).planner).toEqual({ state: "none", login: null, machine: null });
	});

	it("prefers the creator's own machine, and moves there from a teammate's while not attached", async () => {
		let { machine, share, visit, channel, url } = await dispatchServer();
		let box = await machine("rival", "U_rival", "build-box");
		await share("rival", box.id);
		let laptop = await machine("member", "U_member", "laptop");
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(await box.poll([])).toEqual({ waiting: true });

		// Another document starts on the teammate's machine while the creator has none online.
		let other = await dispatchServer();
		let otherBox = await other.machine("rival", "U_rival", "build-box");
		await other.share("rival", otherBox.id);
		await other.visit();
		expect(await otherBox.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: other.channel.id, url }],
		});
		// The creator's own machine comes online before it attached: the Planner moves there.
		let desk = await other.machine("member", "U_member", "desk");
		expect(await desk.poll([], 1_000)).toEqual({
			kind: "planners",
			planners: [{ id: other.channel.id, url }],
		});
		expect(await otherBox.poll([other.channel.id])).toEqual({ kind: "planners", planners: [] });
	});

	it("keeps an attached Planner on the teammate's machine when the creator's own comes online", async () => {
		let { machine, share, visit, channel, server, url } = await dispatchServer();
		let box = await machine("rival", "U_rival", "build-box");
		await share("rival", box.id);
		await visit();
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let link = await box.backend();
		await link.next("attached");
		let laptop = await machine("member", "U_member", "laptop");
		expect(await laptop.poll([])).toEqual({ waiting: true });
		expect(await box.poll([channel.id])).toEqual({ waiting: true });
		expect(server.attachments.holding(channel.id)?.machineId).toBe(box.id);
	});

	it("passes over a shared machine whose owner can't push to the repository", async () => {
		let { machine, share, visit, choice } = await dispatchServer();
		// A machine connects for any repository, whatever its owner can push to.
		let box = await machine("viewer", "U_viewer", "viewer-box");
		expect(await share("viewer", box.id)).toBe(200);
		await visit();
		expect(await box.poll([])).toEqual({ waiting: true });
		expect((await choice("member")).planner).toEqual({ state: "none", login: null, machine: null });
	});

	/** rival's shared build-box runs the member's document's Planner, attached with a live session. */
	/** `headers`: what build-box's connector says on every request, which a test may change. */
	async function sharedAndAttached(headers: Record<string, string> = {}) {
		let dispatch = await dispatchServer();
		let { machine, share, visit, channel, server } = dispatch;
		let box = await machine("rival", "U_rival", "build-box", { headers });
		await share("rival", box.id);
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
		let finishing = async () =>
			(await (await dispatch.send("/api/connector/machines", { login: "rival" })).json())
				.machines[0].finishing as number;
		return { ...dispatch, box, link, room, session, afterSweep, stillRuns, finishing };
	}

	it("keeps a teammate's Planner through an open question when sharing stops, then stops it", async () => {
		let { share, box, link, room, afterSweep, stillRuns, finishing, choice, channel } =
			await sharedAndAttached();
		link.send({
			type: "input-request",
			request: "ship",
			session: "planner-session",
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		let [card] = await room.cards(1);
		expect(await share("rival", box.id, false)).toBe(200);
		expect(await stillRuns()).toBe(true);
		expect(await finishing()).toBe(1);
		expect((await choice("member")).planner)
			.toEqual({ state: "attached", login: "member", machine: null });

		await room.answer(card!.id, [0]);
		expect(await link.next("input-result")).toMatchObject({ status: "answered", value: true });
		expect(await afterSweep()).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: expect.stringContaining("stopped sharing build-box") },
		});
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(await finishing()).toBe(0);
	});

	it("keeps a teammate's Planner through its reply when sharing stops, then stops it", async () => {
		let { share, box, link, session, stillRuns } = await sharedAndAttached();
		let turn = session.doPromptTurn({
			prompt: "outline the plan",
			skills: [],
			tools: [],
			emit: () => {},
		});
		let { turn: id } = await link.next("turn");
		await turn;
		expect(await share("rival", box.id, false)).toBe(200);
		expect(await stillRuns()).toBe(true);
		link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
		await Bun.sleep(50);
		expect(await stillRuns()).toBe(false);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
	});

	it("keeps a teammate's Planner through its reply when its machine drains, then stops it", async () => {
		let headers: Record<string, string> = {};
		let { link, session, stillRuns } = await sharedAndAttached(headers);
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

	it("keeps it through an open question when shared again meanwhile, and stops nothing later", async () => {
		let { share, box, link, room, stillRuns, finishing } = await sharedAndAttached();
		link.send({
			type: "input-request",
			request: "ship",
			session: "planner-session",
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		let [card] = await room.cards(1);
		expect(await share("rival", box.id, false)).toBe(200);
		expect(await stillRuns()).toBe(true);
		// Shared again before it finished: nothing is stopped later.
		expect(await share("rival", box.id)).toBe(200);
		expect(await finishing()).toBe(0);
		await room.answer(card!.id, [0]);
		expect(await link.next("input-result")).toMatchObject({ status: "answered", value: true });
		expect(await stillRuns()).toBe(true);
	});

	it("lets only the owner share a machine", async () => {
		let { machine, share } = await dispatchServer();
		let box = await machine("rival", "U_rival", "build-box");
		expect(await share("member", box.id)).toBe(404);
	});
});

describe("a teammate's shared machine, listed read-only", () => {
	/** rival's shared build-box, with no checkout, and member who can push to octo-org/score. */
	async function teammates() {
		let dispatch = await dispatchServer();
		let box = await dispatch.machine("rival", "U_rival", "build-box", {
			bare: true,
			shared: true,
			version: "0.1.5",
		});
		return { ...dispatch, box };
	}

	it("shows a machine with no checkouts to a teammate for the repositories its owner and they can push to", async () => {
		let { listing, box } = await teammates();
		let [row, ...rest] = await listing("member");
		expect(rest).toEqual([]);
		expect(row).toEqual({
			id: box.id,
			label: "build-box",
			teammate: true,
			owner: { login: "rival", avatarUrl: "" },
			repositories: ["octo-org/score"],
			connected: true,
			version: "0.1.5",
			service: false,
			// Whether it is the viewer's own favorite, which no one else sees.
			favorite: false,
			// When it was paired: the order the person's own machines are listed in, newest first.
			createdAt: expect.any(Number),
			lastSeenAt: expect.any(Number),
			// Its connector is from before machine resources.
			resources: null,
		});
	});

	it("shows a teammate the resources their work gets there, which only its owner changes", async () => {
		let dispatch = await dispatchServer();
		let { listing, send } = dispatch;
		let host = { processors: 16, memoryMib: 65_536, multiVcpu: true };
		let applied = {
			cpus: 16,
			memoryMib: 59_392,
			capped: true,
			agentProcessors: 8,
			agentMemoryMib: 16_384,
		};
		let box = await dispatch.machine("rival", "U_rival", "build-box", {
			bare: true,
			shared: true,
			headers: resourcesHeaders({ host, applied }),
		});
		let save = (login: string, limits: unknown) =>
			send(`/api/connector/machines/${box.id}/resources`, { login, body: limits });
		expect((await save("member", { cpus: 2 })).status).toBe(404);
		expect((await save("rival", { cpus: 4, memoryMib: 8192 })).status).toBe(200);
		let [row] = await listing("member");
		expect(row).toMatchObject({
			id: box.id,
			teammate: true,
			resources: { host, saved: { cpus: 4, memoryMib: 8192 }, applied },
		});
		// Its Planner poll hands them over at once, as its work poll does.
		expect(await box.poll([])).toEqual({ waiting: true, resources: { cpus: 4, memoryMib: 8192 } });
		expect((await save("rival", { cpus: 8 })).status).toBe(200);
		expect(await box.poll()).toEqual({ waiting: true, resources: { cpus: 8 } });
	});

	it("gives a teammate's machine the creation time the person's own are listed by, in the Machines list and in the document's menu", async () => {
		let { listing, choice, storage, machine, box } = await teammates();
		let laptop = await machine("member", "U_member", "laptop", { bare: true });
		let created = async (id: string) => (await storage.machines.get(id))!.createdAt.getTime();
		let rows = await listing("member");
		expect(rows.find(value => value.id === box.id)).toMatchObject({
			teammate: true,
			createdAt: await created(box.id),
		});
		expect(rows.find(value => value.id === laptop.id)).toMatchObject({
			teammate: false,
			createdAt: await created(laptop.id),
		});
		let menu = (await choice("member")).machines as Array<{ id: string; createdAt: number }>;
		expect(menu.find(value => value.id === box.id)?.createdAt).toBe(await created(box.id));
		expect(menu.find(value => value.id === laptop.id)?.createdAt).toBe(await created(laptop.id));
	});

	it("lists a shared machine once to its owner, as theirs, never as a teammate's", async () => {
		let { listing, choice, box } = await teammates();
		// rival can push to the repository too, so the machine would qualify for them as a teammate's.
		let own = (await listing("rival")).filter(value => value.id === box.id);
		expect(own).toHaveLength(1);
		expect(own[0]).toMatchObject({ teammate: false, shared: true });
		let menu = (await choice("rival")).machines.filter((value: { id: string }) =>
			value.id === box.id
		);
		expect(menu).toHaveLength(1);
		expect(menu[0]).toMatchObject({ teammate: false });
	});

	it("leaves out what only the owner may see or change", async () => {
		let { listing, box } = await teammates();
		let [row] = await listing("member");
		for (
			let owned of [
				"autoRun",
				"reauthorize",
				"finishing",
				"shared",
				"hostname",
				"platform",
				"agent",
			]
		) {
			expect(row).not.toHaveProperty(owned);
		}
		// The owner's own row has them all, and says it is theirs.
		expect((await listing("rival")).find(value => value.id === box.id)).toMatchObject({
			teammate: false,
			autoRun: false,
			shared: true,
			reauthorize: false,
			finishing: 0,
			favorite: false,
		});
	});

	it("never shows a machine that is not shared, or whose owner can't push to the repository", async () => {
		let { machine, listing, share, box } = await teammates();
		// Not shared: nobody but its owner sees it.
		let plain = await machine("rival", "U_rival", "private", { bare: true });
		expect((await listing("member")).map(value => value.id)).toEqual([box.id]);
		expect((await listing("rival")).map(value => value.id).sort())
			.toEqual([box.id, plain.id].sort());
		// Shared by an owner who can only pull: it serves nothing a teammate could push to.
		let viewers = await machine("viewer", "U_viewer", "viewer-box", { bare: true, shared: true });
		expect((await listing("member")).map(value => value.id)).toEqual([box.id]);
		expect((await listing("viewer")).map(value => value.id)).toEqual([viewers.id]);
		expect(await share("rival", plain.id)).toBe(200);
		expect((await listing("member")).map(value => value.id).sort())
			.toEqual([box.id, plain.id].sort());
	});

	it("shows nothing to someone who can't push to any repository the machine serves", async () => {
		let { listing } = await teammates();
		// A reader can pull from the repository, but can't push to it.
		expect(await listing("viewer")).toEqual([]);
	});

	it("says whether a teammate's machine is online, and keeps listing it offline", async () => {
		let { listing, box } = await teammates();
		expect((await listing("member"))[0]).toMatchObject({ connected: true, version: "0.1.5" });
		await box.disconnect();
		let [row] = await listing("member");
		expect(row).toMatchObject({ id: box.id, connected: false, version: null, teammate: true });
	});

	it("takes a machine back off the list when its owner stops sharing it", async () => {
		let { listing, share, box } = await teammates();
		expect(await listing("member")).toHaveLength(1);
		expect(await share("rival", box.id, false)).toBe(200);
		expect(await listing("member")).toEqual([]);
		expect(await listing("rival")).toHaveLength(1);
		expect(await share("rival", box.id)).toBe(200);
		expect(await listing("member")).toHaveLength(1);
	});

	it("never offers a revoked machine", async () => {
		let { listing, send, box } = await teammates();
		let revoked = await send(`/api/connector/machines/${box.id}/revoke`, {
			login: "rival",
			body: {},
		});
		expect(revoked.status).toBe(200);
		expect(await listing("member")).toEqual([]);
	});

	it("never lets a teammate rename, share, stop sharing or disconnect it", async () => {
		let { send, listing, box } = await teammates();
		for (
			let [action, body] of [
				["label", { label: "mine now" }],
				["shared", { shared: false }],
				["revoke", {}],
			] as const
		) {
			let refused = await send(`/api/connector/machines/${box.id}/${action}`, {
				login: "member",
				body,
			});
			expect(refused.status).toBe(404);
		}
		let [row] = await listing("member");
		expect(row).toMatchObject({ id: box.id, label: "build-box", connected: true });
		expect((await listing("rival"))[0]).toMatchObject({ shared: true, favorite: false });
	});

	it("shows a machine with no checkouts for the repositories both can push to, with no project opened", async () => {
		let { machine, listing } = await dispatchServer();
		let box = await machine("rival", "U_rival", "build-box", { bare: true, shared: true });
		// Neither member nor rival has opened a document in octo-org/score, which both can push to.
		expect(await listing("member")).toEqual([
			expect.objectContaining({ id: box.id, teammate: true, repositories: ["octo-org/score"] }),
		]);
	});

	it("lists a machine for the repositories it has checkouts of even when GitHub can't list the person's installations", async () => {
		let { auth, machine, listing } = await dispatchServer();
		auth.github.installations = async () => {
			throw new Error("GitHub is unavailable");
		};
		// A checkout of octo-org/score, as the connector registers it.
		let box = await machine("rival", "U_rival", "build-box", { shared: true });
		expect(await listing("member")).toEqual([
			expect.objectContaining({ id: box.id, repositories: ["octo-org/score"] }),
		]);
	});

	it("never names a repository the person can't push to, even one the machine has a checkout of", async () => {
		let { machine, listing } = await dispatchServer();
		// The checkout is of octo-org/score, which viewer can only pull.
		await machine("rival", "U_rival", "build-box", { shared: true });
		expect(await listing("viewer")).toEqual([]);
	});

	it("lists every repository both can push to for a machine with no checkouts, however many their installations list", async () => {
		let { auth, machine, listing } = await dispatchServer();
		// member's installation lists 250 repositories over three pages, octo-org/score the last;
		// rival's lists three of them, octo-org/score too.
		installed(auth.github, token =>
			token.startsWith("rival")
				? ["repo-3", "score", "repo-120"]
				: others(249, "score"));
		await machine("rival", "U_rival", "build-box", { bare: true, shared: true });
		let [row] = await listing("member");
		expect(row!.repositories).toEqual(["octo-org/repo-3", "octo-org/repo-120", "octo-org/score"]);
	});

	it("lists a machine with no checkouts for someone with no projects whose only repository both can push to comes after their first fifty", async () => {
		let { auth, machine, listing } = await dispatchServer();
		installed(auth.github, token => token.startsWith("rival") ? ["score"] : others(50, "score"));
		let box = await machine("rival", "U_rival", "build-box", { bare: true, shared: true });
		expect(await listing("member")).toEqual([
			expect.objectContaining({ id: box.id, repositories: ["octo-org/score"] }),
		]);
	});

	it("asks GitHub for the machine owner's repositories once for everyone and every poll, a pass held ten minutes", async () => {
		let { auth, machine, listing, skew } = await dispatchServer();
		// Both signed-in teammates can push to 120 repositories, the owner to octo-org/score alone,
		// so a check of each of theirs with the owner's token would ask 120 times.
		installed(auth.github, token => token.startsWith("guest") ? ["score"] : others(120, "score"));
		let box = await machine("guest", "U_guest", "build-box", { bare: true, shared: true });
		let github = counting(auth.github);
		let polled = async () => {
			for (let poll = 0; poll < 20; poll++) {
				for (let login of ["member", "rival"]) {
					expect((await listing(login)).map(value => value.id)).toEqual([box.id]);
				}
			}
		};
		await polled();
		// The owner's installations and one repository listing, each person's and no more.
		expect(github.listed("guest-machine-1")).toBe(2);
		expect(github.asked("guest-machine-1")).toBe(0);
		for (let login of ["member", "rival"]) {
			expect(github.listed(`${login}-browser-login`)).toBe(3);
			expect(github.asked(`${login}-browser-login`)).toBe(0);
		}
		// A minute on, the people's lists are asked for again, not the owner's.
		skew.ms = 61_000;
		await polled();
		expect(github.listed("guest-machine-1")).toBe(2);
		for (let login of ["member", "rival"]) {
			expect(github.listed(`${login}-browser-login`)).toBe(6);
		}
		skew.ms = 9 * 60_000;
		await polled();
		expect(github.listed("guest-machine-1")).toBe(2);
		skew.ms = 11 * 60_000;
		await polled();
		expect(github.listed("guest-machine-1")).toBe(4);
		expect(github.asked("guest-machine-1")).toBe(0);
	});

	it("asks for the machine owner's repositories once, not per machine of theirs", async () => {
		let { auth, machine, listing } = await dispatchServer();
		installed(auth.github, token => token.startsWith("guest") ? ["score"] : others(60, "score"));
		let first = await machine("guest", "U_guest", "build-box", { bare: true, shared: true });
		let second = await machine("guest", "U_guest", "desk", { bare: true, shared: true });
		let github = counting(auth.github);
		for (let poll = 0; poll < 5; poll++) {
			expect((await listing("member")).map(value => value.id).sort())
				.toEqual([first.id, second.id].sort());
		}
		expect(github.listed("guest-machine-1")).toBe(2);
	});

	it("lists the machines of an owner whose other machine needs its GitHub authorization renewed, from the machine that can ask", async () => {
		let { auth, storage, machine, listing, choice } = await dispatchServer();
		installed(auth.github, token => token.startsWith("guest") ? ["score"] : others(60, "score"));
		let stale = await machine("guest", "U_guest", "stale-box", { bare: true, shared: true });
		let fresh = await machine("guest", "U_guest", "fresh-box", { bare: true, shared: true });
		await storage.machines.reauthorize(stale.id, 1, new Date());
		let github = counting(auth.github);
		expect((await listing("member")).map(value => value.id)).toEqual([fresh.id]);
		expect((await choice("member")).machines.map((value: { id: string }) => value.id))
			.toEqual([fresh.id]);
		expect(github.listed("guest-machine-1")).toBe(2);
	});

	it("holds a refusal of the machine owner's repositories for a minute, however often it is asked, then asks again", async () => {
		let { auth, machine, listing, skew } = await dispatchServer();
		let box = await machine("guest", "U_guest", "build-box", { bare: true, shared: true });
		let down = unavailable(auth.github, "guest");
		let github = counting(auth.github);
		for (let poll = 0; poll < 10; poll++) expect(await listing("member")).toEqual([]);
		expect(github.listed("guest-machine-1")).toBe(1);
		down.now = false;
		expect(await listing("member")).toEqual([]);
		skew.ms = 61_000;
		expect((await listing("member")).map(value => value.id)).toEqual([box.id]);
		expect(github.listed("guest-machine-1")).toBe(3);
	});

	it("never lists a machine whose owner can only pull, whatever the person can push to", async () => {
		let { auth, machine, listing } = await dispatchServer();
		installed(auth.github, token => token.startsWith("viewer") ? undefined : others(60, "score"));
		await machine("viewer", "U_viewer", "viewer-box", { bare: true, shared: true });
		expect(await listing("member")).toEqual([]);
	});

	it("remembers a refusal of the person's own push check between listings, and asks again a minute on", async () => {
		let { auth, machine, listing, skew } = await dispatchServer();
		// viewer can only pull octo-org/score, which the machine has a checkout of.
		await machine("rival", "U_rival", "build-box", { shared: true });
		let github = counting(auth.github);
		for (let poll = 0; poll < 5; poll++) expect(await listing("viewer")).toEqual([]);
		expect(github.asked("viewer-browser-login")).toBe(1);
		skew.ms = 61_000;
		expect(await listing("viewer")).toEqual([]);
		expect(await listing("viewer")).toEqual([]);
		expect(github.asked("viewer-browser-login")).toBe(2);
	});

	it("remembers that the person can push to a repository their installations don't list for ten minutes", async () => {
		let { auth, machine, listing, skew } = await dispatchServer();
		// Their installations list nothing of the machine's checkout, so they are asked with their own login.
		auth.github.installationRepositories = async () => ({ repositories: [], nextPage: undefined });
		let box = await machine("rival", "U_rival", "build-box", { shared: true });
		let github = counting(auth.github);
		let listed = async () => (await listing("member")).map(value => value.id);
		for (let poll = 0; poll < 5; poll++) expect(await listed()).toEqual([box.id]);
		expect(github.asked("member-browser-login")).toBe(1);
		skew.ms = 9 * 60_000;
		expect(await listed()).toEqual([box.id]);
		expect(github.asked("member-browser-login")).toBe(1);
		skew.ms = 11 * 60_000;
		expect(await listed()).toEqual([box.id]);
		expect(github.asked("member-browser-login")).toBe(2);
	});

	it("asks GitHub once for listings that overlap, for the person and for the machine's owner", async () => {
		let { auth, machine, listing } = await dispatchServer();
		let box = await machine("rival", "U_rival", "build-box", { bare: true, shared: true });
		let github = counting(auth.github);
		let lists = await Promise.all(Array.from({ length: 5 }, () => listing("member")));
		for (let list of lists) expect(list.map(value => value.id)).toEqual([box.id]);
		expect(github.listed("member-browser-login")).toBe(2);
		expect(github.listed("rival-machine-1")).toBe(2);
	});

	it("checks the repositories a machine has checkouts of a few at a time", async () => {
		let { auth, storage, machine, listing } = await dispatchServer();
		installed(auth.github, () => others(40));
		let box = await machine("rival", "U_rival", "build-box", { bare: true, shared: true });
		for (let name of others(40)) {
			await storage.machines.serve(box.id, {
				repositoryId: `R_${name}`,
				repository: `octo-org/${name}`,
				commit: "a".repeat(40),
			});
		}
		let github = counting(auth.github);
		let [row] = await listing("member");
		expect(row!.repositories).toHaveLength(40);
		expect(github.asked("rival-machine-1")).toBe(40);
		expect(github.running.most).toBeGreaterThan(1);
		expect(github.running.most).toBeLessThan(40);
		// Polled again, nothing is asked again of either.
		expect((await listing("member"))[0]!.repositories).toHaveLength(40);
		expect(github.asked("rival-machine-1")).toBe(40);
		expect(github.asked("member-browser-login")).toBe(0);
	});

	it("lists shared machines where Chopin runs no Planners on machines", async () => {
		let { machine, listing, choice } = await dispatchServer({ planners: false });
		let box = await machine("rival", "U_rival", "build-box", { bare: true, shared: true });
		expect((await listing("member")).map(value => value.id)).toEqual([box.id]);
		expect((await choice("member")).machines).toEqual([
			expect.objectContaining({ id: box.id, teammate: true, connected: true, runsPlanners: false }),
		]);
	});
});

describe("favoriting a teammate's shared machine", () => {
	/** rival's shared build-box and member's own desk, both with a Planner command and online. */
	async function favorites() {
		let dispatch = await dispatchServer();
		let box = await dispatch.machine("rival", "U_rival", "build-box", { bare: true, shared: true });
		let desk = await dispatch.machine("member", "U_member", "desk");
		let favor = async (login: string, machine: string, favorite = true) => {
			let response = await dispatch.send(`/api/connector/machines/${machine}/favorite`, {
				login,
				body: { favorite },
			});
			return { status: response.status, body: await response.json() };
		};
		let starred = async (login: string) =>
			(await dispatch.listing(login)).filter(value => value.favorite).map(value => value.id);
		return { ...dispatch, box, desk, favor, starred };
	}

	it("lets a person make an eligible shared machine their favorite, shown on its row for them alone", async () => {
		let { favor, starred, listing, choice, box } = await favorites();
		expect(await favor("member", box.id)).toEqual({ status: 200, body: { favorite: box.id } });
		expect(await starred("member")).toEqual([box.id]);
		expect((await listing("member")).find(value => value.id === box.id)).toMatchObject({
			teammate: true,
			favorite: true,
		});
		expect((await choice("member")).favorite).toBe(box.id);
		// Its owner's own favorite is their own; they have none, and member's doesn't change that.
		expect(await starred("rival")).toEqual([]);
		expect((await choice("rival")).favorite).toBeNull();
		expect(await favor("member", box.id, false)).toEqual({ status: 200, body: { favorite: null } });
		expect(await starred("member")).toEqual([]);
	});

	it("refuses a machine that is not shared, whose owner can't push, or that the person can't use", async () => {
		let { favor, machine, share, starred, box } = await favorites();
		let plain = await machine("rival", "U_rival", "plain", { bare: true });
		let readers = await machine("viewer", "U_viewer", "reader-box", { bare: true, shared: true });
		expect((await favor("member", plain.id)).status).toBe(404);
		expect((await favor("member", readers.id)).status).toBe(404);
		// viewer can only pull, so rival's machine serves them nothing they could push to.
		expect((await favor("viewer", box.id)).status).toBe(404);
		expect((await favor("member", "no-such-machine")).status).toBe(404);
		expect(await starred("member")).toEqual([]);
		// Shared, it is theirs to favor.
		expect(await share("rival", plain.id)).toBe(200);
		expect((await favor("member", plain.id)).status).toBe(200);
	});

	it("keeps one favorite per person, across their own machines and teammates'", async () => {
		let { favor, starred, box, desk } = await favorites();
		await favor("member", desk.id);
		expect(await starred("member")).toEqual([desk.id]);
		await favor("member", box.id);
		expect(await starred("member")).toEqual([box.id]);
		await favor("member", desk.id);
		expect(await starred("member")).toEqual([desk.id]);
	});

	it("keeps the owner's favorite apart from a teammate's, and clears only the teammate's when sharing stops", async () => {
		let { favor, share, starred, choice, listing, box } = await favorites();
		await favor("rival", box.id);
		await favor("member", box.id);
		expect(await share("rival", box.id, false)).toBe(200);
		expect(await starred("rival")).toEqual([box.id]);
		expect(await starred("member")).toEqual([]);
		// Shared again, it is no longer anyone's favorite but its owner's.
		expect(await share("rival", box.id)).toBe(200);
		expect((await choice("member")).favorite).toBeNull();
		expect((await listing("member")).find(value => value.id === box.id)).toMatchObject({
			favorite: false,
		});
		expect(await starred("rival")).toEqual([box.id]);
	});

	it("clears every favorite of a machine when its owner disconnects it", async () => {
		let { favor, send, share, starred, choice, box } = await favorites();
		await favor("member", box.id);
		let revoked = await send(`/api/connector/machines/${box.id}/revoke`, {
			login: "rival",
			body: {},
		});
		expect(revoked.status).toBe(200);
		expect((await choice("member")).favorite).toBeNull();
		expect(await starred("member")).toEqual([]);
		expect(await share("rival", box.id)).toBe(404);
		expect((await favor("member", box.id)).status).toBe(404);
	});

	it("clears only a favorite the person has, of a teammate's machine", async () => {
		let { favor, starred, box } = await favorites();
		// Clearing a favorite that is not the person's is a refusal, as for any machine that isn't theirs.
		expect((await favor("member", box.id, false)).status).toBe(404);
		await favor("member", box.id);
		expect((await favor("member", box.id, false)).status).toBe(200);
		expect(await starred("member")).toEqual([]);
	});

	it("is what Automatic uses for the document while it is connected, ahead of the person's own", async () => {
		let { favor, choice, box, desk } = await favorites();
		expect((await choice("member")).automatic)
			.toEqual({ id: desk.id, label: "desk", favorite: false });
		await favor("member", box.id);
		expect((await choice("member")).automatic)
			.toEqual({ id: box.id, label: "build-box", favorite: true });
		// Offline, it falls back as Automatic does without it, and the choice still says it is theirs.
		await box.disconnect();
		let fallen = await choice("member");
		expect(fallen.automatic).toEqual({ id: desk.id, label: "desk", favorite: false });
		expect(fallen.favorite).toBe(box.id);
	});

	it("keeps rename, share and disconnect with the owner for a machine a teammate favored", async () => {
		let { send, favor, box } = await favorites();
		await favor("member", box.id);
		for (
			let [action, body] of [
				["label", { label: "mine now" }],
				["shared", { shared: false }],
				["revoke", {}],
			] as const
		) {
			expect(
				(await send(`/api/connector/machines/${box.id}/${action}`, { login: "member", body }))
					.status,
			).toBe(404);
		}
	});
});

describe("a document on Default machine whose creator's favorite is a teammate's shared machine", () => {
	/** member's laptop, rival's shared build-box, and member's favorite: build-box. */
	async function preferring() {
		let dispatch = await dispatchServer();
		let { machine, favor } = dispatch;
		let laptop = await machine("member", "U_member", "laptop");
		let box = await machine("rival", "U_rival", "build-box", { bare: true, shared: true });
		await favor("member", box.id);
		return { ...dispatch, laptop, box };
	}

	it("runs its Planner there, as its owner, rather than on the creator's own machine", async () => {
		let { visit, choice, laptop, box, channel, runtime, url } = await preferring();
		await visit();
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await laptop.poll([])).toEqual({ waiting: true });
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: "rival", machine: box.id });
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "rival",
			machineId: box.id,
		});
	});

	it("falls back to the creator's own machine while the favorite is offline", async () => {
		let { visit, laptop, box, channel, url } = await preferring();
		await visit();
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect((await box.disconnect()).status).toBe(200);
		expect(await laptop.poll([], 1_000)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		// Back online, it does not take a Planner that works elsewhere back.
		await box.reconnect();
		expect(await box.poll([])).toEqual({ waiting: true });
		expect(await laptop.poll([channel.id])).toEqual({ waiting: true });
	});

	it("falls back to the creator's own machine when its owner stops sharing it", async () => {
		let { visit, share, laptop, box, channel, url } = await preferring();
		await visit();
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await share("rival", box.id, false)).toBe(200);
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(await box.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: expect.stringContaining("stopped sharing build-box") },
		});
	});

	it("falls back to the creator's own machine where the owner can no longer push to the repository", async () => {
		let { auth, visit, laptop, box, channel, skew, url } = await preferring();
		await visit();
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let access = auth.github.repositoryAccess;
		auth.github.repositoryAccess = async (token, owner, name) => {
			let found = await access(token, owner, name);
			return token.startsWith("rival") && found
				? { ...found, permissions: { pull: true, push: false, admin: false } }
				: found;
		};
		// Its owner's push check is asked again once its ten minutes are up.
		skew.ms = 11 * 60_000;
		await visit();
		expect(await laptop.poll([], 1_000)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(await box.poll([channel.id])).toEqual({ kind: "planners", planners: [] });
	});

	it("moves the Planner from the creator's own machine when they favor a teammate's, and back when they favor their own", async () => {
		let { visit, favor, laptop, box, channel, url } = await dispatchServer().then(
			async dispatch => {
				let laptop = await dispatch.machine("member", "U_member", "laptop");
				let box = await dispatch.machine("rival", "U_rival", "build-box", {
					bare: true,
					shared: true,
				});
				return { ...dispatch, laptop, box };
			},
		);
		await visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let link = await laptop.backend();
		await link.next("attached");

		await favor("member", box.id);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let theirs = await box.backend();
		await theirs.next("attached");

		await favor("member", laptop.id);
		expect(await theirs.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(await laptop.poll([], 1_000)).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
	});
});

/** The machine with an id in a listing of machines. */
function teammate(list: Array<Record<string, unknown>>, id: string) {
	return list.find(value => value.id === id);
}

describe("a teammate's shared machine, in a document's machine menu", () => {
	async function menu() {
		let dispatch = await dispatchServer();
		let box = await dispatch.machine("rival", "U_rival", "build-box", {
			bare: true,
			shared: true,
			version: "0.1.5",
		});
		let desk = await dispatch.machine("member", "U_member", "desk", { plannerCommand: false });
		return { ...dispatch, box, desk };
	}

	it("lists it beside the person's own, under its owner, without what only its owner sees", async () => {
		let { choice, box, desk } = await menu();
		let { machines } = await choice("member");
		expect(machines.map((value: Record<string, unknown>) => value.id).sort())
			.toEqual([box.id, desk.id].sort());
		expect(teammate(machines, box.id)).toEqual({
			id: box.id,
			label: "build-box",
			teammate: true,
			owner: { login: "rival", avatarUrl: "" },
			connected: true,
			createdAt: expect.any(Number),
			lastSeenAt: expect.any(Number),
			version: "0.1.5",
			service: false,
			runsPlanners: true,
		});
		expect(teammate(machines, desk.id)).toMatchObject({ teammate: false, reauthorize: false });
	});

	it("serves any repository its owner can push to, with no checkout of it", async () => {
		let { choice, box } = await menu();
		// The machine connected with no checkouts at all, and still serves the document's repository.
		expect(teammate((await choice("member")).machines, box.id)).toMatchObject({ connected: true });
	});

	it("is listed offline, and nothing else changes", async () => {
		let { choice, box } = await menu();
		await box.disconnect();
		expect(teammate((await choice("member")).machines, box.id)).toMatchObject({
			connected: false,
			teammate: true,
			version: null,
		});
	});

	it("is never listed unless it is shared, and goes when its owner stops sharing it", async () => {
		let { choice, share, machine, box } = await menu();
		let plain = await machine("rival", "U_rival", "plain", { bare: true });
		expect(teammate((await choice("member")).machines, plain.id)).toBeUndefined();
		expect(await share("rival", box.id, false)).toBe(200);
		expect(teammate((await choice("member")).machines, box.id)).toBeUndefined();
		// The owner still lists it, as their own.
		expect(teammate((await choice("rival")).machines, box.id)).toMatchObject({ teammate: false });
	});

	it("is never listed when its owner can't push to the document's repository", async () => {
		let { choice, machine } = await menu();
		let readers = await machine("viewer", "U_viewer", "reader-box", { bare: true, shared: true });
		expect(teammate((await choice("member")).machines, readers.id)).toBeUndefined();
	});

	it("is never listed to someone who can only read the document", async () => {
		let { choice, box } = await menu();
		let read = await choice("viewer");
		expect(teammate(read.machines, box.id)).toBeUndefined();
		expect(read.machines).toEqual([]);
	});
});

describe("the pool", () => {
	/** Two pool machines, connected, and a document whose creator, member, has no machine. */
	async function pooled(caps?: Caps) {
		let dispatch = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			...caps ? { caps } : {},
		});
		let headers = { [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64" };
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
	});

	it("runs an editor's choice of the pool for that editor, never as the document's creator", async () => {
		let { first, visit, channel, url, choose, server } = await pooled();
		// rival edits member's document, which member left on Default machine.
		await choose("rival", POOL_CHOICE);
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let link = await first.backend();
		await link.next("attached");
		expect(server.attachments.holder(channel.id)).toBe("rival");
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

	it("after a restart, keeps a drained pool machine that ran a Planner from retiring until it is known to hold none", async () => {
		let { first, visit, channel, url, restart, skew, send } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		await first.credential();
		await restart();
		let manage = (action: string) =>
			send(`/api/pool/machines/${first.id}/${action}`, { login: "member", body: {} });
		expect((await manage("drain")).status).toBe(204);
		// Its Planner may still run there: it is busy, not idle.
		let busy = await manage("retire");
		expect(busy.status).toBe(409);
		expect(await busy.json()).toMatchObject({ running: { planners: 1 } });
		// Once its time is up and that copy has ended, it retires.
		skew.ms += POOL_RECOVERY_MS + 1_000;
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

	it("runs an editor's choice of the pool there, not on the creator's own machine", async () => {
		let { first, visit, channel, url, choose, machine } = await pooled();
		let laptop = await machine("member", "U_member", "laptop");
		// rival edits member's document, which member left on Default machine.
		await choose("rival", POOL_CHOICE);
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await laptop.poll([], 50)).toEqual({ waiting: true });
	});

	it("gives an idle Planner's room to what waits only once its copy there has ended", async () => {
		let reachable = false;
		let { machine, visit, channel, storage, url, skew, runtime } = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			repositoryStores: {
				withdrawn: async () => {
					if (!reachable) throw new Error("the database server is out of reach");
				},
				endSlot: async () => {},
			},
		});
		// Room for one Planner.
		let pool = await machine("operator", "U_operator", "pool-1", {
			bare: true,
			pool: true,
			headers: {
				[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64",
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
		expect(await pool.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		await visit(notes.id);
		expect((await runtime.plannerStarting(notes.id))?.waiting).toBe(1);
		// Idle from now on.
		await pool.poll([channel.id], 50);
		// The first has been idle long enough, but its copy can't be ended: nothing takes its room.
		skew.ms += POOL_PLANNER_YIELD_MS + 1_000;
		let asked = await pool.poll([channel.id], 50);
		expect(JSON.stringify(asked)).not.toContain(notes.id);
		expect((await runtime.plannerStarting(notes.id))?.waiting).toBe(1);
		// Once it can be, the one that waited takes its room.
		reachable = true;
		expect(await pool.poll([channel.id], 300)).toMatchObject({ planners: [{ id: notes.id, url }] });
	});

	it("counts the room of a Planner that moved off a pool machine until its copy there has ended", async () => {
		let reachable = false;
		let { machine, visit, channel, storage, url, runtime } = await dispatchServer({
			app: teamApp().app,
			operators: ["member"],
			repositoryStores: {
				withdrawn: async () => {
					if (!reachable) throw new Error("the database server is out of reach");
				},
				endSlot: async () => {},
			},
		});
		let sized = {
			[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64",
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
		};
		// Room for one Planner.
		let pool = await machine("operator", "U_operator", "pool-1", {
			bare: true,
			pool: true,
			headers: sized,
		});
		await visit();
		expect(await pool.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// Its document now needs what this machine lacks: it moves off, but its copy there can't be
		// ended yet, so its room there stays taken.
		await storage.channels.setNeeds({ id: channel.id, needs: ["tool:verus"] });
		let notes = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: channel.repositoryId,
			repositoryOwner: channel.repositoryOwner,
			repositoryName: channel.repositoryName,
			title: "Notes document",
			createdBy: "U_member",
			now: new Date(),
		});
		await visit(notes.id);
		let asked = await pool.poll([channel.id], 50);
		expect(JSON.stringify(asked)).not.toContain(notes.id);
		expect((await runtime.plannerStarting(notes.id))?.waiting).toBe(1);
		// Once its copy has ended, the room is free.
		reachable = true;
		expect(await pool.poll([], 300)).toMatchObject({ planners: [{ id: notes.id, url }] });
	});

	it("moves an idle Planner off a pool machine that drains, so that machine retires", async () => {
		let { first, second, visit, channel, url, send } = await pooled();
		await visit();
		expect(await first.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let manage = (action: string) =>
			send(`/api/pool/machines/${first.id}/${action}`, { login: "member", body: {} });
		expect((await manage("drain")).status).toBe(204);
		// Its Planner is idle: it leaves, so the machine holds nothing and is retired.
		expect((await manage("retire")).status).toBe(204);
		expect(await second.poll([], 300)).toMatchObject({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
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

describe("choosing a teammate's shared machine for a document", () => {
	/** guest's shared build-box, with no checkout, for a document member created and rival edits. */
	async function chosen() {
		let dispatch = await dispatchServer({ app: teamApp().app });
		let box = await dispatch.machine("guest", "U_guest", "build-box", { bare: true, shared: true });
		let path = `/api/documents/${dispatch.channel.id}/machine`;
		return { ...dispatch, box, path };
	}

	it("lets anyone who can edit the document choose it, and runs the Planner there for them, never as its owner", async () => {
		let { choose, choice, box, channel, server, url } = await chosen();
		// rival neither created the document nor owns the machine.
		let picked = await choose("rival", box.id);
		expect(picked.choice).toBe(box.id);
		expect(picked.planner).toEqual({ state: "starting", login: "guest", machine: box.id });
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let link = await box.backend();
		await link.next("attached");
		expect(server.attachments.holder(channel.id)).toBe("rival");
		expect((await choice("rival")).choice).toBe(box.id);
		expect((await choice("rival")).planner)
			.toEqual({ state: "attached", login: "rival", machine: null });
	});

	it("lets the document's creator choose it, and runs the Planner there", async () => {
		let { choose, box, channel, url } = await chosen();
		let picked = await choose("member", box.id);
		expect(picked.planner).toEqual({ state: "starting", login: "guest", machine: box.id });
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
	});

	it("refuses someone who can only read the document", async () => {
		let { send, box, path, runtime } = await chosen();
		let refused = await send(path, { login: "viewer", body: { machine: box.id } });
		expect(refused.status).toBe(403);
		expect(runtime.connections.choosing(box.id)).toEqual([]);
	});

	it("refuses a machine that is not shared, or whose owner can't push, as one that is not there", async () => {
		let { send, machine, share, path, box } = await chosen();
		let plain = await machine("rival", "U_rival", "plain", { bare: true });
		let readers = await machine("viewer", "U_viewer", "reader-box", { bare: true, shared: true });
		for (let target of [plain.id, readers.id]) {
			let refused = await send(path, { login: "member", body: { machine: target } });
			expect(refused.status).toBe(404);
		}
		// Shared at first, then not: choosing it is refused like any machine that isn't theirs.
		expect(await share("rival", plain.id)).toBe(200);
		expect((await send(path, { login: "member", body: { machine: plain.id } })).status).toBe(200);
		expect(await share("rival", plain.id, false)).toBe(200);
		expect((await send(path, { login: "member", body: { machine: plain.id } })).status).toBe(404);
		expect(box.id).toBeString();
	});

	it("lets the creator's own choice still decide where the Planner runs", async () => {
		let { choose, choice, machine, box, channel, server, url } = await chosen();
		let laptop = await machine("member", "U_member", "laptop");
		// rival chose the teammate's machine first, and its Planner attached.
		await choose("rival", box.id);
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		let theirs = await box.backend();
		await theirs.next("attached");
		expect(server.attachments.holding(channel.id)?.machineId).toBe(box.id);

		// The creator chooses their own machine: the teammate's Planner stops, rival's choice goes.
		let picked = await choose("member", laptop.id);
		expect(picked.planner).toEqual({ state: "starting", login: null, machine: laptop.id });
		expect(await theirs.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(await box.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: expect.stringContaining("member chose another machine") },
		});
		expect((await choice("rival")).choice).toBeNull();
	});

	it("says why a Planner stopped to a machine that asks while its credentials are still being forgotten", async () => {
		let { choose, machine, box, channel, planners, url } = await chosen();
		let laptop = await machine("member", "U_member", "laptop");
		await choose("rival", box.id);
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });

		// Forgetting a credential waits on storage. The choice has taken effect by then, so the
		// machine's next question already has to be answered with the reason.
		let reached = Promise.withResolvers<void>();
		let proceed = Promise.withResolvers<void>();
		let withdraw = planners.withdraw.bind(planners);
		planners.withdraw = async (machineId, channelId) => {
			reached.resolve();
			await proceed.promise;
			return withdraw(machineId, channelId);
		};
		let picked = choose("member", laptop.id);
		await reached.promise;
		expect(await box.poll([channel.id], 500)).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: expect.stringContaining("member chose another machine") },
		});
		proceed.resolve();
		await picked;
	});

	it("never asks it for an editor's choice while the creator chose another machine", async () => {
		let { choose, choice, machine, box, channel, url } = await chosen();
		let laptop = await machine("member", "U_member", "laptop");
		await choose("member", laptop.id);
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let theirs = await choose("rival", box.id);
		expect(theirs.choice).toBe(box.id);
		expect(theirs.planner).toEqual({ state: "none", login: null, machine: null });
		expect(await box.poll([])).toEqual({ waiting: true });
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: null, machine: laptop.id });
	});

	it("offers it no more, and stops asking it, once its owner can no longer push", async () => {
		let { auth, choose, choice, box, skew, channel, runtime } = await chosen();
		await choose("rival", box.id);
		expect(await box.poll([])).toMatchObject({ kind: "planners" });
		expect(await runtime.plannerStarting(channel.id)).toEqual({
			login: "guest",
			machineId: box.id,
		});
		expect((await choice("rival")).machines.map((value: { id: string }) => value.id))
			.toEqual([box.id]);
		// GitHub now refuses its owner's token, which Chopin finds out when it next asks.
		let github = auth.github;
		let asked = github.repositoryAccess;
		github.repositoryAccess = async (token, owner, name) =>
			token.startsWith("guest-machine") ? undefined : asked(token, owner, name);
		skew.ms = 11 * 60_000;
		let after = await choice("rival");
		expect(after.machines).toEqual([]);
		expect(after.planner).toEqual({ state: "none", login: null, machine: null });
		expect(await runtime.plannerStarting(channel.id)).toBeUndefined();
		// Its connector, still running the Planner, is told to stop.
		expect(await box.poll([channel.id])).toMatchObject({ kind: "planners", planners: [] });
	});

	it("runs the chooser's investigation there, and refuses it once the machine is offline or no longer takes their work", async () => {
		let { auth, choose, send, box, channel, runtime, skew } = await chosen();
		await choose("member", box.id);
		let run = async () => {
			let id = crypto.randomUUID();
			let created = await send(`/api/documents/${channel.id}/experiments`, {
				login: "member",
				body: { id, brief: "Measure startup" },
			});
			expect(created.status).toBe(200);
			let started = await send(`/api/documents/${channel.id}/experiments/${id}/run`, {
				login: "member",
				body: {},
			});
			return { id, started };
		};
		// Online: the run is the chooser's, on the teammate's machine.
		let first = await run();
		expect(first.started.status).toBe(200);
		let stored = await runtime.service.store.get(first.id);
		expect(stored).toMatchObject({ connectionId: box.connectionId, requester: "U_member" });
		expect(stored?.input?.authorizer).toBe("U_member");
		// Offline: the machine's own words, never another machine.
		await box.disconnect();
		let offline = await run();
		expect(offline.started.status).toBe(409);
		expect(await offline.started.json()).toEqual({
			error: "machine-offline",
			message: offlineMessage("build-box"),
		});
		expect((await runtime.service.store.get(offline.id))?.connectionId).toBeUndefined();
		// Back online, but its owner can no longer push to the repository.
		await box.reconnect();
		let github = auth.github;
		let asked = github.repositoryAccess;
		github.repositoryAccess = async (token, owner, name) =>
			token.startsWith("guest-machine") ? undefined : asked(token, owner, name);
		skew.ms = 11 * 60_000;
		let unavailable = await run();
		expect(unavailable.started.status).toBe(409);
		expect(await unavailable.started.json()).toEqual({
			error: "machine-unavailable",
			message: unavailableMessage("build-box"),
		});
		expect((await runtime.service.store.get(unavailable.id))?.connectionId).toBeUndefined();
	});

	it("offers a teammate's investigation as a guest launch, and nothing once its machine drains", async () => {
		let { machine, choose, send, channel } = await dispatchServer({ app: teamApp().app });
		let headers: Record<string, string> = {};
		let box = await machine("guest", "U_guest", "build-box", { bare: true, shared: true, headers });
		await choose("member", box.id);
		let run = async () => {
			let id = crypto.randomUUID();
			await send(`/api/documents/${channel.id}/experiments`, {
				login: "member",
				body: { id, brief: "Measure startup" },
			});
			let started = await send(`/api/documents/${channel.id}/experiments/${id}/run`, {
				login: "member",
				body: {},
			});
			expect(started.status).toBe(200);
			return id;
		};
		let first = await run();
		expect(await box.call("wait_for_work")).toMatchObject({ id: first, kind: "experiment" });
		// member's, not the machine owner's: its connector runs it apart from the owner's.
		expect(await box.call("claim_experiment", { id: first })).toMatchObject({ guest: true });
		let cancelled = await send(`/api/documents/${channel.id}/experiments/${first}/cancel`, {
			login: "member",
			body: {},
		});
		expect(cancelled.status).toBe(200);
		let second = await run();
		// Its connector starts draining after that one was queued: it is neither offered nor claimed.
		headers[CONNECTOR_DRAINING_HEADER] = "1";
		expect(await box.call("wait_for_work")).toMatchObject({ waiting: true });
		expect(await box.call("claim_experiment", { id: second }))
			.toEqual({ error: "workspace-busy: workspace-busy" });
	});

	it("offers teammates' investigations in turn: whoever started one longest ago goes first", async () => {
		let { machine, choose, send, channel } = await dispatchServer({ app: teamApp().app });
		let box = await machine("guest", "U_guest", "build-box", { bare: true, shared: true });
		await choose("member", box.id);
		await choose("rival", box.id);
		let queue = async (login: string) => {
			let id = crypto.randomUUID();
			await send(`/api/documents/${channel.id}/experiments`, {
				login,
				body: { id, brief: "Measure startup" },
			});
			let started = await send(`/api/documents/${channel.id}/experiments/${id}/run`, {
				login,
				body: {},
			});
			expect(started.status).toBe(200);
			return id;
		};
		let first = await queue("member");
		expect(await box.call("wait_for_work")).toMatchObject({ id: first, kind: "experiment" });
		expect(await box.call("claim_experiment", { id: first })).toMatchObject({ guest: true });
		await send(`/api/documents/${channel.id}/experiments/${first}/cancel`, {
			login: "member",
			body: {},
		});
		// member asked first, but their turn was taken by the claim: rival's goes next.
		let again = await queue("member");
		let rivals = await queue("rival");
		expect(await box.call("wait_for_work")).toMatchObject({ id: rivals, kind: "experiment" });
		expect(await box.call("claim_experiment", { id: rivals })).toMatchObject({ guest: true });
		await send(`/api/documents/${channel.id}/experiments/${rivals}/cancel`, {
			login: "rival",
			body: {},
		});
		expect(await box.call("wait_for_work")).toMatchObject({ id: again, kind: "experiment" });
	});

	it("starts nothing of its owner's on a machine that drains, and says so", async () => {
		let { machine, choose, send, channel } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop", {
			headers: { [CONNECTOR_DRAINING_HEADER]: "1" },
		});
		let id = crypto.randomUUID();
		await send(`/api/documents/${channel.id}/experiments`, {
			login: "member",
			body: { id, brief: "Measure startup" },
		});
		let run = () =>
			send(`/api/documents/${channel.id}/experiments/${id}/run`, { login: "member", body: {} });
		// On Default machine, and with the machine chosen, alike.
		for (let chosen of [false, true]) {
			if (chosen) {
				let picked = await choose("member", laptop.id);
				expect(picked.planner).toEqual({ state: "none", login: null, machine: null });
			}
			let refused = await run();
			expect(refused.status).toBe(409);
			expect(await refused.json()).toEqual({
				error: "machine-unavailable",
				message: guestsRefusedMessage("laptop", true),
			});
		}
		expect(await laptop.poll([])).toEqual({ waiting: true });
	});

	it("runs no teammate's work on a shared machine whose chopin can't run it apart from its owner's, or that drains", async () => {
		let dispatch = await dispatchServer();
		let { machine, choose, send, channel, runtime, listing } = dispatch;
		let run = async () => {
			let id = crypto.randomUUID();
			await send(`/api/documents/${channel.id}/experiments`, {
				login: "member",
				body: { id, brief: "Measure startup" },
			});
			let started = await send(`/api/documents/${channel.id}/experiments/${id}/run`, {
				login: "member",
				body: {},
			});
			return { id, started };
		};
		// Its chopin is from before guest launches: it would hand the teammate the owner's checkout.
		let older = await machine("rival", "U_rival", "build-box", {
			bare: true,
			shared: true,
			headers: { [CONNECTOR_GUESTS_HEADER]: "0" },
		});
		// Its owner is told teammates' work won't run there until they update it.
		expect((await listing("rival")).find(value => value.id === older.id)?.guestsUpdate).toBe(true);
		let picked = await choose("member", older.id);
		expect(picked.choice).toBe(older.id);
		expect(picked.planner).toEqual({ state: "none", login: null, machine: null });
		expect(await older.poll([])).toEqual({ waiting: true });
		let refused = await run();
		expect(refused.started.status).toBe(409);
		expect(await refused.started.json()).toEqual({
			error: "machine-unavailable",
			message: guestsRefusedMessage("build-box", false),
		});
		expect((await runtime.service.store.get(refused.id))?.connectionId).toBeUndefined();
		// A current chopin that is draining takes nothing new either.
		let draining = await machine("guest", "U_guest", "drain-box", {
			bare: true,
			shared: true,
			headers: { [CONNECTOR_DRAINING_HEADER]: "1" },
		});
		expect((await choose("member", draining.id)).planner)
			.toEqual({ state: "none", login: null, machine: null });
		expect(await draining.poll([])).toEqual({ waiting: true });
		expect(await (await run()).started.json()).toEqual({
			error: "machine-unavailable",
			message: guestsRefusedMessage("drain-box", true),
		});
	});

	it("runs one of a teammate's Planners at a time where the server caps them, and the next once that one leaves", async () => {
		let { machine, choose, send, storage, channel, url, runtime, announced, listing } =
			await dispatchServer({ caps: { planners: 1, runs: 2 } });
		let box = await machine("rival", "U_rival", "build-box", { bare: true, shared: true });
		let second = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: channel.repositoryId,
			repositoryOwner: channel.repositoryOwner,
			repositoryName: channel.repositoryName,
			title: "Second document",
			createdBy: "U_member",
			now: new Date(),
		});
		await choose("member", box.id);
		let chosen = await send(`/api/documents/${second.id}/machine`, {
			login: "member",
			body: { machine: box.id },
		});
		expect(chosen.status).toBe(200);
		// member may run one Planner at a time on a machine that isn't theirs.
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		// The second's people are told it waits its turn there, first of member's, not that it starts.
		expect(await runtime.plannerStarting(second.id)).toEqual({
			login: "rival",
			machineId: box.id,
			waiting: 1,
		});
		expect(announced).toContain(second.id);
		// Its owner sees the one it was asked to start, before it attaches, as member's.
		let listed = (await listing("rival")).find(value => value.id === box.id);
		expect(listed?.work).toEqual([{
			kind: "planner",
			id: channel.id,
			login: "member",
			document: { id: channel.id, title: expect.any(String), url: expect.any(String) },
		}]);
		// The first goes back to Default machine, which places it nowhere: the second starts.
		await choose("member", null);
		let next = await box.poll([channel.id]);
		expect(next.planners).toEqual([{ id: second.id, url }]);
		expect(await runtime.plannerStarting(second.id)).toEqual({ login: "rival", machineId: box.id });
	});

	it("takes the choice back when its owner stops sharing the machine, and stops its Planner", async () => {
		let dispatch = await dispatchServer();
		let { machine, choose, choice, share, channel, url } = dispatch;
		let box = await machine("rival", "U_rival", "build-box", { bare: true, shared: true });
		await choose("member", box.id);
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });

		expect(await share("rival", box.id, false)).toBe(200);
		// The teammate's choice goes with the sharing, so their own work is never held for it.
		expect((await choice("member")).choice).toBeNull();
		expect(await box.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: expect.stringContaining("stopped sharing build-box") },
		});
	});

	it("keeps a teammate's Planner through its reply when sharing stops, then stops it", async () => {
		let dispatch = await dispatchServer();
		let { machine, choose, share, channel, server, url } = dispatch;
		let box = await machine("rival", "U_rival", "build-box", { bare: true, shared: true });
		await choose("member", box.id);
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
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
		let turn = session.doPromptTurn({
			prompt: "outline the plan",
			skills: [],
			tools: [],
			emit: () => {},
		});
		let { turn: id } = await link.next("turn");
		await turn;
		let stillRuns = async () => {
			await dispatch.runtime.sweep();
			return "waiting" in await box.poll([channel.id]);
		};
		expect(await share("rival", box.id, false)).toBe(200);
		expect(await stillRuns()).toBe(true);
		link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
		await Bun.sleep(50);
		expect(await stillRuns()).toBe(false);
		expect(await link.next("refused")).toMatchObject({ code: "access-revoked" });
	});

	/**
	 * member created the document and runs Default machine's Planners on their desk; nobody has it
	 * open. rival's shared build-box is the machine member chooses for it.
	 */
	async function chosenByCreator(connector: { plannerCommand?: boolean } = {}) {
		let dispatch = await dispatchServer();
		let box = await dispatch.machine("rival", "U_rival", "build-box", {
			bare: true,
			shared: true,
			...connector,
		});
		let desk = await dispatch.machine("member", "U_member", "desk");
		return { ...dispatch, box, desk };
	}

	it("starts nothing on Default machine for a document whose Planner it never ran, when sharing stops", async () => {
		let { choose, choice, share, box, desk } = await chosenByCreator({ plannerCommand: false });
		// A choice for the person's builds only: the machine runs no Planners, and nobody opened it.
		await choose("member", box.id);
		expect(await desk.poll([], 200)).toEqual({ waiting: true });

		expect(await share("rival", box.id, false)).toBe(200);
		expect((await choice("member")).choice).toBeNull();
		expect(await desk.poll([], 200)).toEqual({ waiting: true });
		expect((await choice("member")).planner).toEqual({ state: "none", login: null, machine: null });
	});

	it("hands the document to Default machine when sharing stops, if the machine ran its Planner or was about to", async () => {
		let { choose, share, box, desk, channel, url } = await chosenByCreator();
		await choose("member", box.id);
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await desk.poll([], 200)).toEqual({ waiting: true });

		expect(await share("rival", box.id, false)).toBe(200);
		expect(await desk.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await box.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: expect.stringContaining("stopped sharing build-box") },
		});

		// Chosen and able to run it, but its connector had not asked yet: the same.
		let other = await chosenByCreator();
		await other.choose("member", other.box.id);
		expect(await other.share("rival", other.box.id, false)).toBe(200);
		expect(await other.desk.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: other.channel.id, url }],
		});
	});

	it("hands a document someone has open to Default machine when sharing stops, whatever the machine ran", async () => {
		let { choose, share, visit, box, desk, channel, url } = await chosenByCreator({
			plannerCommand: false,
		});
		await visit();
		// The creator's own choice keeps the document off Default machine while it stands.
		await choose("member", box.id);
		expect(await desk.poll([], 200)).toEqual({ waiting: true });

		// The desk's connector is already waiting for work when sharing stops, and is told at once.
		let waiting = desk.poll([], 5_000);
		await Bun.sleep(50);
		expect(await share("rival", box.id, false)).toBe(200);
		expect(await waiting).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
	});
});

describe("an editor's choice of a teammate's shared machine, on a document on Default machine", () => {
	/**
	 * member created the document and their laptop runs its Planner on Default machine; guest's shared
	 * build-box is the machine rival, who can edit it, chooses.
	 */
	async function contested(connector: { plannerCommand?: boolean } = {}) {
		let dispatch = await dispatchServer();
		let box = await dispatch.machine("guest", "U_guest", "build-box", {
			bare: true,
			shared: true,
			...connector,
		});
		let laptop = await dispatch.machine("member", "U_member", "laptop");
		await dispatch.visit();
		return { ...dispatch, box, laptop };
	}
	/** Wait until nobody holds the document's Planner, as after its backend detached. */
	async function released(
		server: { attachments: { holder(id: string): string | undefined } },
		id: string,
	) {
		for (let deadline = Date.now() + 4_000; server.attachments.holder(id);) {
			expect(Date.now()).toBeLessThan(deadline);
			await Bun.sleep(50);
		}
	}

	it("takes the Planner from an attached Default machine, which stops, and asks only the chosen machine", async () => {
		let { choose, choice, visit, box, laptop, channel, server, url } = await contested();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let mine = await laptop.backend();
		await mine.next("attached");
		expect(server.attachments.holding(channel.id)?.machineId).toBe(laptop.id);

		let picked = await choose("rival", box.id);
		expect(picked.planner).toEqual({ state: "starting", login: "guest", machine: box.id });
		expect(await mine.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(await laptop.poll([channel.id])).toEqual({
			kind: "planners",
			planners: [],
			stopped: { [channel.id]: expect.stringContaining("rival chose another machine") },
		});
		// Only the chosen machine is asked, and the document staying in use does not ask the other.
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		await visit();
		expect(await laptop.poll([], 200)).toEqual({ waiting: true });
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: "guest", machine: box.id });
		let theirs = await box.backend();
		await theirs.next("attached");
		expect(server.attachments.holder(channel.id)).toBe("rival");
		expect((await choice("rival")).choice).toBe(box.id);
	});

	it("takes it from a Default machine that was asked but has not attached, and withdraws its credential", async () => {
		let { choose, box, laptop, channel, server, url } = await contested();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let credential = await laptop.credential();

		await choose("rival", box.id);
		expect(await laptop.poll([channel.id])).toMatchObject({ kind: "planners", planners: [] });
		expect(await upgrade(server.url, credential)).toBe(401);
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
	});

	it("asks only the chosen machine for a Default machine that would have attached", async () => {
		let { choose, box, laptop, channel, url } = await contested();
		// The laptop's connector has not polled yet; the choice comes first.
		await choose("rival", box.id);
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await laptop.poll([], 200)).toEqual({ waiting: true });
	});

	it("goes back to Default machine when the choice is cleared", async () => {
		let { choose, choice, box, laptop, channel, url } = await contested();
		await choose("rival", box.id);
		expect(await laptop.poll([], 200)).toEqual({ waiting: true });
		let cleared = await choose("rival", null);
		expect(cleared.choice).toBeNull();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: null, machine: laptop.id });
	});

	it("never takes it from a machine the creator chose", async () => {
		let { choose, choice, box, laptop, channel, server } = await contested();
		await choose("member", laptop.id);
		let mine = await laptop.backend();
		await mine.next("attached");
		expect((await choose("rival", box.id)).planner)
			.toEqual({ state: "held", login: "member", machine: null });
		expect(await box.poll([], 200)).toEqual({ waiting: true });
		expect(server.attachments.holder(channel.id)).toBe("member");
		expect((await choice("member")).planner)
			.toEqual({ state: "attached", login: "member", machine: laptop.id });
	});

	it("tells another person, and no one else, that the creator's choice decides where it runs", async () => {
		let { choose, choice, box, laptop } = await contested();
		// The creator, member, has chosen nothing: rival's choice of build-box can place it.
		await choose("rival", box.id);
		expect((await choice("rival")).creatorDecides).toBeUndefined();
		// The creator chooses a machine, which decides: rival's choice goes with the Planner it placed.
		await choose("member", laptop.id);
		expect((await choice("rival")).choice).toBeNull();
		// Rival chooses again: it is stored for their own builds and runs, and they are told that.
		await choose("rival", box.id);
		let told = await choice("rival");
		expect(told.choice).toBe(box.id);
		expect(told.creatorDecides).toBe(true);
		// The creator is not told it of themselves.
		expect((await choice("member")).creatorDecides).toBeUndefined();
		// The creator goes back to Default machine, and it is rival's choice again.
		await choose("member", null);
		expect((await choice("rival")).creatorDecides).toBeUndefined();
	});

	it("keeps an attached Default machine Planner when the chosen machine runs no Planners", async () => {
		let { choose, choice, box, laptop, channel, server, url } = await contested({
			plannerCommand: false,
		});
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let mine = await laptop.backend();
		await mine.next("attached");

		// A builds-only machine cannot run the Planner, so choosing it stops nothing.
		let picked = await choose("rival", box.id);
		expect(picked.choice).toBe(box.id);
		expect(picked.planner).toEqual({ state: "held", login: "member", machine: null });
		expect(server.attachments.holding(channel.id)).toMatchObject({
			machineId: laptop.id,
			attached: true,
		});
		expect(await laptop.poll([channel.id], 200)).toEqual({ waiting: true });
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect(await box.poll([], 200)).toEqual({ waiting: true });
		expect((await choice("member")).planner)
			.toEqual({ state: "attached", login: "member", machine: laptop.id });
		// The editor's choice stands for their own builds and runs.
		expect((await choice("rival")).choice).toBe(box.id);
	});

	it("never interrupts a Default machine Planner mid-reply for a choice that cannot take over", async () => {
		let { choose, box, laptop, channel, server, url } = await contested({ plannerCommand: false });
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let link = await laptop.backend();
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
		let turn = session.doPromptTurn({
			prompt: "outline the plan",
			skills: [],
			tools: [],
			emit: () => {},
		});
		let { turn: id } = await link.next("turn");
		await turn;
		expect(server.attachments.busy(channel.id)).toBe(true);

		await choose("rival", box.id);
		expect(server.attachments.busy(channel.id)).toBe(true);
		expect(server.attachments.holding(channel.id)).toMatchObject({
			machineId: laptop.id,
			attached: true,
		});
		expect(await laptop.poll([channel.id], 200)).toEqual({ waiting: true });
		// The reply ends as it would have, and the Planner is still its.
		link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
		await Bun.sleep(50);
		expect(server.attachments.busy(channel.id)).toBe(false);
		expect(server.attachments.attached(channel.id)).toBe(true);
	});

	it("keeps an attached Default machine Planner when the chosen machine is offline, and the machine takes it once it is back and the Planner is no longer attached", async () => {
		let { choose, choice, box, laptop, channel, server, url } = await contested();
		await box.disconnect();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let mine = await laptop.backend();
		await mine.next("attached");

		let picked = await choose("rival", box.id);
		expect(picked.choice).toBe(box.id);
		expect(picked.planner).toEqual({ state: "held", login: "member", machine: null });
		expect(server.attachments.holding(channel.id)).toMatchObject({
			machineId: laptop.id,
			attached: true,
		});
		expect(await laptop.poll([channel.id], 200)).toEqual({ waiting: true });

		// It comes back and can run the Planner, but never interrupts the one attached.
		await box.reconnect();
		expect(await box.poll([], 200)).toEqual({ waiting: true });
		expect(await laptop.poll([channel.id], 200)).toEqual({ waiting: true });
		expect(server.attachments.attached(channel.id)).toBe(true);

		// Once that Planner ends, the machine the editor chose runs it and Default machine is not asked.
		mine.send({ type: "detach" });
		await released(server, channel.id);
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await laptop.poll([], 200)).toEqual({ waiting: true });
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: "guest", machine: box.id });
	});

	it("keeps a Default machine Planner that was only asked when the chosen machine is offline", async () => {
		let { choose, choice, box, laptop, channel, server, url } = await contested();
		await box.disconnect();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		let credential = await laptop.credential();
		expect((await choose("rival", box.id)).choice).toBe(box.id);
		expect(await laptop.poll([channel.id], 200)).toEqual({ waiting: true });
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: null, machine: laptop.id });
		// Its backend can still attach with the credential it was given.
		expect(await upgrade(server.url, credential)).toBe(101);
	});

	it("asks only the chosen machine after a restart, and Default machine again once it can't run the Planner", async () => {
		let dispatch = await contested();
		let { choose, choice, box, laptop, channel, url } = dispatch;
		await choose("rival", box.id);
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });

		// The deploy forgets what Default machine gave the document, but the editor's choice is stored.
		await dispatch.restart();
		await laptop.reconnect();
		await box.reconnect();
		await dispatch.visit();
		expect(await laptop.poll([], 200)).toEqual({ waiting: true });
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect((await choice("rival")).choice).toBe(box.id);
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: "guest", machine: box.id });

		// The chosen machine goes away: the document is not left without a Planner.
		await box.disconnect();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect((await choice("member")).planner)
			.toEqual({ state: "starting", login: null, machine: laptop.id });
		// And back to the chosen machine when it returns.
		await box.reconnect();
		await dispatch.visit();
		expect(await laptop.poll([channel.id])).toEqual({ kind: "planners", planners: [] });
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
	});

	it("never asks both machines after a restart, whichever one connects first", async () => {
		let dispatch = await contested();
		let { choose, box, laptop, channel, url } = dispatch;
		await choose("rival", box.id);
		await dispatch.restart();
		// Default machine's machine is back first and is asked, as nothing yet says otherwise.
		await laptop.reconnect();
		await dispatch.visit();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		// Then the chosen machine, which can run it: Default machine's is no longer asked.
		await box.reconnect();
		expect(await box.poll([])).toEqual({ kind: "planners", planners: [{ id: channel.id, url }] });
		expect(await laptop.poll([channel.id])).toEqual({ kind: "planners", planners: [] });
		expect(await laptop.poll([], 200)).toEqual({ waiting: true });
	});

	it("keeps the creator's own choice ahead of the editor's after a restart", async () => {
		let dispatch = await contested();
		let { choose, choice, box, laptop, channel, url } = dispatch;
		await choose("member", laptop.id);
		await choose("rival", box.id);
		await dispatch.restart();
		await laptop.reconnect();
		await box.reconnect();
		await dispatch.visit();
		expect(await box.poll([], 200)).toEqual({ waiting: true });
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
		expect((await choice("rival")).choice).toBe(box.id);
	});

	it("lets the creator take it back with Default machine from a choice no machine was asked for yet", async () => {
		let { choose, choice, box, laptop, channel, url } = await contested();
		// The chosen machine can run it, but its connector has not polled yet.
		await choose("rival", box.id);
		let back = await choose("member", null);
		expect(back.planner).toEqual({ state: "starting", login: null, machine: laptop.id });
		expect((await choice("rival")).choice).toBeNull();
		expect(await box.poll([], 200)).toEqual({ waiting: true });
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
	});

	it("lets the creator's own machine, or Default machine, take it back from the editor's choice", async () => {
		let { choose, choice, box, laptop, channel, server, url } = await contested();
		let take = async () => {
			await choose("rival", box.id);
			expect(await box.poll([])).toMatchObject({ kind: "planners" });
			let theirs = await box.backend();
			await theirs.next("attached");
			return theirs;
		};
		let theirs = await take();
		// The creator's own machine.
		let own = await choose("member", laptop.id);
		expect(own.planner).toEqual({ state: "starting", login: null, machine: laptop.id });
		expect(await theirs.next("refused")).toMatchObject({ code: "access-revoked" });
		expect((await choice("rival")).choice).toBeNull();
		let mine = await laptop.backend();
		await mine.next("attached");
		expect(server.attachments.holder(channel.id)).toBe("member");

		// And again, with Default machine, once the editor chooses it anew.
		mine.send({ type: "detach" });
		for (let deadline = Date.now() + 4_000; server.attachments.holder(channel.id);) {
			expect(Date.now()).toBeLessThan(deadline);
			await Bun.sleep(50);
		}
		await choose("member", null);
		theirs = await take();
		let back = await choose("member", null);
		expect(back.planner).toEqual({ state: "starting", login: null, machine: laptop.id });
		expect(await theirs.next("refused")).toMatchObject({ code: "access-revoked" });
		expect((await choice("rival")).choice).toBeNull();
		expect(await laptop.poll([])).toEqual({
			kind: "planners",
			planners: [{ id: channel.id, url }],
		});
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
		let { machine, choose, runtime, channel, visit } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		await choose("member", laptop.id);
		expect((await laptop.poll([])).kind).toBe("planners");
		await visit();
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
		let { machine, choose, runtime, channel, visit, url } = await dispatchServer();
		let laptop = await machine("member", "U_member", "laptop");
		let desk = await machine("member", "U_member", "desk");
		await choose("member", laptop.id);
		expect((await laptop.poll([])).kind).toBe("planners");
		await visit();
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
	it("every document create_document makes with an instruction in one turn is asked of its creator's machine at once, and each one's backend attaches", async () => {
		let dispatch = await dispatchServer();
		let { machine, favor, storage, runtime, channel: source } = dispatch;
		let desk = await machine("member", "U_member", "desk", { bare: true });
		await favor("member", desk.id);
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
