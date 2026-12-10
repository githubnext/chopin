import { expect } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { AGENT_VERSION } from "@chopin/agent-link";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_DRAINING_HEADER,
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_VERSION_HEADER,
	POOL_CHOICE,
	resourcesHeaders,
} from "@chopin/protocol/connector";
import { LINK_PERSISTENCE, linkAuth, linkServer, rawLink } from "./agent-link";
import { Router } from "../http/router";
import { Machines } from "../auth/machines";
import { Sessions } from "../auth/session";
import { MachinePlanners } from "../harness/remote/machine-planners";
import { CONNECTOR_PROTOCOLS, registerExperimentRoutes } from "../experiments/routes";
import { signer } from "../experiments/pool-signed";
import { MICROVMS } from "./microvms";
import { testLease } from "../storage/contract-support";
import { storedMachineMay } from "./machine-may";
import type { GitHubApp } from "../github/app";
import type { GitHubTokenGrant } from "../github/client";
import type { PlannerTurnId, TurnStart } from "../harness/remote/link";
import type { UnsavedThing } from "@chopin/protocol/reasons";
import type { ResourcesReport } from "@chopin/protocol/connector";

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
		writeToken: async (_i, _r, permissions) => ({
			token: `ghs_${++n}`,
			expiresAt: Date.now() + 3_600_000,
			permissions,
		}),
		repositoryNumber: async () => 4321,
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
	/** POOL_RUNNER_RELEASE_MINUTES, in milliseconds. */
	poolRunnerReleaseMs?: number;
	/** SNAPSHOT_IMAGES enabled, so Linux runners use their 5-minute fast-wake idle time. */
	snapshotImages?: boolean;
	/** What GitHub answers a browser login's refresh with. */
	refresh?: (refreshToken: string) => Promise<GitHubTokenGrant>;
} = {}) {
	// Browser logins kept as a hosted server keeps them, so a new process restores one only from
	// its browser's cookie (`restart`'s `logins`).
	let linked = await linkAuth(undefined, {
		persistent: true,
		...opts.refresh ? { refresh: opts.refresh } : {},
	});
	let { auth, storage, sessions, cookies, channel } = linked;
	let origSpend = storage.machines.spend.bind(storage.machines);
	storage.machines.spend = async (...args) => {
		if (opts.failSpend?.()) throw new Error("DB spend timeout");
		return origSpend(...args);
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
	// The time `advance` let pass, which moves the process's monotonic clock as well as its wall
	// clock; a step of the wall clock alone (`stepWall`, or `advance` back) lets no time pass.
	let passedMs = 0;
	let monotonic = () => globalThis.performance.now() + passedMs;
	let notices: Array<[string, string]> = [];
	let runnerEvents: string[] = [];
	/** The documents whose line a runner woke: a turn it held for a save word may run there now. */
	let resumed: string[] = [];
	let builds = new Map<string, { state: string; connectionId: string }>();
	let app = fakeApp();

	let machines!: Machines;
	let planners!: MachinePlanners;
	let server!: ReturnType<typeof linkServer>;
	let router!: Router;
	let runtime!: ReturnType<typeof registerExperimentRoutes>;
	let cleanups: Array<() => unknown> = [];

	let snapshotImages = opts.snapshotImages
		? {
			signing: signer(
				generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" })
					.toString(),
			),
			openssl: "openssl",
		}
		: undefined;
	let start = () => {
		let ownLease = lease;
		machines = new Machines(storage, clock, {
			key: new Uint8Array(32).fill(7),
			lease: () => ownLease,
		});
		planners = new MachinePlanners({
			machines,
			sessions,
			storage,
			lease: () => ownLease,
			machineMay: storedMachineMay(storage.machines),
			github: auth.github,
			config: auth.config,
		});
		server = linkServer(auth, 300, undefined, 300, undefined, planners, {
			// As main.ts wires them: a turn held on a runner that closes, and whether a turn is saved,
			// stored with its runner.
			turnHeld: async (id: string, start: TurnStart) => await runtime.runnerTurnStart(id, start),
			flushed: (id: string, turn: PlannerTurnId, flushed: boolean, omitted?: UnsavedThing[]) =>
				void runtime.runnerFlushed(id, turn, flushed, omitted),
			jobFlushed: (id: string, session: string, turn: string, flushed: boolean) =>
				void runtime.runnerJobFlushed(id, session, turn, flushed),
			saving: (id: string, machineId: string) => runtime.runnerSaving(id, machineId),
			// As the server's own: a hold is written at a hand-over and rebuilt by the next process.
			options: {
				store: {
					put: (hold: never) => storage.plannerHolds.put(ownLease, hold),
					delete: async (channelId: string) => {
						await storage.plannerHolds.delete(ownLease, channelId);
					},
				},
			},
		} as never);
		cleanups.push(server.stop);
		// Each process's routes reach only its own links, as two processes over one database do.
		let own = server;
		router = new Router();
		runtime = registerExperimentRoutes(
			router,
			{
				...auth,
				clock,
				machines,
				config: {
					...auth.config,
					operators: new Set(["member"]),
					...(snapshotImages ? { snapshotImages } : {}),
				},
			} as never,
			{
				lease: () => ownLease,
				monotonic,
				context: async () => ({ source: "# Context", revision: 0 }),
				changed: () => {},
				app,
				planners,
				attachments: () => own.attachments,
				plannerNotice: (id, text) => notices.push([id, text]),
				runnerChanged: id => runnerEvents.push(id),
				resumeTurns: id => resumed.push(id),
				...(opts.poolRunnerReleaseMs ? { poolRunnerReleaseMs: opts.poolRunnerReleaseMs } : {}),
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
					runEnded: async () => {},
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
							return b && ["queued", "starting", "running"].includes(b.state) ? b : undefined;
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
			/** Headers to send, where one given as undefined isn't sent. */
			headers?: Record<string, string | undefined>;
			signal?: AbortSignal;
		} = {},
	) => {
		let headers: Record<string, string> = {};
		for (
			let [name, value] of Object.entries({
				origin: auth.config.origin,
				[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
				[CONNECTOR_VERSION_HEADER]: "dev",
				...MICROVMS,
				...o.headers,
			})
		) {
			if (value !== undefined) headers[name] = value;
		}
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

	/**
	 * A pool VM paired (its machine and token made) and not yet connected: `connect` opens its
	 * connection. With `resources`, its connector reports them on every request, as one does.
	 */
	let pairPool = async (
		label: string,
		caps = "os:linux,arch:x64,size:8",
		resources?: ResourcesReport,
	) => {
		let { machine, token } = await machines.pairPool(label);
		let draining = false;
		let launchesApart = true;
		// As the pairing routes do: the capabilities it was made with are known from its pairing.
		await storage.machines.reportCapabilities(machine.id, caps.split(","));
		let base: Record<string, string> = {
			[CONNECTOR_GUESTS_HEADER]: "1",
			[CONNECTOR_PLANNER_COMMAND_HEADER]: "1",
			[CONNECTOR_CAPABILITIES_HEADER]: caps,
		};
		let reported = resources ? resourcesHeaders(resources) : {};
		// Its connector says it drains (an update, a reimage) on every request while `draining`, and
		// runs launches apart (the guests header) while `launchesApart`.
		let headersNow = () => ({
			...base,
			...launchesApart ? {} : { [CONNECTOR_GUESTS_HEADER]: undefined },
			...reported,
			...draining ? { [CONNECTOR_DRAINING_HEADER]: "1" } : {},
		});
		/** Its connector asks to open a connection, answered however Chopin answers. */
		let opening = () =>
			req("POST", "/api/connector/connections", {
				token,
				body: { label, checkouts: [] },
				headers: headersNow(),
			});
		let open = async () => {
			let res = await opening();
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
			/**
			 * Its connector says, on each connection it opens from now on, that it runs launches apart,
			 * or, with `false`, says nothing of it, as one whose sandbox no longer does after an update.
			 * Chopin reads it only as a connection opens.
			 */
			setLaunchesApart: (value: boolean) => {
				launchesApart = value;
			},
			/**
			 * Its connector reports `report` as its resources from its next request on, or none, as one
			 * from before machine resources.
			 */
			setResources: (report: ResourcesReport | undefined) => {
				reported = report ? resourcesHeaders(report) : {};
			},
			connect: async () => {
				conn = await open();
				return conn;
			},
			reconnect: async () => {
				conn = await open();
				return conn;
			},
			opening,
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
			/** Its connector's Planner poll, naming what it runs and, `held`, what stopped for good there. */
			poll: async (plannersList: string[] = [], waitMs = 80, held?: string[]) => {
				let res = await req("POST", "/connector/mcp", {
					token: conn,
					headers: headersNow(),
					body: {
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: {
							name: "wait_for_work",
							arguments: { planners: plannersList, ...held ? { held } : {} },
						},
					},
					signal: AbortSignal.timeout(waitMs),
				});
				return answered((await res.json()).result.content[0].text);
			},
			/**
			 * Its connector's work poll (`wait_for_work` with no Planners): the pool's line admits what
			 * it may take. On `on`, a connection it opened before, as a process that still holds it does.
			 */
			pollWork: async (waitMs = 80, on = conn) => {
				let res = await req("POST", "/connector/mcp", {
					token: on,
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
			/** Its VM is lost: its connection ends without its connector's goodbye, as one that expires. */
			lose: async () => {
				for (let connection of runtime.connections.machine(machine.id)) {
					await runtime.connections.revoke(connection.id);
				}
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

	let connectPool = async (
		label: string,
		caps = "os:linux,arch:x64,size:8",
		resources?: ResourcesReport,
	) => {
		let vm = await pairPool(label, caps, resources);
		await vm.connect();
		return vm;
	};

	return {
		auth,
		storage,
		get lease() {
			return lease;
		},
		channel,
		builds,
		notices,
		runnerEvents,
		resumed,
		get server() {
			return server;
		},
		get runtime() {
			return runtime;
		},
		req,
		pairPool,
		connectPool,
		/**
		 * The server's process is replaced. A hand-over (the default), as a deploy's: the old process
		 * freezes and writes its Planner holds, and the new one rebuilds them and asks again for the
		 * Planners their machines ran (main.ts). `crash`: the old process is gone, nothing is written.
		 */
		restart: async (
			how: "handover" | "crash" = "handover",
			slowReadsMs = 0,
			/**
			 * `restored`: as a real deploy, the new process holds only the logins storage keeps sealed,
			 * which it restores as it takes the writer lease (main.ts); `kept`: every login this
			 * process holds carries over.
			 */
			logins: "kept" | "restored" = "kept",
		) => {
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
			if (logins === "restored") {
				sessions = new Sessions(storage, false, () => new Date(Date.now() + linked.clock.skewMs), {
					persistence: LINK_PERSISTENCE,
					...opts.refresh ? { refresh: opts.refresh } : {},
					beforeRefresh: async (id, revision) => {
						for (let rotating of linked.rotations) await rotating(id, revision);
					},
					onRevoked: async id => {
						for (let revoked of linked.revocations) await revoked(id);
					},
				});
				auth.sessions = sessions;
				await sessions.restoreSealed();
			}
			expect(await storage.leases.release(lease)).toBe(true);
			lease = (await storage.leases.acquire(lease.name, crypto.randomUUID(), 60_000))!;
			start();
			let rows = await storage.plannerHolds.list();
			await server.attachments.restore(rows);
			for (let row of rows) if (row.machineId) await runtime.plannerSeen(row.channelId);
		},
		/**
		 * `login`'s browser calls Chopin: the process restores their login from its cookie, or, where
		 * they signed out, they sign in again.
		 */
		signIn: async (login: string) => {
			let cookie = cookies.get(login);
			let request = (value: string) =>
				new Request(`${auth.config.origin}/`, { headers: { cookie: value } });
			if (cookie && await sessions.authenticate(request(cookie))) return;
			let issued = await sessions.issue(`U_${login}`, {
				accessToken: `${login}-browser-login`,
				accessExpiresIn: 28_800,
				refreshToken: "refresh-token",
				refreshExpiresIn: 86_400,
			});
			cookies.set(login, issued.cookie.split(";")[0]!);
		},
		/** `login` signs out of Chopin in their browser. */
		signOut: (login: string) =>
			sessions.revoke(
				new Request(`${auth.config.origin}/`, { headers: { cookie: cookies.get(login)! } }),
			),
		/** Moves the browser logins' clock, so their GitHub tokens expire without the pool's moving. */
		logins: linked.clock,
		advance: (ms: number) => {
			nowMs += ms;
			if (ms > 0) passedMs += ms;
		},
		/** Steps the server's wall clock by `ms`, back or forward, with no time passing. */
		stepWall: (ms: number) => {
			nowMs += ms;
		},
		now: () => nowMs,
		/** The process's monotonic clock as the routes read it: what times each runner's waits. */
		monotonic,
		cleanup: async () => {
			for (let fn of cleanups.splice(0).toReversed()) await fn();
		},
	};
}
