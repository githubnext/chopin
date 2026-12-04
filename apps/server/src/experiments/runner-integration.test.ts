import { describe, expect, it } from "bun:test";
import { AGENT_FEATURES, AGENT_VERSION } from "@chopin/agent-link";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_VERSION_HEADER,
	POOL_CHOICE,
} from "@chopin/protocol/connector";
import { linkAuth, linkServer, rawLink } from "../testing/agent-link";
import { Router } from "../http/router";
import { Machines } from "../auth/machines";
import { MachinePlanners } from "../harness/remote/machine-planners";
import {
	CONNECTOR_PROTOCOLS,
	POOL_RUNNER_MAX_LIFE_MS,
	POOL_RUNNER_RELEASE_MS,
	registerExperimentRoutes,
} from "./routes";
import { PoolQueue } from "./pool-queue";
import { MICROVMS } from "../testing/microvms";
import { testLease } from "../storage/contract-support";
import { runnerKey } from "./runner-key";
import type { GitHubApp } from "../github/app";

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

async function makeEnv(opts: {
	failWithdrawn?: () => boolean;
	failSpend?: () => boolean;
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
	let lease = await testLease(storage);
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
			github: auth.github,
			config: auth.config,
		});
		server = linkServer(auth, 300, undefined, 300, undefined, planners, {
			turnHeld: async (id: string) =>
				await runtime.runnerTurnHeld(id) ? "runner-moving" : undefined,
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
							return true;
						},
						poolBuild: async (_doc: string, id: string) => builds.get(id),
						lostPool: async (_doc: string, id: string) => {
							let b = builds.get(id);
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

	let connectPool = async (label: string, caps = "os:linux,arch:x64,size:8") => {
		let { machine, token } = await machines.pairPool(label);
		let headers: Record<string, string> = {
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
				return JSON.parse((await res.json()).result.content[0].text);
			},
			disconnect: async () => {
				await req("POST", "/connector/mcp", {
					token: conn,
					headers,
					body: {
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "disconnect_workspace", arguments: {} },
					},
				});
			},
			backend: async (features?: string, docId = channel.id) => {
				let cred =
					await (await req("POST", "/api/connector/planner", { token, body: { document: docId } }))
						.json();
				let raw = await rawLink(server.url, cred.token, features);
				cleanups.push(() => raw.socket.close());
				raw.send({ type: "attach", version: AGENT_VERSION, document: docId });
				return raw;
			},
		};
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
				return JSON.parse((await res.json()).result.content[0].text);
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
		connectPool,
		connectPersonal,
		restart: start,
		advance: (ms: number) => {
			nowMs += ms;
		},
		now: () => nowMs,
		cleanup: async () => {
			for (let fn of cleanups.splice(0).toReversed()) await fn();
		},
	};
}

/**
 * The review's seven wiring probes (43a758ec, #1174 at 1b509eab9) as traces of PoolRunner.tla run through the real
 * server: routes, polls, fake pool and personal connectors, links, a fake clock and storage that can fail. Each
 * asserts the RIGHT behaviour, as the model's property says, so it fails where the bug is and passes once fixed.
 * (pool-formal; the model's property and config are named in each.)
 */
