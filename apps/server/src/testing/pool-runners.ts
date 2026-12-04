import { expect } from "bun:test";
import { AGENT_VERSION } from "@chopin/agent-link";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_DRAINING_HEADER,
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_VERSION_HEADER,
	POOL_CHOICE,
} from "@chopin/protocol/connector";
import { linkAuth, linkServer, rawLink } from "./agent-link";
import { Router } from "../http/router";
import { Machines } from "../auth/machines";
import { MachinePlanners } from "../harness/remote/machine-planners";
import { CONNECTOR_PROTOCOLS, registerExperimentRoutes } from "../experiments/routes";
import { MICROVMS } from "./microvms";
import { testLease } from "../storage/contract-support";
import { storedMachineMay } from "./machine-may";
import type { GitHubApp } from "../github/app";
import type { PlannerTurnId, TurnStart } from "../harness/remote/link";

function fakeApp(): GitHubApp {
	let n = 0;
	return {
		installation: async (owner, name) =>
			`${owner}/${name}` === "octo-org/score"
				? {
					id: "7",
					suspended: false,
					permissions: { contents: "write", pull_requests: "write", metadata: "read" },
				}
				: undefined,
		token: async (_i, _n, permissions) => ({
			token: `ghs_${++n}`,
			expiresAt: Date.now() + 3_600_000,
			permissions,
		}),
		revoke: async () => {},
		account: async (_t, login) => ({ login, id: 1, nodeId: `U_${login}` }),
		canPush: async () => true,
		repositoryFor: async (_t, owner, name) => ({
			id: "R_score",
			owner,
			name,
			fullName: `${owner}/${name}`,
			private: true,
			url: `https://github.test/${owner}/${name}`,
			defaultBranch: "main",
			permissions: { pull: true, push: true, admin: false },
		}),
		memberOf: async () => undefined,
	};
}

/**
 * A connector tool's answer, less the limits its pool machine's agents run under, which every
 * answer to a pool machine carries (its own tests say what they are).
 */
function answered(text: string) {
	let { resources: _resources, ...answer } = JSON.parse(text);
	return answer;
}

/**
 * A server with the pool's routes over a fake clock, a link server and memory storage whose spend
 * and Planner withdrawal can be made to fail: pool and personal machines pair, connect and poll as
 * connectors do, and the process can be replaced mid-run (`restart`), as a deploy's hand-over or a
 * crash.
 */