describe("PoolRunner traces through the real server (integration, with faults)", () => {
	it("A. a gone closing runner whose Planner copy failed to end is ended again once storage recovers, and spent; the document's next turn takes the next runner (EndCopyStep retried, SpendAfterEnd; MaxLife: Copy, Design5_live)", async () => {
		let failWithdrawn = true;
		let env = await makeEnv({ failWithdrawn: () => failWithdrawn });
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerUsed(env.channel.id, false, "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let l1 = await m1.backend(AGENT_FEATURES.portableIdle);
			await l1.next("attached");
			// Its life is up: it closes, and its Planner's end fails while storage is down.
			env.advance(POOL_RUNNER_MAX_LIFE_MS + 60_000);
			await m1.poll([env.channel.id]);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "closing", stopping: true });
			await m1.disconnect();
			let m2 = await env.connectPool("pool-2");
			failWithdrawn = false;
			env.advance(5 * 60_000);
			await m2.poll([]);
			await env.runtime.plannerUsed(env.channel.id, true, "U_member");
			let m2Poll = await m2.poll([]);
			expect(env.runtime.runnerState(m1.id).vm).toBe("spent");
			expect(m2Poll.planners?.map((p: { id: string }) => p.id)).toEqual([env.channel.id]);
		} finally {
			await env.cleanup();
		}
	});

	it("B. an undrained spare is a spare again: counted, and leased (Undrain; F: Design5)", async () => {
		let env = await makeEnv();
		try {
			let spare = await env.connectPool("pool-spare");
			expect(
				(await env.req("POST", `/api/pool/machines/${spare.id}/drain`, {
					login: "member",
					body: {},
				})).status,
			).toBe(204);
			expect(
				(await env.req("DELETE", `/api/pool/machines/${spare.id}/drain`, { login: "member" }))
					.status,
			).toBe(204);
			let demand = await (await env.req("GET", "/api/pool/demand", { login: "member" })).json();
			expect(env.runtime.runnerState(spare.id).draining).toBe(false);
			expect(demand.counts.find((c: { os: string }) => c.os === "linux").spares).toBe(1);
			await env.runtime.plannerUsed(env.channel.id, false, "U_member");
			expect((await spare.poll([])).planners).toHaveLength(1);
		} finally {
			await env.cleanup();
		}
	});

	it("C1. past max life by the clock, with no poll since, a new turn is held (closing is a function of the clock: NoTurnPastLife, Time_pure)", async () => {
		let env = await makeEnv();
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerUsed(env.channel.id, false, "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let l1 = await m1.backend(AGENT_FEATURES.portableIdle);
			await l1.next("attached");
			await m1.poll([env.channel.id]);
			env.advance(POOL_RUNNER_MAX_LIFE_MS + 60_000);
			expect(await env.runtime.runnerTurnHeld(env.channel.id)).toBe(true);
		} finally {
			await env.cleanup();
		}
	});

	it("C2. after a restart, a person's machine takes nothing of a document whose pool runner storage still has live (Rule 1 across Restart: Rule3Mirror, OneRunner; Restart_held, Load_wait)", async () => {
		let env = await makeEnv();
		try {
			let laptop = await env.connectPersonal("laptop");
			let poolVm = await env.connectPool("pool-1");
			await env.runtime.plannerUsed(env.channel.id, false, "U_member");
			expect((await laptop.poll([])).planners).toHaveLength(1);
			await laptop.credential();
			expect(
				await env.storage.machines.lease(env.lease, poolVm.id, {
					key: runnerKey(env.channel.id, "U_member"),
					document: env.channel.id,
					userId: "U_member",
				}, new Date(env.now())),
			).toBe(true);
			env.advance(1_000);
			env.restart();
			await env.runtime.plannerUsed(env.channel.id, false, "U_member");
			await laptop.reconnect();
			let laptopPoll = await laptop.poll([]);
			expect(laptopPoll.planners?.map((p: { id: string }) => p.id) ?? []).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("D. a spend whose storage write fails is not spent in memory; retried, it is spent in both, and the document leases again (SpendStore outbox: StoreAgrees, F; Persist_outbox)", async () => {
		let failSpend = true;
		let env = await makeEnv({ failSpend: () => failSpend });
		try {
			let m1 = await env.connectPool("pool-1");
			let m2 = await env.connectPool("pool-2");
			await env.runtime.plannerUsed(env.channel.id, false, "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let l1 = await m1.backend(AGENT_FEATURES.portableIdle);
			await l1.next("attached");
			await m1.poll([env.channel.id]);
			env.advance(POOL_RUNNER_RELEASE_MS + 1_000);
			await m1.poll([env.channel.id]).catch(() => {});
			// Storage didn't take the spend: memory mustn't say spent while storage still holds the lease.
			let memVm = env.runtime.runnerState(m1.id).vm;
			let dbRunner = await env.runtime.leasedRunner(m1.id);
			expect(memVm === "spent" && dbRunner?.document === env.channel.id).toBe(false);
			failSpend = false;
			await m1.poll([env.channel.id]).catch(() => {});
			await m2.poll([]);
			expect(env.runtime.runnerState(m1.id).vm).toBe("spent");
			expect(await env.runtime.leasedRunner(m1.id)).toBeUndefined();
			await env.runtime.plannerUsed(env.channel.id, true, "U_member");
			expect((await m2.poll([])).planners?.map((p: { id: string }) => p.id)).toEqual([
				env.channel.id,
			]);
		} finally {
			await env.cleanup();
		}
	});

	it("F. yieldFor frees room for exactly what admit would take there: one eligibility for both (HolRule key: SpareServes, F; Hol_key)", () => {
		let q = new PoolQueue({
			live: () => true,
			takes: (m, item) => m === "linux" ? !item.needs.includes("os:windows") : true,
			room: (_m, _item, admitted) => admitted.length < 1,
		});
		let idle = {
			id: "planner:d0",
			kind: "planner" as const,
			userId: "bob",
			documentId: "d0",
			repositoryId: "r",
			at: 1,
			needs: [],
		};
		q.adopt(idle, "linux");
		q.enqueue({
			id: "run-win",
			kind: "run",
			userId: "alice",
			documentId: "d1",
			repositoryId: "r",
			at: 2,
			needs: ["os:windows"],
		});
		q.enqueue({
			id: "run-lin",
			kind: "run",
			userId: "alice",
			documentId: "d2",
			repositoryId: "r",
			at: 3,
			needs: [],
		});
		expect(q.yieldFor("linux", [idle])?.id).toBe("planner:d0");
	});
});