export async function poolServer(opts: {
	failWithdrawn?: () => boolean;
	failSpend?: () => boolean;
	/** Storage refuses the drain mark's write (a drain or an undrain). */
	failDrainWrite?: () => boolean;
	/** The lost-launch hand-back (a build's requeue) fails. */
	failLostPool?: () => boolean;
	onMachineEndedRepo?: (id: string) => void;
	onMachineEndedAi?: (id: string) => void;
} = {}) {
	let linked = await linkAuth();
	let { auth, storage, sessions, cookies, channel } = linked;
	let origSpend = storage.machines.spend.bind(storage.machines);
	storage.machines.spend = async (id, at) => {
		if (opts.failSpend?.()) throw new Error("DB spend timeout");
		return origSpend(id, at);
	};
	let origDrain = storage.machines.drain.bind(storage.machines);
	storage.machines.drain = (async (...args: unknown[]) => {
		if (opts.failDrainWrite?.()) throw new Error("DB drain timeout");
		return (origDrain as (...a: unknown[]) => unknown)(...args);
	}) as never;
	let lease = await testLease(storage);
	// A deployment with a pool: something scales it , so a Planner asked for
	// waits in line even before any of its VMs is paired. HARNESS_NO_SCALER=1 leaves it out.
	if (!process.env.HARNESS_NO_SCALER) {
		await storage.pool.createScalerToken({
			id: "scaler",
			digest: new Uint8Array(32).fill(9),
			name: "scaler",
			createdBy: "U_member",
			createdAt: new Date(),
		});
	}
	let nowMs = Date.now();
	let clock = () => new Date(nowMs);
	let notices: Array<[string, string]> = [];
	let runnerEvents: string[] = [];
	let builds = new Map<string, { state: string; connectionId: string }>();
	let app = fakeApp();

	let machines!: Machines;
	let planners!: MachinePlanners;
	let server!: ReturnType<typeof linkServer>;
	let router!: Router;
	let runtime!: ReturnType<typeof registerExperimentRoutes>;
	let cleanups: Array<() => unknown> = [];

	let start = () => {
		machines = new Machines(storage, clock, {
			key: new Uint8Array(32).fill(7),
			origin: auth.config.origin,
			clientId: "client",
			authorize: async () => true,
			lease: () => lease,
		});
		planners = new MachinePlanners({
			machines,
			sessions,
			storage,
			machineMay: storedMachineMay(storage.machines),
			github: auth.github,
			config: auth.config,
		});
		server = linkServer(auth, 300, undefined, 300, undefined, planners, {
			// As main.ts wires them: a turn held on a runner that closes, and whether a turn is saved,
			// stored with its runner.
			turnHeld: async (id: string, start: TurnStart) => await runtime.runnerTurnStart(id, start),
			flushed: (id: string, turn: PlannerTurnId, flushed: boolean) =>
				void runtime.runnerFlushed(id, turn, flushed),
			jobFlushed: (id: string, session: string, turn: string, flushed: boolean) =>
				void runtime.runnerJobFlushed(id, session, turn, flushed),
			saving: (id: string, machineId: string) => runtime.runnerSaving(id, machineId),
			// As the server's own: a hold is written at a hand-over and rebuilt by the next process.
			options: {
				store: {
					put: (hold: never) => storage.plannerHolds.put(lease, hold),
					delete: async (channelId: string) => {
						await storage.plannerHolds.delete(lease, channelId);
					},
				},
			},
		} as never);
		cleanups.push(server.stop);
		router = new Router();
		runtime = registerExperimentRoutes(
			router,
			{
				...auth,
				clock,
				machines,
				pairings: {},
				config: { ...auth.config, operators: new Set(["member"]) },
			} as never,
			{
				lease: () => lease,
				context: async () => ({ source: "# Context", revision: 0 }),
				changed: () => {},
				app,
				planners,
				attachments: () => server.attachments,
				plannerNotice: (id, text) => notices.push([id, text]),
				runnerChanged: id => runnerEvents.push(id),
				ai: () =>
					({
						endOwnedBy: async () => 0,
						machineEnded: async (id: string) => {
							opts.onMachineEndedAi?.(id);
						},
					}) as never,
				repositoryStores: {
					withdrawn: async () => {
						if (opts.failWithdrawn?.()) throw new Error("DB down");
					},
					endSlot: async () => {},
					machineEnded: async (id: string) => {
						opts.onMachineEndedRepo?.(id);
					},
				} as never,
				implementations: () =>
					({
						going: async () => [],
						place: async () => {},
						connected: async () => {},
						disconnected: async () => {},
						poll: async () => ({ offers: [], busy: false }),
						busy: async () => false,
						document: () => undefined,
						call: async () => ({}),
						refused: async () => {},
						sweep: async () => {},
						revoked: async () => {},
						placePool: async (_doc: string, id: string, conn: { id: string }) => {
							let b = builds.get(id);
							if (!b || b.state !== "queued" || b.connectionId !== POOL_CHOICE) return false;
							b.connectionId = conn.id;
							(b as any).machineId = (conn as any).machineId;
							return true;
						},
						// (Only a build still on: one that ended, or ended as its machine was lost, is no longer.)
						poolBuild: async (_doc: string, id: string) => {
							let b = builds.get(id);
							return b && (b.state === "queued" || b.state === "running") ? b : undefined;
						},
						lostPool: async (_doc: string, id: string) => {
							if (opts.failLostPool?.()) throw new Error("DB lost-pool timeout");
							let b = builds.get(id);
							// One that had started ends as its machine lost (reported); one claimed goes back in line.
							if (b?.state === "running") {
								b.state = "lost";
								return undefined;
							}
							if (!b || b.state !== "queued") return undefined;
							b.connectionId = POOL_CHOICE;
							return "requeued";
						},
					}) as never,
			},
		);
	};
	start();

	let req = async (
		method: string,
		path: string,
		o: {
			body?: unknown;
			token?: string;
			login?: string;
			headers?: Record<string, string>;
			signal?: AbortSignal;
		} = {},
	) => {
		let headers: Record<string, string> = {
			origin: auth.config.origin,
			[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
			[CONNECTOR_VERSION_HEADER]: "dev",
			...MICROVMS,
			...o.headers,
		};
		if (o.token) headers.authorization = `Bearer ${o.token}`;
		if (o.login) headers.cookie = cookies.get(o.login)!;
		if (o.body !== undefined) headers["content-type"] = "application/json";
		return (await router.handle(
			new Request(`${auth.config.origin}${path}`, {
				method,
				headers,
				...(o.signal ? { signal: o.signal } : {}),
				...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
			}),
		))!;
	};

	/** A pool VM paired (its machine and token made) and not yet connected: `connect` opens its connection. */
	let pairPool = async (label: string, caps = "os:linux,arch:x64,size:8") => {
		let { machine, token } = await machines.pairPool(label);
		let draining = false;
		// As the pairing routes do: the capabilities it was made with are known from its pairing.
		await storage.machines.reportCapabilities(machine.id, caps.split(","));
		let base: Record<string, string> = {
			[CONNECTOR_GUESTS_HEADER]: "1",
			[CONNECTOR_PLANNER_COMMAND_HEADER]: "1",
			[CONNECTOR_CAPABILITIES_HEADER]: caps,
		};
		// Its connector says it drains (an update, a reimage) on every request while `draining`.
		let headersNow = () => draining ? { ...base, [CONNECTOR_DRAINING_HEADER]: "1" } : base;
		let open = async () => {
			let res = await req("POST", "/api/connector/connections", {
				token,
				body: { label, checkouts: [] },
				headers: headersNow(),
			});
			expect(res.status).toBe(200);
			return (await res.json()).token as string;
		};
		let conn: string | undefined;
		return {
			id: machine.id,
			token,
			get connected() {
				return conn !== undefined;
			},
			get draining() {
				return draining;
			},
			setDraining: (value: boolean) => {
				draining = value;
			},
			connect: async () => {
				conn = await open();
				return conn;
			},
			reconnect: async () => {
				conn = await open();
				return conn;
			},
			/** Its connector restarts (an update done): a new connection, and the old one ends, as its process did. */
			restartConnector: async () => {
				let old = conn;
				conn = await open();
				if (old) {
					await req("POST", "/connector/mcp", {
						token: old,
						headers: headersNow(),
						body: {
							jsonrpc: "2.0",
							id: 1,
							method: "tools/call",
							params: { name: "disconnect_workspace", arguments: {} },
						},
					});
				}
				return conn;
			},
			poll: async (plannersList: string[] = [], waitMs = 80) => {
				let res = await req("POST", "/connector/mcp", {
					token: conn,
					headers: headersNow(),
					body: {
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "wait_for_work", arguments: { planners: plannersList } },
					},
					signal: AbortSignal.timeout(waitMs),
				});
				return answered((await res.json()).result.content[0].text);
			},
			/** Its connector's work poll (`wait_for_work` with no Planners): the pool's line admits what it may take. */
			pollWork: async (waitMs = 80) => {
				let res = await req("POST", "/connector/mcp", {
					token: conn,
					headers: headersNow(),
					body: {
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "wait_for_work", arguments: {} },
					},
					signal: AbortSignal.timeout(waitMs),
				});
				return answered((await res.json()).result.content[0].text);
			},
			disconnect: async () => {
				await req("POST", "/connector/mcp", {
					token: conn,
					headers: headersNow(),
					body: {
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "disconnect_workspace", arguments: {} },
					},
				});
			},
			backend: async (features?: string, docId = channel.id) => {
				let answer = await req("POST", "/api/connector/planner", {
					token,
					body: { document: docId },
				});
				let cred = await answer.json();
				if (answer.status !== 200 || typeof cred.token !== "string") {
					throw new Error(
						`no Planner credential for ${label}: ${answer.status} ${JSON.stringify(cred)}`,
					);
				}
				let raw = await rawLink(server.url, cred.token, features);
				cleanups.push(() => raw.socket.close());
				raw.send({ type: "attach", version: AGENT_VERSION, document: docId });
				return raw;
			},
		};
	};

	let connectPool = async (label: string, caps = "os:linux,arch:x64,size:8") => {
		let vm = await pairPool(label, caps);
		await vm.connect();
		return vm;
	};

	let connectPersonal = async (label: string, caps = "os:linux,arch:x64") => {
		let accessToken = (await sessions.forUser("U_member"))!.access.token;
		let { machine, token } = await machines.pair({
			userId: "U_member",
			label,
			repositories: [],
			autoRun: false,
			grant: {
				accessToken,
				accessExpiresIn: 28_800,
				refreshToken: `ref-${label}`,
				refreshExpiresIn: 15_897_600,
			},
		});
		let headers = {
			[CONNECTOR_GUESTS_HEADER]: "1",
			[CONNECTOR_PLANNER_COMMAND_HEADER]: "1",
			[CONNECTOR_CAPABILITIES_HEADER]: caps,
		};
		let open = async () => {
			let res = await req("POST", "/api/connector/connections", {
				token,
				body: { label, checkouts: [] },
				headers,
			});
			expect(res.status).toBe(200);
			return (await res.json()).token as string;
		};
		let conn = await open();
		return {
			id: machine.id,
			token,
			reconnect: async () => {
				conn = await open();
				return conn;
			},
			poll: async (plannersList: string[] = [], waitMs = 80) => {
				let res = await req("POST", "/connector/mcp", {
					token: conn,
					headers,
					body: {
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "wait_for_work", arguments: { planners: plannersList } },
					},
					signal: AbortSignal.timeout(waitMs),
				});
				return answered((await res.json()).result.content[0].text);
			},
			credential: async (docId = channel.id) =>
				(await req("POST", "/api/connector/planner", { token, body: { document: docId } })).json(),
		};
	};

	return {
		auth,
		storage,
		lease,
		channel,
		builds,
		notices,
		runnerEvents,
		get server() {
			return server;
		},
		get runtime() {
			return runtime;
		},
		req,
		pairPool,
		connectPool,
		connectPersonal,
		/**
		 * The server's process is replaced. A hand-over (the default), as a deploy's: the old process
		 * freezes and writes its Planner holds, and the new one rebuilds them and asks again for the
		 * Planners their machines ran (main.ts). `crash`: the old process is gone, nothing is written.
		 */
		restart: async (how: "handover" | "crash" = "handover", slowReadsMs = 0) => {
			// DB latency at startup: the new process's first reads of the pool (`scaled`, `pool`) take `slowReadsMs`.
			if (slowReadsMs > 0) {
				let until = Date.now() + 4 * slowReadsMs;
				for (let [store, name] of [[storage.pool, "scaled"], [storage.machines, "pool"]] as const) {
					let orig = (store as any)[name].bind(store);
					(store as any)[name] = async (...args: unknown[]) => {
						if (Date.now() < until) await Bun.sleep(slowReadsMs);
						return orig(...args);
					};
				}
			}
			if (how === "handover") {
				let frozen = server.attachments.freeze(30_000);
				await server.attachments.persist(frozen);
			}
			start();
			let rows = await storage.plannerHolds.list();
			await server.attachments.restore(rows);
			for (let row of rows) if (row.machineId) await runtime.plannerUsed(row.channelId);
		},
		advance: (ms: number) => {
			nowMs += ms;
		},
		now: () => nowMs,
		cleanup: async () => {
			for (let fn of cleanups.splice(0).toReversed()) await fn();
		},
	};
}
