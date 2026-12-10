import { describe, expect, it, spyOn } from "bun:test";
import { AGENT_FEATURES, AGENT_VERSION } from "@chopin/agent-link";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_DRAINING_HEADER,
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
	POOL_CHOICE,
} from "@chopin/protocol/connector";
import { maskedTokens } from "@chopin/protocol/secret-text";
import { GitHubTokenError } from "../github/client";
import { unavailable, WriteGivenUp } from "../storage/errors";
import { NOTICES } from "@chopin/protocol/reasons";
import { wakePlanner } from "../chat/wake";
import { rawLink } from "../testing/agent-link";
import { poolServer } from "../testing/pool-runners";
import { plannerWork } from "../auth/session";
import type { RemotePlanner } from "../harness/remote/registry";
import { plannerWorkRunning } from "../harness/remote/turn-rests";
import { PoolQueue } from "./pool-queue";
import { runnerKey } from "./runner-key";
import {
	PLANNER_FAILURE_SHOWN_AT,
	POOL_LEASE_WITHIN_MS,
	POOL_READ_SETTLE_MS,
	POOL_RUNNER_MAX_LIFE_MS,
	POOL_RUNNER_RELEASE_MS,
} from "./routes";
import { POOL_START_BREAKER_BACKOFF_MS } from "./start-breaker";
import {
	POOL_RUNNER_RECOVERY_MS,
	POOL_RUNNER_SAVE_WAIT_MS,
	POOL_RUNNER_START_DEADLINE_MS,
} from "./runner-machine";
import { CREDENTIAL_PURPOSES } from "./machine-may";

/**
 * Walks of the pool runner's state machine run through the real server: routes, polls, fake pool and
 * personal connectors, links, a fake clock and storage that can fail. Each asserts the runner rule it
 * names, from a review of how the routes carry out the runner state machine.
 */
describe("PoolRunner traces through the real server (integration, with faults)", () => {
	it("A. a gone closing runner whose Planner copy failed to end is ended again once storage recovers, and spent; the document's next turn takes the next runner (EndCopyStep retried, SpendAfterEnd; MaxLife: Copy, Design5_live)", async () => {
		let failWithdrawn = true;
		let env = await poolServer({ failWithdrawn: () => failWithdrawn });
		try {
			let m1 = await env.connectPool("pool-1", "os:linux,arch:x64,size:8");
			let m2 = await env.connectPool("pool-2", "os:linux,arch:x64,size:8");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let l1 = await m1.backend(AGENT_FEATURES.portableIdle);
			await l1.next("attached");
			await m1.poll([env.channel.id]);
			// Past its maximum life the runner closes; its Planner is stopped, and ending its copy fails.
			env.advance(POOL_RUNNER_MAX_LIFE_MS + 60_000);
			await env.req("GET", "/api/pool/demand", { login: "member" }).catch(() => {});
			await m1.disconnect();
			failWithdrawn = false;
			env.advance(5 * 60_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			await env.runtime.plannerAsked(env.channel.id, "chat-retry", "U_member");
			let next = await m2.poll([]);
			expect(env.runtime.runnerState(m1.id).vm).toBe("spent");
			expect(next.planners?.map((p: { id: string }) => p.id)).toEqual([env.channel.id]);
		} finally {
			await env.cleanup();
		}
	});

	it("B. an undrained spare is a spare again: counted, and leased (Undrain; F: Design5)", async () => {
		let env = await poolServer();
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
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await spare.poll([])).planners).toHaveLength(1);
		} finally {
			await env.cleanup();
		}
	});

	it("C1. past max life by the clock, with no poll since, a new turn is held (closing is a function of the clock: NoTurnPastLife, Time_pure)", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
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

	it("D. a spend whose storage write fails is not spent in memory; retried, it is spent in both, and the document leases again (SpendStore outbox: StoreAgrees, F; Persist_outbox)", async () => {
		let failSpend = true;
		let env = await poolServer({ failSpend: () => failSpend });
		try {
			let m1 = await env.connectPool("pool-1");
			let m2 = await env.connectPool("pool-2");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let l1 = await m1.backend(AGENT_FEATURES.portableIdle);
			await l1.next("attached");
			await m1.poll([env.channel.id]);
			env.advance(POOL_RUNNER_RELEASE_MS.windows + 1_000);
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
			await env.runtime.plannerAsked(env.channel.id, "chat-retry", "U_member");
			expect((await m2.poll([])).planners?.map((p: { id: string }) => p.id)).toEqual([
				env.channel.id,
			]);
		} finally {
			await env.cleanup();
		}
	});

	it("D2. a runner whose spend is owed is handed nothing, of any kind, while its spend's storage write is retried (TSpent: no credential from the step that owes the spend)", async () => {
		let failSpend = true;
		let env = await poolServer({ failSpend: () => failSpend });
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let l1 = await m1.backend(AGENT_FEATURES.portableIdle);
			await l1.next("attached");
			await m1.poll([env.channel.id]);
			let may = () =>
				Promise.all(
					CREDENTIAL_PURPOSES.map(purpose =>
						env.runtime.machineMay(m1.id, purpose, env.channel.id, "U_member")
					),
				);
			expect(await may()).toEqual(CREDENTIAL_PURPOSES.map(() => true));
			// Released: its credentials are revoked, and its spend's write fails, so the spend stays
			// owed. It is still closing, yet nothing is handed to it, nor honoured, meanwhile.
			env.advance(POOL_RUNNER_RELEASE_MS.windows + 1_000);
			await m1.poll([env.channel.id]).catch(() => {});
			let state = env.runtime.runnerState(m1.id);
			expect(state.vm).toBe("closing");
			expect(state.pending.map(effect => effect.type)).toEqual(["persist-spend"]);
			expect(await may()).toEqual(CREDENTIAL_PURPOSES.map(() => false));
			failSpend = false;
			await m1.poll([env.channel.id]).catch(() => {});
			expect(env.runtime.runnerState(m1.id).vm).toBe("spent");
			expect(await may()).toEqual(CREDENTIAL_PURPOSES.map(() => false));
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

	it("G. a document whose OS has no pool VM at all waits saying so, and a spare that would refuse its work never counts as coming for it (Unschedulable; one eligibility: SpareServes)", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let linux = await env.connectPool("pool-linux");
			expect(
				(await env.req("PUT", `/api/documents/${doc}/needs`, {
					login: "member",
					body: { os: "windows" },
				})).status,
			).toBe(200);
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect(await linux.poll([])).toEqual({ waiting: true });
			expect(await env.runtime.runnerStatus(doc)).toEqual({
				os: "windows",
				phase: "waiting",
				position: 1,
				reason: "no-machine-for-os",
			});
			// A Windows VM paired, saying what it is, and not yet connected is coming for it: it is no
			// longer unschedulable.
			let windows = await env.pairPool("pool-windows", "os:windows,arch:x64,size:8");
			await env.storage.machines.reportCapabilities(windows.id, [
				"os:windows",
				"arch:x64",
				"size:8",
			]);
			expect(await env.runtime.runnerStatus(doc)).toEqual({ os: "windows", phase: "starting" });
			// Back on Linux, needing a tool no Linux spare has: the spare connected would refuse it.
			await env.req("PUT", `/api/documents/${doc}/needs`, {
				login: "member",
				body: { needs: ["tool:cuda"] },
			});
			expect(await env.runtime.runnerStatus(doc)).toEqual({
				os: "linux",
				phase: "waiting",
				position: 1,
			});
		} finally {
			await env.cleanup();
		}
	});

	it("H. a pool with no VM yet queues a Planner asked for, so the scaler can start the pool from none (scale from zero; Unschedulable)", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			await env.runtime.sweep();
			await env.runtime.plannerStarting(doc);
			expect(await env.runtime.runnerStatus(doc)).toEqual({
				os: "linux",
				phase: "waiting",
				position: 1,
				reason: "no-machine-for-os",
			});
			let demand = await (await env.req("GET", "/api/pool/demand", { login: "member" })).json();
			expect(demand.queued).toBe(1);
			expect(demand.unplaceable).toEqual([
				expect.objectContaining({ count: 1, reason: "no-capable-connected" }),
			]);
		} finally {
			await env.cleanup();
		}
	});
});

/** A pool connector's headers, draining as `draining` says. */
const poolHeaders = (draining = false) => ({
	[CONNECTOR_GUESTS_HEADER]: "1",
	[CONNECTOR_PLANNER_COMMAND_HEADER]: "1",
	[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8",
	...draining ? { [CONNECTOR_DRAINING_HEADER]: "1" } : {},
});

/** Its connector's process ends, its Planner's with it: the link drops, then the connection. */
async function connectorStops(
	vm: { disconnect: () => Promise<void> },
	link: { socket: { close: () => void } },
) {
	link.socket.close();
	await vm.disconnect();
	await Bun.sleep(30);
}

/**
 * A runner, on `machine` if given, whose attached Planner ran one turn, ended and said not saved,
 * with no settle since.
 */
async function unsavedTurn(
	env: Awaited<ReturnType<typeof poolServer>>,
	machine?: Awaited<ReturnType<Awaited<ReturnType<typeof poolServer>>["connectPool"]>>,
) {
	let m1 = machine ?? await env.connectPool("pool-1");
	await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
	expect((await m1.poll([])).planners).toHaveLength(1);
	let link = await m1.backend(AGENT_FEATURES.portableIdle);
	await link.next("attached");
	await m1.poll([env.channel.id]);
	let started = link.next("start").then(start =>
		link.send({ type: "started", session: start.session })
	);
	let session = await env.server.links.at(-1)!.startSession("s1", {
		channelId: env.channel.id,
		isolated: false,
	});
	await started;
	return { m1, link, session };
}

describe("a document's OS is fixed once its Planner starts", () => {
	it("fixes it as the Planner's first turn starts: another OS is refused, 409 os-fixed, and the runner keeps its Planner", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { m1, link, session } = await unsavedTurn(env);
			// Placed, attached and idle, with no turn run: its OS isn't fixed yet.
			expect(await env.runtime.runnerStatus(doc)).toMatchObject({ os: "linux" });
			expect((await env.storage.channels.get(doc))?.osFixed).toBeUndefined();
			let turn = session.doPromptTurn({ prompt: "edit", skills: [], tools: [], emit: () => {} });
			let { turn: id } = await link.next("turn");
			expect(await env.storage.channels.get(doc)).toMatchObject({
				needs: ["os:linux"],
				osFixed: true,
			});
			expect(await env.runtime.runnerStatus(doc)).toMatchObject({ os: "linux", fixed: true });
			link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
			await turn;
			link.send({
				type: "flushed",
				session: "s1",
				turn: id,
				flushed: true,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			let refused = await env.req("PUT", `/api/documents/${doc}/needs`, {
				login: "member",
				body: { os: "windows" },
			});
			expect(refused.status).toBe(409);
			expect(await refused.json()).toEqual({
				error: "This Planner runs on Linux. To use Windows, start a new Planner.",
				code: "os-fixed",
			});
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", planner: "idle" });
			expect((await env.storage.channels.get(doc))?.needs).toEqual(["os:linux"]);
		} finally {
			await env.cleanup();
		}
	});

	it("moves a Planner whose OS was chosen just before its first turn to that OS's runner, and the turn waits for it", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { m1, session } = await unsavedTurn(env);
			// Chosen before the turn starts, and before any settle tells the runner.
			await env.storage.channels.setNeeds({ id: doc, needs: ["os:windows"] });
			await expect(
				session.doPromptTurn({ prompt: "edit", skills: [], tools: [], emit: () => {} }),
			).rejects.toThrow();
			expect(await env.storage.channels.get(doc)).toMatchObject({
				needs: ["os:windows"],
				osFixed: true,
			});
			// It ran no turn there, so it stops at once, and the runner is let go.
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				closeWhy: "needs-change",
				planner: "none",
			});
		} finally {
			await env.cleanup();
		}
	});
});

describe("a runner decides on what is so now, and every request of it is its own (round 3)", () => {
	it("H1. a turn asked past a runner's life keeps a turn that ran and wasn't saved, and its Planner, on the closing runner, rather than spending it", async () => {
		let env = await poolServer();
		try {
			let { m1, link, session } = await unsavedTurn(env);
			let turn = session.doPromptTurn({
				prompt: "edit files",
				skills: [],
				tools: [],
				emit: () => {},
			});
			let { turn: id } = await link.next("turn");
			link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
			await turn;
			link.send({
				type: "flushed",
				session: "s1",
				turn: id,
				flushed: false,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			env.advance(POOL_RUNNER_MAX_LIFE_MS + 1_000);
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			await Bun.sleep(50);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "closing",
				closeWhy: "max-life",
				planner: "idle",
				saved: false,
				stopping: false,
			});
			expect(env.server.attachments.attached(env.channel.id)).toBe(true);
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("H1. a turn asked past a runner's life never cuts a turn under way there", async () => {
		let env = await poolServer();
		try {
			let { m1, link, session } = await unsavedTurn(env);
			let handle = await session.doPromptTurn({
				prompt: "long turn",
				skills: [],
				tools: [],
				emit: () => {},
			});
			let done = Promise.resolve(handle.done).catch((error: unknown) => error);
			await link.next("turn");
			env.advance(POOL_RUNNER_MAX_LIFE_MS + 1_000);
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			await Bun.sleep(50);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "closing",
				planner: "running-turn",
			});
			expect(env.server.attachments.attached(env.channel.id)).toBe(true);
			expect(await Promise.race([done, Bun.sleep(50).then(() => "running")])).toBe("running");
		} finally {
			await env.cleanup();
		}
	});

	it("H2. a runner whose connector drains keeps its idle Planner's unsaved turn until it saves", async () => {
		let env = await poolServer();
		try {
			let { m1, link, session } = await unsavedTurn(env);
			let turn = session.doPromptTurn({
				prompt: "unsaved work",
				skills: [],
				tools: [],
				emit: () => {},
			});
			let { turn: id } = await link.next("turn");
			link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
			await turn;
			link.send({
				type: "flushed",
				session: "s1",
				turn: id,
				flushed: false,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ planner: "idle", saved: false });
			let connection = await m1.reconnect();
			await env.req("POST", "/connector/mcp", {
				token: connection,
				headers: poolHeaders(true),
				body: {
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "wait_for_work", arguments: { planners: [env.channel.id] } },
				},
				signal: AbortSignal.timeout(100),
			});
			env.advance(1_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "closing", closeWhy: "drain" });
			expect(env.server.attachments.attached(env.channel.id)).toBe(true);
			expect(env.notices).toEqual([]);
			// However long it waits, it drops nothing it hadn't saved: its runner keeps it.
			env.advance(2 * POOL_RUNNER_MAX_LIFE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.notices).toEqual([]);
			expect(env.runtime.runnerState(m1.id).stopping).toBe(false);
		} finally {
			await env.cleanup();
		}
	});

	it("H3. a live runner read back after a restart is neither drained nor retired, its connector draining or not", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let link = await m1.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await m1.poll([env.channel.id]);
			await env.restart();
			let reconnected = await env.req("POST", "/api/connector/connections", {
				token: m1.token,
				body: { label: "pool-1", checkouts: [] },
				headers: poolHeaders(true),
			});
			expect(reconnected.status).toBe(200);
			let drain = await env.req("POST", `/api/pool/machines/${m1.id}/drain`, {
				login: "member",
				body: {},
			});
			expect(drain.status).toBe(409);
			let retire = await env.req("POST", `/api/pool/machines/${m1.id}/retire`, {
				login: "member",
				body: {},
			});
			expect(retire.status).toBe(409);
			expect(await retire.json()).toMatchObject({ error: "machine-leased" });
			expect((await env.storage.machines.get(m1.id))?.revokedAt).toBeUndefined();
		} finally {
			await env.cleanup();
		}
	});

	it("a runner leased for a build alone, read back after a restart, tells nobody about a Planner it never had", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			env.builds.set("b1", { state: "queued", connectionId: POOL_CHOICE });
			await env.runtime.pool.asked({
				id: "b1",
				user: "U_member",
				repositoryId: env.channel.repositoryId,
				createdAt: new Date(env.now()).toISOString(),
			} as never, env.channel.id);
			await m1.pollWork();
			env.builds.get("b1")!.state = "running";
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id).lease).toBeDefined();
			await env.restart();
			await env.req("GET", "/api/pool/demand", { login: "member" });
			env.advance(POOL_RUNNER_RECOVERY_MS + 1_000);
			await env.runtime.sweep();
			await env.req("GET", "/api/pool/demand", { login: "member" });
			let told = env.notices.map(([, text]) => text);
			expect(told).not.toContain(NOTICES["restart-unconfirmed"]());
			expect(told).not.toContain(NOTICES["machine-lost-unsaved"]());
		} finally {
			await env.cleanup();
		}
	});

	it("M4. a runner read back closing keeps the Planner its connector says it runs, rather than telling it to stop", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				env.channel.id,
			]);
			env.advance(POOL_RUNNER_MAX_LIFE_MS + 1_000);
			await env.restart();
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "closing", planner: "starting" });
			await m1.reconnect();
			expect(await m1.poll([env.channel.id])).not.toEqual({ kind: "planners", planners: [] });
		} finally {
			await env.cleanup();
		}
	});

	it("M4b. a runner read back doesn't adopt a Planner its connector names only as held, stopped for good there; named as running after a retry, it does", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				env.channel.id,
			]);
			env.advance(POOL_RUNNER_MAX_LIFE_MS + 1_000);
			await env.restart();
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "closing", planner: "starting" });
			await m1.reconnect();
			// Held there, nothing of it runs: nothing says so, and it isn't adopted.
			await m1.poll([], 80, [env.channel.id]);
			expect(env.runtime.runnerState(m1.id).reported).toBeUndefined();
			// Someone asked for it again and it runs: named in `planners`, it is adopted.
			await m1.poll([env.channel.id]);
			expect(env.runtime.runnerState(m1.id).reported).toBe(true);
		} finally {
			await env.cleanup();
		}
	});

	it("M5. a Planner asked for right after a start waits in line, however long storage takes to say the pool is scaled", async () => {
		let env = await poolServer();
		try {
			let scaled = env.storage.pool.scaled.bind(env.storage.pool);
			env.storage.pool.scaled = async () => {
				await Bun.sleep(50);
				return scaled();
			};
			await env.restart();
			await env.runtime.plannerAsked(env.channel.id, "chat-retry", "U_member");
			expect(await env.runtime.plannerStarting(env.channel.id)).toMatchObject({ waiting: 1 });
			let demand = await (await env.req("GET", "/api/pool/demand", { login: "member" })).json();
			expect(demand.queued).toBe(1);
		} finally {
			await env.cleanup();
		}
	});

	it("M6. a Planner whose runner storage can't lease in time keeps its place in line, admission stops trying for as long again, and a later poll places it", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			let later = await document(env, "Asked for later");
			let leaseIn = env.storage.machines.lease.bind(env.storage.machines);
			let tries: Array<{ document: string; within?: number }> = [];
			let slow = true;
			env.storage.machines.lease = async (lease, id, runner, now, within) => {
				tries.push({ document: runner.document, within });
				if (slow) {
					throw unavailable(
						`cannot lease pool machine within ${within} ms, so nothing was written`,
					);
				}
				return leaseIn(lease, id, runner, now, within);
			};
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			env.advance(1_000);
			await env.runtime.plannerAsked(later, "chat-send", "U_member");
			expect(await m1.poll([])).toEqual({ waiting: true });
			// One try, for the first in line, within the bound. The one behind it isn't tried, nor is
			// the first again before the bound has passed once more.
			expect(tries).toEqual([{ document: env.channel.id, within: POOL_LEASE_WITHIN_MS }]);
			expect(env.runtime.runnerState(m1.id).vm).toBe("spare");
			expect(await env.runtime.leasedRunner(m1.id)).toBeUndefined();
			env.advance(1_000);
			expect(await env.runtime.plannerStarting(later)).toMatchObject({ waiting: 2 });
			expect(await env.runtime.plannerStarting(env.channel.id)).toMatchObject({ waiting: 1 });
			slow = false;
			await Bun.sleep(POOL_LEASE_WITHIN_MS);
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				env.channel.id,
			]);
		} finally {
			await env.cleanup();
		}
	});

	it("M8. a lease that lands after admission stopped waiting is read back before its machine takes anything, and the machine runs the Planner as storage says", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			let leaseIn = env.storage.machines.lease.bind(env.storage.machines);
			let land!: () => void;
			let landing = new Promise<void>(resolve => land = resolve);
			let ended: Promise<void> | undefined;
			let tries = 0;
			env.storage.machines.lease = async (lease, id, runner, now, within) => {
				tries++;
				if (ended) return leaseIn(lease, id, runner, now, within);
				// Its transaction had begun: it lands only after admission stopped waiting for it.
				ended = landing.then(async () => {
					await leaseIn(lease, id, runner, now);
				});
				throw new WriteGivenUp(
					`cannot lease pool machine within ${within} ms; it may still be written until its transaction ends`,
					ended,
				);
			};
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect(await m1.poll([])).toEqual({ waiting: true });
			expect(tries).toBe(1);
			await Bun.sleep(POOL_LEASE_WITHIN_MS);
			// Its write may still land: the machine takes nothing, and nothing is leased again.
			expect(await m1.poll([])).toEqual({ waiting: true });
			expect(tries).toBe(1);
			land();
			await ended;
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				env.channel.id,
			]);
			expect(tries).toBe(1);
			expect(env.runtime.runnerState(m1.id).lease?.document).toBe(env.channel.id);
		} finally {
			await env.cleanup();
		}
	});

	it("M8b. a lease whose commit landed but whose answer was lost is read back before its machine takes anything, and the machine runs the Planner", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			let leaseIn = env.storage.machines.lease.bind(env.storage.machines);
			let tries = 0;
			env.storage.machines.lease = async (lease, id, runner, now, within) => {
				tries++;
				// It commits, and the connection closes before its answer arrives.
				expect(await leaseIn(lease, id, runner, now, within)).toBe(true);
				throw unavailable("cannot lease pool machine: the connection closed");
			};
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			// Read back as the Planner's runner, the machine takes it without leasing it again.
			let placed: Array<{ id: string }> | undefined;
			for (let poll = 0; poll < 3 && !placed?.length; poll++) placed = (await m1.poll([])).planners;
			expect(placed?.map(planner => planner.id)).toEqual([env.channel.id]);
			expect(tries).toBe(1);
			expect(env.runtime.runnerState(m1.id).lease?.document).toBe(env.channel.id);
		} finally {
			await env.cleanup();
		}
	});

	it("M8c. a machine read back slowly holds no other machine's admission, and takes nothing itself until its read back is in", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			let m2 = await env.connectPool("pool-2");
			let leaseIn = env.storage.machines.lease.bind(env.storage.machines);
			let failed = false;
			env.storage.machines.lease = async (lease, id, runner, now, within) => {
				if (id !== m1.id || failed) return leaseIn(lease, id, runner, now, within);
				failed = true;
				// Whether it committed isn't known.
				throw unavailable("cannot lease pool machine: the connection closed");
			};
			let poolIn = env.storage.machines.pool.bind(env.storage.machines);
			let open!: () => void;
			let gate = new Promise<void>(resolve => open = resolve);
			env.storage.machines.pool = async () => {
				if (new Error().stack?.includes("readBack")) await gate;
				return poolIn();
			};
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect(await m1.poll([])).toEqual({ waiting: true });
			await Bun.sleep(POOL_LEASE_WITHIN_MS);
			// pool-1's read back is held up; pool-2 takes the Planner meanwhile.
			expect(await m1.poll([])).toEqual({ waiting: true });
			expect((await m2.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				env.channel.id,
			]);
			expect(await m1.poll([])).toEqual({ waiting: true });
			expect(env.runtime.runnerState(m1.id).lease).toBeUndefined();
			open();
			await env.runtime.connections.locked("pool", async () => {});
			expect(env.runtime.runnerState(m1.id).vm).toBe("spare");
		} finally {
			await env.cleanup();
		}
	});

	it("M8d. a read back begun before its machine was revoked isn't adopted: the revoked machine stays without a lease here", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			let leaseIn = env.storage.machines.lease.bind(env.storage.machines);
			env.storage.machines.lease = async (lease, id, runner, now, within) => {
				// It commits, and the connection closes before its answer arrives.
				expect(await leaseIn(lease, id, runner, now, within)).toBe(true);
				throw unavailable("cannot lease pool machine: the connection closed");
			};
			let poolIn = env.storage.machines.pool.bind(env.storage.machines);
			let open!: () => void;
			let gate = new Promise<void>(resolve => open = resolve);
			let reading!: () => void;
			let read = new Promise<void>(resolve => reading = resolve);
			env.storage.machines.pool = async () => {
				if (new Error().stack?.includes("readBack")) {
					// Read before the revocation, as database rows are; answered after it.
					let rows = structuredClone(await poolIn());
					reading();
					await gate;
					return rows;
				}
				return poolIn();
			};
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect(await m1.poll([])).toEqual({ waiting: true });
			await read;
			let revoked = await env.req("POST", `/api/pool/machines/${m1.id}/revoke`, {
				login: "member",
				body: {},
			});
			expect(revoked.status).toBeLessThan(300);
			// Everything the revocation does here is done before the read back is answered.
			await Bun.sleep(50);
			await env.runtime.connections.locked("pool", async () => {});
			open();
			// The read back is answered, then takes the line's lock to adopt what it read, or not.
			await Bun.sleep(50);
			await env.runtime.connections.locked("pool", async () => {});
			expect(env.runtime.runnerState(m1.id).lease).toBeUndefined();
		} finally {
			await env.cleanup();
		}
	});

	for (let answered of ["while", "after"] as const) {
		it(`M8e. a read back begun while its machine's revocation is being written, answered ${answered} it is written, isn't adopted`, async () => {
			let env = await poolServer();
			try {
				let m1 = await env.connectPool("pool-1");
				let revokeIn = env.storage.machines.revokePool.bind(env.storage.machines);
				let revoking!: () => void;
				let revokeStarted = new Promise<void>(resolve => revoking = resolve);
				let writeRevocation!: () => void;
				let revocationWritten = new Promise<void>(resolve => writeRevocation = resolve);
				env.storage.machines.revokePool = (async (...args: Parameters<typeof revokeIn>) => {
					revoking();
					await revocationWritten;
					return revokeIn(...args);
				}) as typeof revokeIn;
				let leaseIn = env.storage.machines.lease.bind(env.storage.machines);
				// The lease lands, and admission stopped waiting before it heard: its write ends only once
				// the revocation has started, so the read back begins during the revocation.
				let ended = revokeStarted.then(() => {});
				env.storage.machines.lease = async (lease, id, runner, now, within) => {
					expect(await leaseIn(lease, id, runner, now, within)).toBe(true);
					throw new WriteGivenUp(`cannot lease pool machine within ${within} ms`, ended);
				};
				let poolIn = env.storage.machines.pool.bind(env.storage.machines);
				let readDone!: () => void;
				let read = new Promise<void>(resolve => readDone = resolve);
				let answerRead!: () => void;
				let readAnswered = new Promise<void>(resolve => answerRead = resolve);
				env.storage.machines.pool = async () => {
					if (new Error().stack?.includes("readBack")) {
						// Read before the revocation is written, as rows are.
						let rows = structuredClone(await poolIn());
						readDone();
						await readAnswered;
						return rows;
					}
					return poolIn();
				};
				await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
				expect(await m1.poll([])).toEqual({ waiting: true });
				let revoked = env.req("POST", `/api/pool/machines/${m1.id}/revoke`, {
					login: "member",
					body: {},
				});
				await ended;
				expect(await m1.poll([])).toEqual({ waiting: true });
				await read;
				if (answered === "while") {
					answerRead();
					await Bun.sleep(50);
					await env.runtime.connections.locked("pool", async () => {});
					expect(env.runtime.runnerState(m1.id).lease).toBeUndefined();
					writeRevocation();
					expect((await revoked).status).toBeLessThan(300);
				} else {
					writeRevocation();
					expect((await revoked).status).toBeLessThan(300);
					await Bun.sleep(50);
					await env.runtime.connections.locked("pool", async () => {});
					answerRead();
				}
				await Bun.sleep(50);
				await env.runtime.connections.locked("pool", async () => {});
				expect(env.runtime.runnerState(m1.id).lease).toBeUndefined();
			} finally {
				await env.cleanup();
			}
		});
	}
	it("M9. a lease storage refuses, though the runner here was a spare, keeps its launch's place, and the machine takes nothing until it is read back as storage holds it", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			let later = await document(env, "Asked for later");
			let elsewhere = await document(env, "Leased behind this process's back");
			await env.runtime.runnersRead();
			let leaseIn = env.storage.machines.lease.bind(env.storage.machines);
			// Storage holds the machine leased, which this process doesn't know.
			expect(
				await leaseIn(env.lease, m1.id, {
					key: runnerKey(elsewhere, "U_member"),
					document: elsewhere,
					userId: "U_member",
				}, new Date(env.now())),
			).toBe(true);
			let tries: string[] = [];
			env.storage.machines.lease = async (...args) => {
				tries.push(args[2].document);
				return leaseIn(...args);
			};
			let poolIn = env.storage.machines.pool.bind(env.storage.machines);
			let readable = false;
			// Reading the pool back fails until `readable`.
			env.storage.machines.pool = async () => {
				if (!readable && new Error().stack?.includes("readBack")) {
					throw new Error("storage can't be read now");
				}
				return poolIn();
			};
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			env.advance(1_000);
			await env.runtime.plannerAsked(later, "chat-send", "U_member");
			expect(await m1.poll([])).toEqual({ waiting: true });
			// One refused try, for the first in line; the one behind it isn't tried.
			expect(tries).toEqual([env.channel.id]);
			env.advance(1_000);
			expect(await env.runtime.plannerStarting(later)).toMatchObject({ waiting: 2 });
			expect(await env.runtime.plannerStarting(env.channel.id)).toMatchObject({ waiting: 1 });
			// Not read back yet: the machine takes nothing.
			expect(await m1.poll([])).toEqual({ waiting: true });
			expect(tries).toEqual([env.channel.id]);
			readable = true;
			// Read back, it is the runner storage holds it as, and takes neither Planner.
			expect(await m1.poll([])).toEqual({ waiting: true });
			await env.runtime.connections.locked("pool", async () => {});
			expect(env.runtime.runnerState(m1.id).lease?.document).toBe(elsewhere);
			expect(tries).toEqual([env.channel.id]);
			expect(await env.runtime.plannerStarting(env.channel.id)).toMatchObject({ waiting: 1 });
		} finally {
			await env.cleanup();
		}
	});

	it("M10. a lease storage refuses as its key has a runner this process doesn't know reads that runner back, and the launch runs there", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			let m2 = await env.connectPool("pool-2");
			await env.runtime.runnersRead();
			let leaseIn = env.storage.machines.lease.bind(env.storage.machines);
			let tries: string[] = [];
			env.storage.machines.lease = async (...args) => {
				tries.push(args[1]);
				return leaseIn(...args);
			};
			// Storage holds pool-2 as the document's runner, which this process doesn't know.
			expect(
				await leaseIn(env.lease, m2.id, {
					key: runnerKey(env.channel.id, "U_member"),
					document: env.channel.id,
					userId: "U_member",
				}, new Date(env.now())),
			).toBe(true);
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			// pool-1's lease is refused: the key has a live runner.
			expect(await m1.poll([])).toEqual({ waiting: true });
			expect(tries).toEqual([m1.id]);
			// Read back, pool-2 is that runner and runs the Planner; pool-1 takes nothing of it.
			expect((await m2.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				env.channel.id,
			]);
			expect(env.runtime.runnerState(m1.id).lease).toBeUndefined();
			expect(await m1.poll([])).toEqual({ waiting: true });
			// No second lease: pool-2 was already its runner.
			expect(tries).toEqual([m1.id]);
		} finally {
			await env.cleanup();
		}
	});

	it("M10b. a read back adopts no other machine that changed here after the read began: a spare drained meanwhile stays drained", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			let m2 = await env.connectPool("pool-2");
			await env.runtime.runnersRead();
			// Storage holds pool-2 as the document's runner, which this process doesn't know.
			expect(
				await env.storage.machines.lease(env.lease, m2.id, {
					key: runnerKey(env.channel.id, "U_member"),
					document: env.channel.id,
					userId: "U_member",
				}, new Date(env.now())),
			).toBe(true);
			let poolIn = env.storage.machines.pool.bind(env.storage.machines);
			let open!: () => void;
			let gate = new Promise<void>(resolve => open = resolve);
			let reading!: () => void;
			let read = new Promise<void>(resolve => reading = resolve);
			env.storage.machines.pool = async () => {
				if (new Error().stack?.includes("readBack")) {
					// Read before pool-2 is drained, as database rows are; answered after it.
					let rows = structuredClone(await poolIn());
					reading();
					await gate;
					return rows;
				}
				return poolIn();
			};
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			// pool-1's lease is refused: the key has a live runner.
			expect(await m1.poll([])).toEqual({ waiting: true });
			await read;
			expect(
				(await env.req("POST", `/api/pool/machines/${m2.id}/drain`, { login: "member", body: {} }))
					.status,
			).toBe(204);
			open();
			await Bun.sleep(50);
			await env.runtime.connections.locked("pool", async () => {});
			expect(env.runtime.runnerState(m2.id).draining).toBe(true);
			expect(env.runtime.runnerState(m2.id).lease).toBeUndefined();
		} finally {
			await env.cleanup();
		}
	});

	it("M8f. a lease that landed unheard on a machine drained before its read back is read back with the drain: the machine is the Planner's runner, draining", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			let leaseIn = env.storage.machines.lease.bind(env.storage.machines);
			let land!: () => void;
			let landing = new Promise<void>(resolve => land = resolve);
			let ended: Promise<void> | undefined;
			env.storage.machines.lease = async (lease, id, runner, now, within) => {
				// Its transaction had begun: it lands only after admission stopped waiting for it.
				ended = landing.then(async () => {
					await leaseIn(lease, id, runner, now);
				});
				throw new WriteGivenUp(`cannot lease pool machine within ${within} ms`, ended);
			};
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect(await m1.poll([])).toEqual({ waiting: true });
			// The lease lands unheard, and the scaler drains the machine, which it takes for a spare,
			// before the machine is read back.
			land();
			await ended;
			expect(
				(await env.req("POST", `/api/pool/machines/${m1.id}/drain`, { login: "member", body: {} }))
					.status,
			).toBe(204);
			await m1.poll([]).catch(() => {});
			await Bun.sleep(50);
			await env.runtime.connections.locked("pool", async () => {});
			let state = env.runtime.runnerState(m1.id);
			expect(state.lease?.document).toBe(env.channel.id);
			expect(state.draining).toBe(true);
		} finally {
			await env.cleanup();
		}
	});

	it(
		"M7. the pool's demand answers within its wait while a settle is held up, and readers queue one settle between them",
		async () => {
			let env = await poolServer();
			try {
				await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
				let get = env.storage.channels.get.bind(env.storage.channels);
				let open!: () => void;
				let gate = new Promise<void>(resolve => open = resolve);
				let reached!: () => void;
				let held = new Promise<void>(resolve => reached = resolve);
				let settles = 0;
				env.storage.channels.get = async (id: string) => {
					if (id === env.channel.id && new Error().stack?.includes("settlePool")) {
						settles++;
						reached();
						await gate;
					}
					return get(id);
				};
				let demand = async () => {
					let started = performance.now();
					let answer = await env.req("GET", "/api/pool/demand", { login: "member" });
					return {
						status: answer.status,
						body: await answer.json(),
						waited: performance.now() - started,
					};
				};
				let first = demand();
				await held;
				let [second, third] = await Promise.all([demand(), demand()]);
				for (let answer of [await first, second, third]) {
					expect(answer.status).toBe(200);
					expect(answer.body.queued).toBe(1);
					expect(answer.waited).toBeLessThan(POOL_READ_SETTLE_MS + 1_500);
				}
				open();
				await env.runtime.connections.locked("pool", async () => {});
				// The first reader's settle, then one for the two that came while it was held up.
				expect(settles).toBe(2);
			} finally {
				await env.cleanup();
			}
		},
		15_000,
	);

	it("L6. a drained VM being made is not coming for a document: with no other of its OS, it waits for none", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			await env.req("PUT", `/api/documents/${doc}/needs`, {
				login: "member",
				body: { os: "windows" },
			});
			let windows = await env.pairPool("pool-windows", "os:windows,arch:x64,size:8");
			await env.storage.machines.reportCapabilities(windows.id, [
				"os:windows",
				"arch:x64",
				"size:8",
			]);
			let drained = await env.req("POST", `/api/pool/machines/${windows.id}/drain`, {
				login: "member",
				body: {},
			});
			expect(drained.status).toBe(204);
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			await env.runtime.sweep();
			await env.runtime.plannerStarting(doc);
			expect(await env.runtime.runnerStatus(doc)).toEqual({
				os: "windows",
				phase: "waiting",
				position: 1,
				reason: "no-machine-for-os",
			});
		} finally {
			await env.cleanup();
		}
	});

	it("L8. a spare's drain is lifted only once storage has lifted it", async () => {
		let env = await poolServer();
		try {
			let spare = await env.connectPool("pool-spare");
			expect(
				(await env.req("POST", `/api/pool/machines/${spare.id}/drain`, {
					login: "member",
					body: {},
				}))
					.status,
			).toBe(204);
			let drain = env.storage.machines.drain.bind(env.storage.machines);
			env.storage.machines.drain = async (id, at) => {
				if (at === undefined) throw new Error("the database server is out of reach");
				return drain(id, at);
			};
			let undrained = await env.req("DELETE", `/api/pool/machines/${spare.id}/drain`, {
				login: "member",
			});
			expect(undrained.status).toBeGreaterThanOrEqual(500);
			expect(env.runtime.runnerState(spare.id).draining).toBe(true);
			env.storage.machines.drain = drain;
			expect(
				(await env.req("DELETE", `/api/pool/machines/${spare.id}/drain`, { login: "member" }))
					.status,
			).toBe(204);
			expect(env.runtime.runnerState(spare.id).draining).toBe(false);
		} finally {
			await env.cleanup();
		}
	});
});

describe("what a restart and a connector's drain leave a runner (round 3 delta)", () => {
	/**
	 * A runner whose attached Planner ran one turn and said `flushed` of it (or nothing, as a crash
	 * right after it ended leaves), then a crash, the document coming to need what its machine lacks
	 * (`tool:cuda`), and the Planner attached again on a fresh link.
	 */
	async function crashAfterTurn(env: Awaited<ReturnType<typeof poolServer>>, flushed?: boolean) {
		let { m1, link, session } = await unsavedTurn(env);
		let turn = session.doPromptTurn({
			prompt: "edit files",
			skills: [],
			tools: [],
			emit: () => {},
		});
		let { turn: id } = await link.next("turn");
		link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
		await turn;
		if (flushed !== undefined) {
			link.send({ type: "flushed", session: "s1", turn: id, flushed, snapshot: null, omitted: [] });
		}
		await Bun.sleep(20);
		await env.restart("crash");
		await env.req("PUT", `/api/documents/${env.channel.id}/needs`, {
			login: "member",
			body: { needs: ["tool:cuda"] },
		});
		await m1.reconnect();
		await m1.poll([env.channel.id]);
		let again = await m1.backend(AGENT_FEATURES.portableIdle);
		await again.next("attached");
		await env.req("GET", "/api/pool/demand", { login: "member" });
		return m1;
	}

	it("F1. a Planner whose turn ended not saved keeps its files across a crash, however long, dropping nothing", async () => {
		let env = await poolServer();
		try {
			let m1 = await crashAfterTurn(env, false);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "closing",
				closeWhy: "needs-change",
				planner: "idle",
				saved: false,
			});
			expect(env.server.attachments.attached(env.channel.id)).toBe(true);
			expect(env.notices).toEqual([]);
			// However long it waits, it drops nothing it hadn't saved: its runner keeps it.
			env.advance(2 * POOL_RUNNER_MAX_LIFE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.notices).toEqual([]);
			expect(env.runtime.runnerState(m1.id).stopping).toBe(false);
		} finally {
			await env.cleanup();
		}
	});

	it("F1. a crash after a turn ended and before its client said whether it saved keeps its files, however long, dropping nothing", async () => {
		let env = await poolServer();
		try {
			let m1 = await crashAfterTurn(env);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "closing",
				planner: "idle",
				saved: false,
			});
			expect((await env.storage.machines.get(m1.id))?.plannerSaved).toBeUndefined();
			// However long it waits, it drops nothing it hadn't saved: its runner keeps it.
			env.advance(2 * POOL_RUNNER_MAX_LIFE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.notices).toEqual([]);
			expect(env.runtime.runnerState(m1.id).stopping).toBe(false);
		} finally {
			await env.cleanup();
		}
	});

	it("F1. a Planner whose turn its client said was saved is saved after a crash: its closing runner stops it at once, dropping nothing", async () => {
		let env = await poolServer();
		try {
			let m1 = await crashAfterTurn(env, true);
			expect((await env.storage.machines.get(m1.id))?.plannerSaved).toBe(true);
			expect(env.runtime.runnerState(m1.id).planner).not.toBe("idle");
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("F1. a turn's word that it saved, written after the next turn began, changes nothing: after a crash, that turn's files are kept, however long", async () => {
		let env = await poolServer();
		try {
			// Storage takes a word of whether a turn saved later than it was given, as a slow write on
			// another connection lands.
			let late: Array<() => Promise<boolean>> = [];
			let write = env.storage.machines.plannerRecord.bind(env.storage.machines);
			env.storage.machines.plannerRecord = async (...args) => {
				let [, , record] = args;
				// A word that a turn saved; anything else is written as it comes.
				if (record.plannerTurnId === undefined || record.plannerSaved !== true) {
					return write(...args);
				}
				late.push(() => write(...args));
				return true;
			};
			let { m1, link, session } = await unsavedTurn(env);
			let first = session.doPromptTurn({ prompt: "one", skills: [], tools: [], emit: () => {} });
			let { turn: one } = await link.next("turn");
			link.send({ type: "turn-end", session: "s1", turn: one, status: "finished" });
			await first;
			link.send({
				type: "flushed",
				session: "s1",
				turn: one,
				flushed: true,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			let second = session.doPromptTurn({ prompt: "two", skills: [], tools: [], emit: () => {} });
			let { turn: two } = await link.next("turn");
			// The first turn's word lands now, after the second began: it is of an older turn.
			for (let write of late.splice(0)) expect(await write()).toBe(false);
			link.send({ type: "turn-end", session: "s1", turn: two, status: "finished" });
			await second;
			await Bun.sleep(20);
			expect((await env.storage.machines.get(m1.id))?.plannerSaved).toBeUndefined();
			// A crash before the second turn's client says whether it saved.
			await env.restart("crash");
			await env.req("PUT", `/api/documents/${env.channel.id}/needs`, {
				login: "member",
				body: { needs: ["tool:cuda"] },
			});
			await m1.reconnect();
			await m1.poll([env.channel.id]);
			let again = await m1.backend(AGENT_FEATURES.portableIdle);
			await again.next("attached");
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "closing",
				planner: "idle",
				saved: false,
			});
			// However long it waits, it drops nothing it hadn't saved: its runner keeps it.
			env.advance(2 * POOL_RUNNER_MAX_LIFE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.notices).toEqual([]);
			expect(env.runtime.runnerState(m1.id).stopping).toBe(false);
		} finally {
			await env.cleanup();
		}
	});

	it("F1. a turn's word that comes while the next turn's start is being stored is that older turn's: storage never says the next one saved", async () => {
		let env = await poolServer();
		try {
			let { m1, link, session } = await unsavedTurn(env);
			let first = session.doPromptTurn({ prompt: "one", skills: [], tools: [], emit: () => {} });
			let { turn: one } = await link.next("turn");
			link.send({ type: "turn-end", session: "s1", turn: one, status: "finished" });
			await first;
			await Bun.sleep(20);
			// The second turn's start is slow to be stored, and the first turn's word comes meanwhile.
			let release = Promise.withResolvers<void>();
			let write = env.storage.machines.plannerRecord.bind(env.storage.machines);
			env.storage.machines.plannerRecord = async (...args) => {
				await release.promise;
				return write(...args);
			};
			let second = session.doPromptTurn({ prompt: "two", skills: [], tools: [], emit: () => {} });
			await Bun.sleep(20);
			link.send({
				type: "flushed",
				session: "s1",
				turn: one,
				flushed: true,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			release.resolve();
			let { turn: two } = await link.next("turn");
			link.send({ type: "turn-end", session: "s1", turn: two, status: "finished" });
			await second;
			await Bun.sleep(20);
			expect(await env.storage.machines.get(m1.id)).toMatchObject({ plannerTurnId: two });
			expect((await env.storage.machines.get(m1.id))?.plannerSaved).toBeUndefined();
			// A crash before the second turn's client says: it reads back not known, never saved.
			await env.restart("crash");
			await env.runtime.runnersRead();
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ saved: false, savedUnknown: true });
		} finally {
			await env.cleanup();
		}
	});

	it("F1. a Planner whose turn its client said was saved is released after a crash at the usual 10 minutes idle, not held for hours", async () => {
		let env = await poolServer();
		try {
			let { m1, link, session } = await unsavedTurn(env);
			let turn = session.doPromptTurn({
				prompt: "edit files",
				skills: [],
				tools: [],
				emit: () => {},
			});
			let { turn: id } = await link.next("turn");
			link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
			await turn;
			link.send({
				type: "flushed",
				session: "s1",
				turn: id,
				flushed: true,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			await env.restart("crash");
			await m1.reconnect();
			await m1.poll([env.channel.id]);
			let again = await m1.backend(AGENT_FEATURES.portableIdle);
			await again.next("attached");
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "open",
				planner: "idle",
				saved: true,
			});
			env.advance(POOL_RUNNER_RELEASE_MS.windows + 1_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id).vm).not.toBe("open");
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("F2. a spare whose connector still drains after the server's mark is lifted is no VM coming for a document", async () => {
		let env = await poolServer();
		try {
			let spare = await env.connectPool("pool-spare");
			expect(
				(await env.req("POST", `/api/pool/machines/${spare.id}/drain`, {
					login: "member",
					body: {},
				}))
					.status,
			).toBe(204);
			let reconnected = await env.req("POST", "/api/connector/connections", {
				token: spare.token,
				body: { label: "pool-spare", checkouts: [] },
				headers: poolHeaders(true),
			});
			expect(reconnected.status).toBe(200);
			expect(
				(await env.req("DELETE", `/api/pool/machines/${spare.id}/drain`, { login: "member" }))
					.status,
			)
				.toBe(204);
			await env.runtime.plannerAsked(env.channel.id, "chat-retry", "U_member");
			await env.runtime.sweep();
			expect(await env.runtime.runnerStatus(env.channel.id)).toEqual({
				os: "linux",
				phase: "waiting",
				position: 1,
			});
		} finally {
			await env.cleanup();
		}
	});

	it("F3. a build waiting for a runner is starting while a spare that will take it is connected, whether or not the App's reach for its requester was known", async () => {
		let env = await poolServer();
		try {
			await env.connectPool("pool-spare");
			let build = {
				id: "b1",
				user: "U_member",
				repositoryId: env.channel.repositoryId,
				createdAt: new Date(env.now()).toISOString(),
			};
			await env.runtime.pool.asked(build as never, env.channel.id);
			expect(await env.runtime.runnerStatus(env.channel.id)).toEqual({
				os: "linux",
				phase: "starting",
			});
		} finally {
			await env.cleanup();
		}
	});
});

/**
 * F4 (walk Walk_IntegAll.56: Restart, TurnEnd, Loaded, Flush, StopClosing). A Planner's turn
 * ends unsaved, and its runner, its life up, closes and keeps it until it saves. Its client then
 * says that turn is saved. Said on the link that ran the turn, the Planner stops at once and the next
 * turn takes a fresh runner; said on its next link, after a deploy's hand-over, the same.
 */
describe("what a Planner's client says of its last turn on its next link (F4)", () => {
	async function closingWithUnsavedTurn(close = true) {
		let env = await poolServer();
		let doc = env.channel.id;
		let m1 = await env.connectPool("pool-1");
		let m2 = await env.connectPool("pool-2");
		await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
		expect((await m1.poll([])).planners?.map((p: { id: string }) => p.id)).toEqual([doc]);
		let link = await m1.backend(AGENT_FEATURES.portableIdle);
		await link.next("attached");
		await m1.poll([doc]);
		let started = link.next("start").then(start =>
			link.send({ type: "started", session: start.session })
		);
		let session = await env.server.links.at(-1)!.startSession("s1", {
			channelId: doc,
			isolated: false,
		});
		await started;
		let running = session.doPromptTurn({ prompt: "edit", skills: [], tools: [], emit: () => {} });
		let { turn } = await link.next("turn");
		link.send({ type: "turn-end", session: "s1", turn, status: "finished" });
		await running;
		link.send({
			type: "flushed",
			session: "s1",
			turn,
			flushed: false,
			snapshot: null,
			omitted: [{ reason: "uncommitted", path: "a.ts", bytes: 12 }],
		});
		await Bun.sleep(20);
		// Its life is up: the runner closes, and keeps its unsaved Planner until it saves.
		if (close) {
			env.advance(POOL_RUNNER_MAX_LIFE_MS + 60_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "closing", planner: "idle" });
		}
		return { env, doc, m1, m2, link, turn };
	}

	/**
	 * A runner whose Planner's turn ended with its client's word on it still due, then closed as its
	 * life is up.
	 */
	async function closingWithWordDue() {
		let env = await poolServer();
		let doc = env.channel.id;
		let m1 = await env.connectPool("pool-1");
		let m2 = await env.connectPool("pool-2");
		await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
		expect((await m1.poll([])).planners?.map((p: { id: string }) => p.id)).toEqual([doc]);
		let link = await m1.backend(AGENT_FEATURES.portableIdle);
		await link.next("attached");
		await m1.poll([doc]);
		let started = link.next("start").then(start =>
			link.send({ type: "started", session: start.session })
		);
		let session = await env.server.links.at(-1)!.startSession("s1", {
			channelId: doc,
			isolated: false,
		});
		await started;
		let running = session.doPromptTurn({ prompt: "edit", skills: [], tools: [], emit: () => {} });
		let { turn } = await link.next("turn");
		link.send({ type: "turn-end", session: "s1", turn, status: "finished" });
		await running;
		await Bun.sleep(20);
		// Its life is up before its client says whether the turn is saved: it closes and keeps the Planner.
		env.advance(POOL_RUNNER_MAX_LIFE_MS + 60_000);
		await env.req("GET", "/api/pool/demand", { login: "member" });
		expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "closing", planner: "idle" });
		return { env, doc, m1, m2, link, turn, session };
	}

	/** As `closingWithWordDue`, and a turn asked of it: held for that word. */
	async function heldForSaveWord() {
		let closing = await closingWithWordDue();
		let { env, doc, m1, m2 } = closing;
		// A person's next message: held while the word is due, nothing ends, and no other runner is taken.
		await env.runtime.plannerAsked(doc, "chat-send", "U_member");
		await Bun.sleep(20);
		expect(await env.runtime.runnerTurnHeld(doc)).toBe(true);
		await Bun.sleep(20);
		expect(env.runtime.runnerState(m1.id)).toMatchObject({
			vm: "closing",
			planner: "idle",
			stopping: false,
		});
		expect((await m2.poll([])).planners ?? []).toEqual([]);
		return closing;
	}

	it("a turn asked of a closing runner while its Planner's save word is due waits for it: the save lands, the Planner stops, and the turn takes a fresh runner", async () => {
		let { env, doc, m1, m2, link, turn } = await heldForSaveWord();
		try {
			link.send({
				type: "flushed",
				session: "s1",
				turn,
				flushed: true,
				snapshot: "snap-1",
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id).planner).not.toBe("idle");
			expect(env.resumed).toEqual([]);
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			expect((await m2.poll([])).planners?.map((p: { id: string }) => p.id)).toEqual([doc]);
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("a turn held for a closing runner's save word runs there once its client says the turn isn't saved: the line is woken", async () => {
		let { env, doc, m1, link, turn } = await heldForSaveWord();
		try {
			link.send({
				type: "flushed",
				session: "s1",
				turn,
				flushed: false,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.resumed).toEqual([doc]);
			expect(await env.runtime.runnerTurnHeld(doc)).toBe(false);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "closing",
				planner: "idle",
				stopping: false,
			});
			expect(env.server.attachments.attached(doc)).toBe(true);
		} finally {
			await env.cleanup();
		}
	});

	it("a turn held for a closing runner's save word runs there once the wait passes with no word: the line is woken once", async () => {
		let { env, doc, m1 } = await heldForSaveWord();
		try {
			env.advance(POOL_RUNNER_SAVE_WAIT_MS - 1_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.resumed).toEqual([]);
			expect(await env.runtime.runnerTurnHeld(doc)).toBe(true);
			env.advance(2_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.resumed).toEqual([doc]);
			expect(await env.runtime.runnerTurnHeld(doc)).toBe(false);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "closing",
				planner: "idle",
				stopping: false,
			});
		} finally {
			await env.cleanup();
		}
	});

	it("a line told to wait for a closing runner's save word is woken though the wait passes before its turn is asked of the runner", async () => {
		let { env, doc, m1 } = await closingWithWordDue();
		try {
			// The line's check answers held while the word is due; what it asks of the runner then waits
			// for the pool, and the wait passes meanwhile.
			let free!: () => void;
			let pool = env.runtime.connections.locked("pool", () => new Promise<void>(go => free = go));
			expect(await env.runtime.runnerTurnHeld(doc, "U_member")).toBe(true);
			env.advance(POOL_RUNNER_SAVE_WAIT_MS + 1_000);
			free();
			await pool;
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.resumed).toEqual([doc]);
			expect(await env.runtime.runnerTurnHeld(doc)).toBe(false);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "closing", planner: "idle" });
		} finally {
			await env.cleanup();
		}
	});

	it("wakes a document whose check alone was held for a closing runner's save word, with no turn asked, as a Build press's is", async () => {
		let { env, doc, link, turn } = await closingWithWordDue();
		try {
			expect(await env.runtime.runnerTurnHeld(doc)).toBe(true);
			link.send({
				type: "flushed",
				session: "s1",
				turn,
				flushed: false,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.resumed).toEqual([doc]);
			expect(await env.runtime.runnerTurnHeld(doc)).toBe(false);
		} finally {
			await env.cleanup();
		}
	});

	it("wakes a document whose turn was refused its start on a closing runner while its Planner's save word was due", async () => {
		let { env, doc, link, turn, session } = await closingWithWordDue();
		try {
			await expect(
				session.doPromptTurn({ prompt: "more", skills: [], tools: [], emit: () => {} }),
			).rejects.toThrow();
			link.send({
				type: "flushed",
				session: "s1",
				turn,
				flushed: false,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.resumed).toEqual([doc]);
		} finally {
			await env.cleanup();
		}
	});

	it("wakes a check held for a closing runner's save word when the next turn starts after the wait passed, before any settle", async () => {
		let { env, doc, link, session } = await closingWithWordDue();
		try {
			expect(await env.runtime.runnerTurnHeld(doc)).toBe(true);
			env.advance(POOL_RUNNER_SAVE_WAIT_MS + 1_000);
			let running = session.doPromptTurn({ prompt: "more", skills: [], tools: [], emit: () => {} });
			let { turn } = await link.next("turn");
			expect(env.resumed).toEqual([doc]);
			link.send({ type: "turn-end", session: "s1", turn, status: "finished" });
			await running;
			await Bun.sleep(20);
		} finally {
			await env.cleanup();
		}
	});

	it("lets a check held for a runner's save word go once that save lands: a later runner's own wait wakes nothing", async () => {
		let { env, doc, m1, m2, link, turn } = await closingWithWordDue();
		try {
			expect(await env.runtime.runnerTurnHeld(doc)).toBe(true);
			link.send({
				type: "flushed",
				session: "s1",
				turn,
				flushed: true,
				snapshot: "snap-1",
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id).planner).not.toBe("idle");
			// The document's next runner: its Planner runs a turn, and its client's word on it says unsaved.
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			expect((await m2.poll([])).planners?.map((p: { id: string }) => p.id)).toEqual([doc]);
			let next = await m2.backend(AGENT_FEATURES.portableIdle);
			await next.next("attached");
			await m2.poll([doc]);
			let started = next.next("start").then(start =>
				next.send({ type: "started", session: start.session })
			);
			let session = await env.server.links.at(-1)!.startSession("s2", {
				channelId: doc,
				isolated: false,
			});
			await started;
			let running = session.doPromptTurn({ prompt: "edit", skills: [], tools: [], emit: () => {} });
			let { turn: later } = await next.next("turn");
			next.send({ type: "turn-end", session: "s2", turn: later, status: "finished" });
			await running;
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m2.id).saveWordDue).toBeDefined();
			next.send({
				type: "flushed",
				session: "s2",
				turn: later,
				flushed: false,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m2.id).saveWaitDone).toBe(true);
			expect(env.resumed).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("tells the pool's scaler why a closing runner closes, before it is spent", async () => {
		let { env, m1 } = await closingWithUnsavedTurn(false);
		try {
			let view = async () => {
				let demand = await (await env.req("GET", "/api/pool/demand", { login: "member" })).json();
				return demand.machines.find((machine: { id: string }) => machine.id === m1.id);
			};
			expect((await view()).closeWhy).toBeUndefined();
			// Its life is up: it closes, keeping its unsaved Planner until it saves, and says why.
			env.advance(POOL_RUNNER_MAX_LIFE_MS + 60_000);
			expect(await view()).toMatchObject({
				closing: true,
				spent: false,
				closeWhy: "max-life",
				unsavedPlanner: true,
			});
			expect(env.runtime.runnerState(m1.id).vm).toBe("closing");
		} finally {
			await env.cleanup();
		}
	});

	it("said on the link that ran the turn, the Planner stops and the next turn takes a fresh runner", async () => {
		let { env, doc, m1, m2, link, turn } = await closingWithUnsavedTurn();
		try {
			link.send({
				type: "flushed",
				session: "s1",
				turn,
				flushed: true,
				snapshot: "snap-1",
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id).planner).not.toBe("idle");
			expect(await env.runtime.runnerTurnHeld(doc)).toBe(false);
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			expect((await m2.poll([])).planners?.map((p: { id: string }) => p.id)).toEqual([doc]);
		} finally {
			await env.cleanup();
		}
	});

	it("said on its next link after a hand-over, the same: the Planner stops, and once the new process has recovered, the next turn takes a fresh runner", async () => {
		let { env, doc, m1, m2, link, turn } = await closingWithUnsavedTurn();
		try {
			// A deploy's hand-over: the old process's links close, and the client attaches again to the new one.
			await env.restart("handover");
			link.socket.close();
			await m1.reconnect();
			await m2.reconnect();
			await m1.poll([doc]);
			let next = await m1.backend(AGENT_FEATURES.portableIdle);
			await next.next("attached");
			await env.req("GET", "/api/pool/demand", { login: "member" });
			// The snapshot is committed now: the client says the turn it ran last is saved.
			next.send({
				type: "flushed",
				session: "s1",
				turn,
				flushed: true,
				snapshot: "snap-1",
				omitted: [],
			});
			await Bun.sleep(20);
			expect(env.runtime.runnerState(m1.id).planner).not.toBe("idle");
			expect(await env.runtime.runnerTurnHeld(doc)).toBe(false);
			expect((await env.storage.machines.get(m1.id))?.plannerSaved).toBe(true);
			// What ran on the old runner may be adopted until the recovery time is up; then it is spent.
			env.advance(POOL_RUNNER_RECOVERY_MS + 1_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			expect((await m2.poll([])).planners?.map((p: { id: string }) => p.id)).toEqual([doc]);
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("saved before a hand-over, the Planner may still give its room on its next link (portable)", async () => {
		let { env, doc, m1, link, turn } = await closingWithUnsavedTurn(false);
		try {
			link.send({
				type: "flushed",
				session: "s1",
				turn,
				flushed: true,
				snapshot: "snap-1",
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.server.attachments.portable(doc)).toBe(true);
			await env.restart("handover");
			link.socket.close();
			await m1.reconnect();
			await m1.poll([doc]);
			let next = await m1.backend(AGENT_FEATURES.portableIdle);
			await next.next("attached");
			await env.req("GET", "/api/pool/demand", { login: "member" });
			// Storage said saved, and the runner reads it back so: its client's link says the same.
			expect(env.runtime.runnerState(m1.id).saved).toBe(true);
			expect(env.server.attachments.portable(doc)).toBe(true);
		} finally {
			await env.cleanup();
		}
	});
});

/**
 * A turn's check and its send are apart: its link asks whether it may start, stores its start, and
 * pays for it before it sends it. Its runner may close in between (its life is up, or its
 * document's OS changes). The check and the turn's start are one step of the runner, so a turn
 * let through is running there from then: a close keeps it to its end (F5).
 */
describe("a runner that closes between a turn's check and its send (F5)", () => {
	/** A Planner on `pool-1` whose second turn's start is stored slowly, until `release`. */
	async function slowSecondStart() {
		let env = await poolServer();
		let gate: PromiseWithResolvers<void> | undefined;
		let reached = Promise.withResolvers<void>();
		let write = env.storage.machines.plannerRecord.bind(env.storage.machines);
		let armed = false;
		env.storage.machines.plannerRecord = async (...args) => {
			let [, , record] = args;
			// A turn's start: its id, its saved state not known.
			let begins = record.plannerTurnId !== undefined && record.plannerSaved === undefined;
			if (armed && begins && !gate) {
				gate = Promise.withResolvers<void>();
				reached.resolve();
				await gate.promise;
			}
			return write(...args);
		};
		await env.connectPool("pool-2");
		let { m1, link, session } = await unsavedTurn(env);
		let first = session.doPromptTurn({ prompt: "one", skills: [], tools: [], emit: () => {} });
		let { turn: one } = await link.next("turn");
		return {
			env,
			m1,
			link,
			one,
			end: async (flushed: boolean) => {
				link.send({ type: "turn-end", session: "s1", turn: one, status: "finished" });
				await first;
				link.send({
					type: "flushed",
					session: "s1",
					turn: one,
					flushed,
					snapshot: flushed ? "snap-1" : null,
					omitted: flushed ? [] : [{ reason: "uncommitted", path: "a.ts", bytes: 12 }],
				});
				await Bun.sleep(20);
				await env.req("GET", "/api/pool/demand", { login: "member" });
			},
			/** The second turn is asked; its check lets it, and its start's write waits. */
			second: async () => {
				armed = true;
				let asked = session.doPromptTurn({ prompt: "two", skills: [], tools: [], emit: () => {} });
				await reached.promise;
				return {
					release: async () => {
						gate!.resolve();
						await asked;
						return (await link.next("turn")).turn;
					},
				};
			},
		};
	}

	it("a turn let through before its runner's life was up runs, its Planner kept while it does", async () => {
		let { env, m1, link, end, second } = await slowSecondStart();
		try {
			await end(true);
			expect(env.runtime.runnerState(m1.id).saved).toBe(true);
			let two = await second();
			// Meanwhile its life is up, and a settle tells it: it closes, keeping the turn under way.
			env.advance(POOL_RUNNER_MAX_LIFE_MS + 60_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "closing",
				planner: "running-turn",
			});
			let turn = await two.release();
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "closing",
				planner: "running-turn",
				stopping: false,
				pending: [],
			});
			expect(env.server.attachments.busy(env.channel.id)).toBe(true);
			// It ends saved: its Planner stops there then, and nothing was lost.
			link.send({ type: "turn-end", session: "s1", turn, status: "finished" });
			link.send({
				type: "flushed",
				session: "s1",
				turn,
				flushed: true,
				snapshot: "snap-2",
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id).planner).not.toBe("running-turn");
			expect(env.runtime.runnerState(m1.id).planner).not.toBe("idle");
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("with its last turn unsaved, a turn let through before its runner closed is never stopped while it runs, nor its Planner after it ends unsaved", async () => {
		let { env, m1, link, end, second } = await slowSecondStart();
		try {
			// The first turn runs until five minutes before the runner's life is up, and ends unsaved.
			env.advance(POOL_RUNNER_MAX_LIFE_MS - 5 * 60_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			await end(false);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ planner: "idle", saved: false });
			let two = await second();
			env.advance(6 * 60_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "closing",
				planner: "running-turn",
			});
			let turn = await two.release();
			// An hour on, the second still runs, and keeps its Planner.
			env.advance(55 * 60_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				planner: "running-turn",
				stopping: false,
				pending: [],
			});
			expect(env.notices).toEqual([]);
			// It ends unsaved: the bound counts from then, and it drops only past it, saying so.
			link.send({ type: "turn-end", session: "s1", turn, status: "finished" });
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ planner: "idle", saved: false });
			// However long it waits, it drops nothing it hadn't saved: its runner keeps it.
			env.advance(2 * POOL_RUNNER_MAX_LIFE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.notices).toEqual([]);
			expect(env.runtime.runnerState(m1.id).stopping).toBe(false);
		} finally {
			await env.cleanup();
		}
	});
});

/**
 * A background job's turn runs on the Planner's link, in a session of its own (`isolated`), with
 * files of its own there: it is held on a runner that closes, as every turn is, but it is none of
 * the Planner's turns. Its files are unsaved from its start until its own word says they are saved:
 * not its end, not the Planner's word on its own turn, not a restart, nor a new Planner turn make
 * them so. Until then the Planner isn't saved (M1, and the walks' background jobs).
 */
describe("a background job's files on a runner", () => {
	/** A Planner on `pool-1` whose own turn ended, said saved or not (none: not yet). */
	async function plannerWithJob(said?: boolean) {
		let env = await poolServer();
		let { m1, link, session } = await unsavedTurn(env);
		let running = session.doPromptTurn({ prompt: "hi", skills: [], tools: [], emit: () => {} });
		let { turn: own } = await link.next("turn");
		link.send({ type: "turn-end", session: "s1", turn: own, status: "finished" });
		await running;
		let flushed = (session: string, turn: string, flushed: boolean) =>
			link.send({
				type: "flushed",
				session,
				turn,
				flushed,
				snapshot: flushed ? "snap" : null,
				omitted: flushed ? [] : [{ reason: "uncommitted", path: "job.ts", bytes: 5 }],
			});
		if (said !== undefined) flushed("s1", own, said);
		await Bun.sleep(20);
		let started = link.next("start").then(start =>
			link.send({ type: "started", session: start.session })
		);
		let job = await env.server.links.at(-1)!.startSession("job-1", {
			channelId: env.channel.id,
			isolated: true,
		});
		await started;
		/** A turn of the job runs and ends; its word comes as `said` says (none: not yet). */
		let jobTurn = async (said?: boolean) => {
			let running = job.doPromptTurn({ prompt: "job", skills: [], tools: [], emit: () => {} });
			let { turn } = await link.next("turn");
			link.send({ type: "turn-end", session: "job-1", turn, status: "finished" });
			await running;
			if (said !== undefined) flushed("job-1", turn, said);
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			return turn;
		};
		/**
		 * The document comes to need what its machine lacks: its runner closes, and an idle saved
		 * Planner stops at once.
		 */
		let close = async () => {
			await env.req("PUT", `/api/documents/${env.channel.id}/needs`, {
				login: "member",
				body: { needs: ["tool:cuda"] },
			});
			await env.req("GET", "/api/pool/demand", { login: "member" });
		};
		return { env, m1, link, own, flushed, jobTurn, close };
	}

	it("keeps a job's turn running while its link runs it, and, for a client that never says its files are saved, stops counting it as running once it ends, though its runner still counts its files unsaved", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			// A client without `portable-idle`: it never says whether a turn's files are saved.
			let link = await m1.backend();
			await link.next("attached");
			await m1.poll([env.channel.id]);
			let started = link.next("start").then(start =>
				link.send({ type: "started", session: start.session })
			);
			let job = await env.server.links.at(-1)!.startSession("job-1", {
				channelId: env.channel.id,
				isolated: true,
			});
			await started;
			let running = job.doPromptTurn({ prompt: "job", skills: [], tools: [], emit: () => {} });
			let { turn } = await link.next("turn");
			// What keeps the login the job rests on: while the job runs, its link says so.
			let rest = {
				work: plannerWork(env.channel.id),
				restId: "rest",
				turn: { session: "job-1", turn },
			};
			let runs = () =>
				plannerWorkRunning(
					env.server.attachments,
					(channelId, turn) => env.runtime.runnerUnsaved(channelId, turn),
					rest,
				);
			expect(runs()).toBe(true);
			link.send({ type: "turn-end", session: "job-1", turn, status: "finished" });
			await running;
			await Bun.sleep(20);
			// Its runner still counts the job's files as not known saved, as before.
			expect((await env.storage.machines.get(m1.id))?.plannerJobs).toEqual({ "job-1": turn });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ saved: false });
			// But the login it rested on isn't kept for them: once it ends, nothing says it runs, and its
			// rest goes with the sweep.
			expect(env.runtime.runnerUnsaved(env.channel.id, { session: "job-1", turn })).toBe(false);
			expect(runs()).toBe(false);
		} finally {
			await env.cleanup();
		}
	});

	it("leaves the Planner's own turn as stored, and only the job's own word makes its files saved", async () => {
		let { env, m1, own, flushed, jobTurn } = await plannerWithJob(true);
		try {
			expect(await env.storage.machines.get(m1.id)).toMatchObject({
				plannerSaved: true,
				plannerTurnId: own,
			});
			let clean = await jobTurn(true);
			// The Planner's own word stays as stored; the job's own word made its files saved.
			let stored = await env.storage.machines.get(m1.id);
			expect(stored).toMatchObject({ plannerTurnId: own, plannerSaved: true });
			expect(stored?.plannerJobs).toBeUndefined();
			expect(env.server.attachments.portable(env.channel.id)).toBe(true);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ planner: "idle", saved: true });
			// A word of an older turn of the job says nothing.
			let dirty = await jobTurn(false);
			flushed("job-1", clean, true);
			await Bun.sleep(20);
			expect(await env.storage.machines.get(m1.id)).toMatchObject({
				plannerTurnId: own,
				plannerSaved: true,
				plannerJobs: { "job-1": dirty },
			});
			expect(env.server.attachments.portable(env.channel.id)).toBe(false);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ planner: "idle", saved: false });
		} finally {
			await env.cleanup();
		}
	});

	it("keeps a job's turn counting as running, for a client that says when files are saved, until it says so", async () => {
		let { env, flushed, jobTurn } = await plannerWithJob(true);
		try {
			let turn = await jobTurn();
			expect(env.runtime.runnerUnsaved(env.channel.id, { session: "job-1", turn })).toBe(true);
			flushed("job-1", turn, true);
			await Bun.sleep(20);
			expect(env.runtime.runnerUnsaved(env.channel.id, { session: "job-1", turn })).toBe(false);
		} finally {
			await env.cleanup();
		}
	});

	it("keeps a job started by a client that says when files are saved counting as running, though the client comes back without saying so", async () => {
		let { env, m1, link, jobTurn } = await plannerWithJob(true);
		try {
			let turn = await jobTurn();
			expect(env.runtime.runnerUnsaved(env.channel.id, { session: "job-1", turn })).toBe(true);
			// Its client comes back on a link that doesn't offer `portable-idle`: the job's files, as it
			// left them, are still not known saved.
			link.socket.close();
			await Bun.sleep(20);
			let again = await m1.backend();
			await again.next("attached");
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerUnsaved(env.channel.id, { session: "job-1", turn })).toBe(true);
		} finally {
			await env.cleanup();
		}
	});

	it("keeps a job started by a client that says when files are saved counting as running across a hand-over, while its client isn't back to say so", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let link = await m1.backend(
				`${AGENT_FEATURES.portableIdle}, ${AGENT_FEATURES.resumableSessions}`,
			);
			await link.next("attached");
			await m1.poll([env.channel.id]);
			let open = (id: string, planner: RemotePlanner) => {
				let started = link.next("start").then(start =>
					link.send({ type: "started", session: start.session })
				);
				return Promise.all([env.server.links.at(-1)!.startSession(id, planner), started]);
			};
			// The Planner waits on a question nobody answers: the hand-over keeps its session.
			let unanswered = (...args: unknown[]) =>
				new Promise((_, reject) => {
					let { signal } = args.at(-1) as { signal: AbortSignal };
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			await open("s1", {
				channelId: env.channel.id,
				isolated: false,
				humanInput: () =>
					({
						confirm: unanswered,
						select: unanswered,
						input: unanswered,
						editor: unanswered,
						questionnaire: unanswered,
					}) as never,
			});
			link.send({
				type: "input-request",
				request: "ask-1",
				session: "s1",
				input: { method: "confirm", title: "Go on?", message: "The job is done." },
			});
			let [job] = await open("job-1", { channelId: env.channel.id, isolated: true });
			let running = job.doPromptTurn({ prompt: "job", skills: [], tools: [], emit: () => {} });
			let { turn } = await link.next("turn");
			link.send({ type: "turn-end", session: "job-1", turn, status: "finished" });
			await running;
			await Bun.sleep(20);
			// A deploy's hand-over before the client says whether the job's files are saved: the new
			// process rebuilds the client's sessions on a link that stands in for it until it is back,
			// which doesn't carry what the client offered. The files are still not known saved.
			await env.restart("handover");
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.server.attachments.attached(env.channel.id)).toBe(false);
			expect(env.server.attachments.waiting(env.channel.id)).toBe(true);
			expect(env.runtime.runnerUnsaved(env.channel.id, { session: "job-1", turn })).toBe(true);
		} finally {
			await env.cleanup();
		}
	});

	it("counts a job of a client that never says its files are saved as pending again after a restart, which doesn't know how it started", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let link = await m1.backend();
			await link.next("attached");
			await m1.poll([env.channel.id]);
			let started = link.next("start").then(start =>
				link.send({ type: "started", session: start.session })
			);
			let job = await env.server.links.at(-1)!.startSession("job-1", {
				channelId: env.channel.id,
				isolated: true,
			});
			await started;
			let running = job.doPromptTurn({ prompt: "job", skills: [], tools: [], emit: () => {} });
			let { turn } = await link.next("turn");
			link.send({ type: "turn-end", session: "job-1", turn, status: "finished" });
			await running;
			await Bun.sleep(20);
			expect(env.runtime.runnerUnsaved(env.channel.id, { session: "job-1", turn })).toBe(false);
			await env.restart("crash");
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerUnsaved(env.channel.id, { session: "job-1", turn })).toBe(true);
		} finally {
			await env.cleanup();
		}
	});

	it("a job that ended before its word leaves the Planner unsaved: a closing runner keeps it, however long, dropping nothing", async () => {
		let { env, m1, jobTurn, close } = await plannerWithJob(true);
		try {
			await jobTurn();
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ planner: "idle", saved: false });
			await close();
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "closing",
				planner: "idle",
				stopping: false,
			});
			// However long it waits, it drops nothing it hadn't saved: its runner keeps it.
			env.advance(2 * POOL_RUNNER_MAX_LIFE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.notices).toEqual([]);
			expect(env.runtime.runnerState(m1.id).stopping).toBe(false);
		} finally {
			await env.cleanup();
		}
	});

	it("the Planner's late word on its own turn doesn't make a job's unsaved files saved", async () => {
		let { env, m1, own, flushed, jobTurn, close } = await plannerWithJob();
		try {
			let job = await jobTurn(false);
			flushed("s1", own, true);
			await Bun.sleep(20);
			// Its own word is kept; the Planner isn't saved while the job's files aren't.
			expect(await env.storage.machines.get(m1.id)).toMatchObject({
				plannerSaved: true,
				plannerJobs: { "job-1": job },
			});
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ planner: "idle", saved: false });
			await close();
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "closing", planner: "idle" });
			expect(env.notices).toEqual([]);
			// Nor is it read back saved after a restart.
			await env.restart("crash");
			await env.runtime.runnersRead();
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ saved: false, savedUnknown: true });
		} finally {
			await env.cleanup();
		}
	});

	it("a job's unsaved files outlast a crash and a new Planner turn: the Planner is saved only once the job says so", async () => {
		let { env, m1, jobTurn } = await plannerWithJob(true);
		try {
			let job = await jobTurn();
			await env.restart("crash");
			await m1.reconnect();
			await m1.poll([env.channel.id]);
			let next = await m1.backend(AGENT_FEATURES.portableIdle);
			await next.next("attached");
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ planner: "idle", saved: false });
			expect(env.server.attachments.portable(env.channel.id)).toBe(false);
			// A new Planner turn, said saved, leaves the job's files as they were.
			let started = next.next("start").then(start =>
				next.send({ type: "started", session: start.session })
			);
			let session = await env.server.links.at(-1)!.startSession("s2", {
				channelId: env.channel.id,
				isolated: false,
			});
			await started;
			let running = session.doPromptTurn({ prompt: "more", skills: [], tools: [], emit: () => {} });
			let { turn } = await next.next("turn");
			next.send({ type: "turn-end", session: "s2", turn, status: "finished" });
			await running;
			next.send({
				type: "flushed",
				session: "s2",
				turn,
				flushed: true,
				snapshot: "s",
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.server.attachments.portable(env.channel.id)).toBe(false);
			expect(env.runtime.runnerState(m1.id).saved).toBe(false);
			expect(await env.storage.machines.get(m1.id)).toMatchObject({
				plannerJobs: { "job-1": job },
			});
			// The job's own word, on this link, makes them saved.
			next.send({
				type: "flushed",
				session: "job-1",
				turn: job,
				flushed: true,
				snapshot: "j",
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.server.attachments.portable(env.channel.id)).toBe(true);
			expect(env.runtime.runnerState(m1.id).saved).toBe(true);
			// Stored so: a restart reads it back saved.
			let stored = await env.storage.machines.get(m1.id);
			expect(stored).toMatchObject({ plannerTurnId: turn, plannerSaved: true });
			expect(stored?.plannerJobs).toBeUndefined();
			await env.restart("crash");
			await env.runtime.runnersRead();
			expect(env.runtime.runnerState(m1.id).saved).toBe(true);
			expect(env.runtime.runnerState(m1.id).savedUnknown).toBeUndefined();
		} finally {
			await env.cleanup();
		}
	});

	it("a job's clean word on a Planner that has run no turn of its own since it was placed makes it saved: a closing runner stops it at once, with no note", async () => {
		let env = await poolServer();
		try {
			let { m1, link } = await unsavedTurn(env);
			let started = link.next("start").then(start =>
				link.send({ type: "started", session: start.session })
			);
			let job = await env.server.links.at(-1)!.startSession("job-1", {
				channelId: env.channel.id,
				isolated: true,
			});
			await started;
			let running = job.doPromptTurn({ prompt: "job", skills: [], tools: [], emit: () => {} });
			let { turn } = await link.next("turn");
			link.send({ type: "turn-end", session: "job-1", turn, status: "finished" });
			await running;
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			// The document comes to need what its machine lacks: the runner closes, and keeps its Planner
			// while the job's files aren't known saved.
			await env.req("PUT", `/api/documents/${env.channel.id}/needs`, {
				login: "member",
				body: { needs: ["tool:cuda"] },
			});
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "closing",
				planner: "idle",
				saved: false,
			});
			link.send({
				type: "flushed",
				session: "job-1",
				turn,
				flushed: true,
				snapshot: "job",
				omitted: [],
			});
			await Bun.sleep(20);
			let stored = await env.storage.machines.get(m1.id);
			expect(stored).toMatchObject({ plannerSaved: true });
			expect(stored?.plannerJobs).toBeUndefined();
			expect(env.runtime.runnerState(m1.id).planner).not.toBe("idle");
			env.advance(2 * POOL_RUNNER_MAX_LIFE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("a clean job after a saved Planner turn is read back saved after a crash: its runner is released at the usual 10 minutes idle", async () => {
		let { env, m1, own, jobTurn } = await plannerWithJob(true);
		try {
			await jobTurn(true);
			expect(await env.storage.machines.get(m1.id)).toMatchObject({
				plannerTurnId: own,
				plannerSaved: true,
			});
			await env.restart("crash");
			await env.runtime.runnersRead();
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ saved: true });
			expect(env.runtime.runnerState(m1.id).savedUnknown).toBeUndefined();
			await m1.reconnect();
			await m1.poll([env.channel.id]);
			let next = await m1.backend(AGENT_FEATURES.portableIdle);
			await next.next("attached");
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.server.attachments.portable(env.channel.id)).toBe(true);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "open",
				planner: "idle",
				saved: true,
			});
			env.advance(POOL_RUNNER_RELEASE_MS.windows + 1_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id).vm).not.toBe("open");
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});
});

/**
 * What the server keeps of a runner's Planner's turns mirrors storage: it changes only once storage
 * took the change, so a write that fails leaves both as they were (L2).
 */
describe("a runner's Planner record when storage fails", () => {
	it("keeps what storage has when a word that the turn saved can't be stored: the next link is told it isn't known", async () => {
		let env = await poolServer();
		try {
			let { m1, link, session } = await unsavedTurn(env);
			let running = session.doPromptTurn({ prompt: "hi", skills: [], tools: [], emit: () => {} });
			let { turn } = await link.next("turn");
			link.send({ type: "turn-end", session: "s1", turn, status: "finished" });
			await running;
			env.storage.machines.plannerRecord = async () => {
				throw new Error("DB down");
			};
			link.send({
				type: "flushed",
				session: "s1",
				turn,
				flushed: true,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			expect((await env.storage.machines.get(m1.id))?.plannerSaved).toBeUndefined();
			expect(await env.runtime.runnerSaving(env.channel.id, m1.id)).toEqual({ lastTurn: { turn } });
		} finally {
			await env.cleanup();
		}
	});
});

describe("what the server's log says of a runner", () => {
	/** What the log says of runners: each line, as said. */
	let runnerLines = (said: { mock: { calls: unknown[][] } }) =>
		said.mock.calls.map(call => String(call[0])).filter(line =>
			line.startsWith("chopin: pool runner ")
		);
	/** A line names the machine, the document and why, and spans: nothing else, no token. */
	let plain = (lines: string[]) => {
		for (let line of lines) {
			expect(line).toMatch(
				/^chopin: pool runner (?:closed machine=[\w-]+ document=[\w-]+ reason=[a-z-]+ leased=\d+s attached=(?:\d+s|never)|notice machine=[\w-]+ document=[\w-]+ notice=[a-z-]+(?: reason=[a-z-]+)?)$/,
			);
			expect(maskedTokens(line)).toBe(line);
		}
	};

	it("says once why a runner closed, how long after its lease and its Planner's attach", async () => {
		let env = await poolServer();
		let said = spyOn(console, "info").mockImplementation(() => {});
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			env.advance(60_000);
			let link = await m1.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await m1.poll([doc]);
			env.advance(POOL_RUNNER_RELEASE_MS.windows + 1_000);
			await m1.poll([doc]).catch(() => {});
			for (let i = 0; i < 3; i++) {
				env.advance(15_000);
				await env.req("GET", "/api/pool/demand", { login: "member" });
			}
			let lines = runnerLines(said);
			expect(lines).toEqual([
				`chopin: pool runner closed machine=${m1.id} document=${doc} reason=idle leased=${
					Math.round((60_000 + POOL_RUNNER_RELEASE_MS.windows + 1_000) / 1_000)
				}s attached=${Math.round((POOL_RUNNER_RELEASE_MS.windows + 1_000) / 1_000)}s`,
			]);
			plain(lines);
		} finally {
			said.mockRestore();
			await env.cleanup();
		}
	});

	it("tells the pool's scaler why a runner closed: start-deadline for a Planner that never attached, idle for one released; an open runner, and a spent one read back after a hand-over, say nothing", async () => {
		let env = await poolServer();
		let said = spyOn(console, "info").mockImplementation(() => {});
		try {
			let doc = env.channel.id;
			let missed = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await missed.poll([])).planners).toHaveLength(1);
			let view = async (id: string) => {
				let demand = await (await env.req("GET", "/api/pool/demand", { login: "member" })).json();
				return demand.machines.find((machine: { id: string }) => machine.id === id);
			};
			expect((await view(missed.id)).closeWhy).toBeUndefined();
			env.advance(POOL_RUNNER_START_DEADLINE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(await view(missed.id)).toMatchObject({ spent: true, closeWhy: "start-deadline" });

			let released = await env.connectPool("pool-2");
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			expect((await released.poll([])).planners).toHaveLength(1);
			let link = await released.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await released.poll([doc]);
			expect(await view(released.id)).toMatchObject({ leased: true, spent: false });
			expect((await view(released.id)).closeWhy).toBeUndefined();
			env.advance(POOL_RUNNER_RELEASE_MS.windows + 1_000);
			await released.poll([doc]).catch(() => {});
			for (let i = 0; i < 3; i++) {
				env.advance(15_000);
				await env.req("GET", "/api/pool/demand", { login: "member" });
			}
			expect(await view(released.id)).toMatchObject({ spent: true, closeWhy: "idle" });

			// A deploy's hand-over: the new process reads the spent runners back from storage, which keeps no reason.
			await env.restart("handover");
			await released.reconnect();
			let readBack = await view(missed.id);
			expect(readBack.spent).toBe(true);
			expect(readBack.closeWhy).toBeUndefined();
		} finally {
			said.mockRestore();
			await env.cleanup();
		}
	});

	it("says a Planner that never attached missed its start: the close, and what its people were told", async () => {
		let env = await poolServer();
		let said = spyOn(console, "info").mockImplementation(() => {});
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			env.advance(POOL_RUNNER_START_DEADLINE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			await env.req("GET", "/api/pool/demand", { login: "member" });
			let lines = runnerLines(said);
			expect(lines).toEqual([
				`chopin: pool runner notice machine=${m1.id} document=${doc} notice=start-deadline`,
				`chopin: pool runner closed machine=${m1.id} document=${doc} reason=start-deadline leased=${
					POOL_RUNNER_START_DEADLINE_MS / 1_000
				}s attached=never`,
			]);
			plain(lines);
		} finally {
			said.mockRestore();
			await env.cleanup();
		}
	});
});

describe("a Planner that never starts on its runner", () => {
	it("Retry on a session that couldn't start (chat:wake) asks for it again with no message: a spare's next poll takes it, and asking twice takes one machine", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				doc,
			]);
			env.advance(POOL_RUNNER_START_DEADLINE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			let m2 = await env.connectPool("pool-2");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m2.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				doc,
			]);
			env.advance(POOL_RUNNER_START_DEADLINE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			// Two missed starts in a row: it waits for someone to ask, and a spare takes nothing.
			let m3 = await env.connectPool("pool-3");
			await env.runtime.plannerSeen(doc);
			expect(await m3.poll([])).toEqual({ waiting: true });
			// Retry is chat:wake: the document has no Planner attached, so its machine is asked again.
			let deps = {
				attachments: { status: () => ({ state: "none" }) as const },
				experiments: env.runtime,
			};
			expect(await wakePlanner(doc, deps, "U_member")).toEqual({ asked: true });
			// Pressed again before anything changed, it asks for the same session, not a second machine.
			expect(await wakePlanner(doc, deps, "U_member")).toEqual({ asked: true });
			expect((await m3.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				doc,
			]);
			let m4 = await env.connectPool("pool-4");
			expect((await m4.poll([])).planners ?? []).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("closes the runner at its start deadline, which is spent, and a spare's next poll takes its document; after two in a row, it waits until someone asks again", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				doc,
			]);
			// Its backend never attaches.
			env.advance(POOL_RUNNER_START_DEADLINE_MS - 1_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id).vm).toBe("open");
			env.advance(1_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "spent",
				closeWhy: "start-deadline",
			});
			expect(env.notices.map(([, text]) => text)).toEqual([
				"This session didn't connect to its machine within 10 minutes, so it moved to another one.",
			]);
			let m2 = await env.connectPool("pool-2");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m2.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				doc,
			]);
			// Again: it takes no third machine until someone asks for it, and its status says why.
			env.advance(POOL_RUNNER_START_DEADLINE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m2.id).vm).toBe("spent");
			let m3 = await env.connectPool("pool-3");
			await env.runtime.plannerSeen(doc);
			expect(await m3.poll([])).toEqual({ waiting: true });
			expect(await env.runtime.plannerStarting(doc)).toMatchObject({
				pool: true,
				failure: {
					attempts: 2,
					reason: "It didn't start on 2 machines in a row",
					code: "start-stalled",
				},
			});
			// Where it is placed says it can't start on the pool, never that it waits for a machine.
			let placed =
				await (await env.req("GET", `/api/documents/${doc}/machine`, { login: "member" }))
					.json();
			expect(placed.planner).toMatchObject({ state: "starting", pool: true });
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			expect((await m3.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				doc,
			]);
		} finally {
			await env.cleanup();
		}
	});
});

/** A document of the test's own, in the same repository as its channel. */
async function document(env: Awaited<ReturnType<typeof poolServer>>, title: string) {
	let id = crypto.randomUUID();
	await env.storage.channels.create({
		id,
		repositoryId: env.channel.repositoryId,
		repositoryOwner: env.channel.repositoryOwner,
		repositoryName: env.channel.repositoryName,
		title,
		createdBy: "U_member",
		now: new Date(env.now()),
	});
	return id;
}

/** The pool machine's connector says the Planner backend for `doc` exited before it attached. */
function startFailed(
	env: Awaited<ReturnType<typeof poolServer>>,
	machine: { token: string },
	doc: string,
	attempts = PLANNER_FAILURE_SHOWN_AT,
	reason = "other",
) {
	return env.req("POST", "/api/connector/planner/failure", {
		token: machine.token,
		body: { document: doc, failure: { attempts, how: "exit 1", reason, at: 1 } },
	});
}

describe("a Planner whose backend fails to start on its runner", () => {
	it("closes the runner at once once it failed twice in a row, as its start deadline would, and a spare's next poll takes its document", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				doc,
			]);
			// One exit may be a blip its connector's next try gets past: the runner stays.
			expect((await startFailed(env, m1, doc, 1)).status).toBe(200);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", planner: "starting" });
			expect((await startFailed(env, m1, doc, 2)).status).toBe(200);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "spent",
				closeWhy: "start-deadline",
			});
			expect(env.notices.map(([, text]) => text)).toEqual([
				"This session stopped before it connected to its machine, so it moved to another one. "
				+ "It stopped before it connected (exit 1). The machine's log has the details.",
			]);
			let m2 = await env.connectPool("pool-2");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m2.poll([])).planners?.map((planner: { id: string }) => planner.id)).toEqual([
				doc,
			]);
		} finally {
			await env.cleanup();
		}
	});
});

describe("why a session starts again, or waits, as a code", () => {
	it("says it starts again because its last machine didn't start it, or its backend stopped first, or its machine was lost, until it attaches", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			expect((await env.runtime.plannerStarting(doc))?.again).toBeUndefined();
			// Its backend stopped before it started there.
			await startFailed(env, m1, doc);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect(await env.runtime.plannerStarting(doc)).toMatchObject({ again: "start-failed" });
			let m2 = await env.connectPool("pool-2");
			expect((await m2.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			expect(await env.runtime.plannerStarting(doc)).toMatchObject({ again: "start-failed" });
			// It attaches: why it started again is said no more, as when it starts there again later.
			let link = await m2.backend(undefined, doc);
			await link.next("attached");
			await env.req("GET", "/api/pool/demand", { login: "member" });
			link.send({ type: "detach" });
			for (let deadline = Date.now() + 4_000; env.server.attachments.holding(doc);) {
				if (Date.now() > deadline) throw new Error("the Planner was never released");
				await Bun.sleep(50);
			}
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect(await env.runtime.plannerStarting(doc)).toMatchObject({ machineId: m2.id });
			expect((await env.runtime.plannerStarting(doc))?.again).toBeUndefined();
			// Its machine is lost.
			await m2.lose();
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect(await env.runtime.plannerStarting(doc)).toMatchObject({ again: "machine-lost" });
			// Another document's didn't start on its machine in time.
			let two = await document(env, "Two");
			await env.runtime.plannerAsked(two, "chat-send", "U_member");
			let m3 = await env.connectPool("pool-3");
			let taken = (await m3.poll([])).planners?.map((planner: { id: string }) => planner.id);
			let other = await env.connectPool("pool-4");
			let next = (await other.poll([])).planners?.map((planner: { id: string }) => planner.id);
			let machine = taken?.[0] === two ? m3 : other;
			expect([...taken ?? [], ...next ?? []]).toContain(two);
			env.advance(POOL_RUNNER_START_DEADLINE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(machine.id).closeWhy).toBe("start-deadline");
			await env.runtime.plannerAsked(two, "chat-send", "U_member");
			expect(await env.runtime.plannerStarting(two)).toMatchObject({ again: "start-moved" });
		} finally {
			await env.cleanup();
		}
	});

	it("says a failure its sandbox's launcher reported as the sandbox's, the machine's to fix", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			let failure = {
				attempts: 1,
				how: "exit 1",
				reason: "auth",
				lines: [{ source: "launcher", text: "bwrap: Can't mount proc on /newroot/proc" }],
				at: 1,
			};
			expect(
				(await env.req("POST", "/api/connector/planner/failure", {
					token: m1.token,
					body: { document: doc, failure },
				})).status,
			).toBe(200);
			expect(
				(await env.req("POST", "/api/connector/planner/failure", {
					token: m1.token,
					body: { document: doc, failure: { ...failure, attempts: 2 } },
				})).status,
			).toBe(200);
			// The machine's to fix, whatever the program's words said: its runner closes at once.
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id).closeWhy).toBe("start-deadline");
			expect(env.notices.at(-1)?.[1]).toBe(
				"This session stopped before it connected to its machine, so it moved to another one. "
					+ "Its machine's sandbox couldn't start it (exit 1). The machine's log has the details.",
			);
		} finally {
			await env.cleanup();
		}
	});

	it("tells a Windows backend's whole exit code, its NTSTATUS in hex beside it", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			for (let attempts of [1, 2]) {
				expect(
					(await env.req("POST", "/api/connector/planner/failure", {
						token: m1.token,
						body: { document: doc, failure: { attempts, how: "exit 3221225477", at: 1 } },
					})).status,
				).toBe(200);
			}
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.notices.at(-1)?.[1]).toBe(
				"This session stopped before it connected to its machine, so it moved to another one. "
					+ "It stopped before it connected (exit 3221225477 (0xC0000005)). The machine's log has the details.",
			);
		} finally {
			await env.cleanup();
		}
	});

	it("says a document waits for a VM of its size when the pool has VMs of its OS made at another", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let spare = await env.connectPool("pool-linux");
			// The operator makes Linux runners bigger: the VM there now was made at the old size.
			expect(
				(await env.req("PUT", "/api/pool/sizes", { login: "member", body: { linux: 16 } })).status,
			).toBe(200);
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			await env.runtime.plannerStarting(doc);
			expect(await spare.poll([])).toEqual({ waiting: true });
			expect(await env.runtime.runnerStatus(doc)).toEqual({
				os: "linux",
				phase: "waiting",
				position: 1,
				reason: "no-machine-of-size",
			});
		} finally {
			await env.cleanup();
		}
	});
});

describe("a Planner that stalled for missing its start twice", () => {
	it("takes no runner nobody asked for when its last runner goes before its copy there ends, and says it stalled until someone asks", async () => {
		let failWithdrawn = false;
		let env = await poolServer({ failWithdrawn: () => failWithdrawn });
		let demand = () => env.req("GET", "/api/pool/demand", { login: "member" });
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			await startFailed(env, m1, doc);
			await demand();
			// The second miss: its copy on that runner can't end yet.
			let m2 = await env.connectPool("pool-2");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m2.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			failWithdrawn = true;
			await startFailed(env, m2, doc);
			await demand();
			expect(env.runtime.runnerState(m2.id)).toMatchObject({ vm: "closing", stopping: true });
			// That runner goes before its copy ends; once the copy does, the Planner isn't put back in
			// line: it stalled, and waits for someone to ask.
			await m2.disconnect();
			await Bun.sleep(20);
			failWithdrawn = false;
			env.advance(60_000);
			await demand();
			let spare = await env.connectPool("pool-3");
			expect(await spare.poll([])).toEqual({ waiting: true });
			expect(await env.runtime.runnerStatus(doc)).toEqual({ os: "linux" });
			expect((await env.runtime.plannerStarting(doc))?.failure?.code).toBe("start-stalled");
			let asked = await (await demand()).json();
			expect(asked.unplaceable).toEqual([]);
			// Someone asks: it is placed again.
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			expect((await spare.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
		} finally {
			await env.cleanup();
		}
	});
});

describe("a deploy during Planner credential withdrawal", () => {
	for (let finish of [false, true]) {
		it(`the successor's fresh credential opens a link ${finish ? "after" : "before"} the old stop finishes`, async () => {
			let env = await poolServer();
			let store = env.storage.plannerCredentials;
			let remove = store.deleteForMachine.bind(store);
			let reached = Promise.withResolvers<void>();
			let release = Promise.withResolvers<void>();
			let sweep: Promise<void> | undefined;
			let next: Awaited<ReturnType<typeof rawLink>> | undefined;
			try {
				let doc = env.channel.id;
				let machine = await env.connectPool("pool-1");
				await env.runtime.plannerAsked(doc, "chat-send", "U_member");
				expect((await machine.poll([])).planners).toHaveLength(1);
				let old = await machine.backend(AGENT_FEATURES.portableIdle);
				await old.next("attached");
				await machine.poll([doc]);

				let at = new Date(env.now()).toISOString();
				env.builds.set("b1", { state: "queued", connectionId: POOL_CHOICE });
				await env.runtime.pool.asked({
					id: "b1",
					user: "U_member",
					repositoryId: env.channel.repositoryId,
					createdAt: at,
				} as never, doc);
				await machine.pollWork();
				env.builds.get("b1")!.state = "running";
				await env.req("GET", "/api/pool/demand", { login: "member" });
				env.advance(POOL_RUNNER_RELEASE_MS.windows + 1_000);

				store.deleteForMachine = async (...args) => {
					store.deleteForMachine = remove;
					reached.resolve();
					await release.promise;
					return remove(...args);
				};
				sweep = env.runtime.sweep();
				await Promise.race([
					reached.promise,
					sweep.then(() => {
						throw new Error("the sweep did not withdraw the Planner");
					}),
				]);
				await env.restart("handover");
				old.socket.close();
				await machine.reconnect();
				await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
				await machine.poll([doc]);
				let response = await env.req("POST", "/api/connector/planner", {
					token: machine.token,
					body: { document: doc },
				});
				expect(response.status).toBe(200);
				let { token } = await response.json();
				if (finish) {
					release.resolve();
					await sweep;
				}
				next = await rawLink(env.server.url, token, AGENT_FEATURES.portableIdle);
				next.send({ type: "attach", version: AGENT_VERSION, document: doc });
				await next.next("attached");

				let starting = env.server.links.at(-1)!.startSession("s2", {
					channelId: doc,
					isolated: false,
				});
				let start = await next.next("start");
				next.send({ type: "started", session: start.session });
				let session = await starting;
				let turn = session.doPromptTurn({ prompt: "work", skills: [], tools: [], emit: () => {} });
				let frame = await next.next("turn");
				next.send({
					type: "turn-end",
					session: frame.session,
					turn: frame.turn,
					status: "finished",
				});
				await (await turn).done;
			} finally {
				release.resolve();
				await sweep?.catch(() => {});
				next?.socket.close();
				await env.cleanup();
			}
		});
	}
});

for (let eager of [false, true]) {
	it(`waits for Planner withdrawal started by ${eager ? "an opening connection" : "an experiment sweep"}`, async () => {
		let env = await poolServer();
		// This process's clock that only moves forward, which only the test moves: a connection lives
		// on it.
		let base = Math.floor(performance.now());
		let elapsed = 0;
		let monotonic = spyOn(performance, "now").mockImplementation(() => base + elapsed);
		let store = env.storage.plannerCredentials;
		let remove = store.deleteForMachine.bind(store);
		let reached = Promise.withResolvers<void>();
		let resume = Promise.withResolvers<void>();
		let sweeping: Promise<void> | undefined;
		try {
			let doc = env.channel.id;
			let machine = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await machine.poll([])).planners).toHaveLength(1);
			let link = await machine.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await machine.poll([doc]);

			store.deleteForMachine = async (...args) => {
				store.deleteForMachine = remove;
				reached.resolve();
				await resume.promise;
				return remove(...args);
			};
			let connections = env.runtime.connections;
			// Its connection goes unheard past its life.
			elapsed += 91_000;
			let finished = false;
			let next = eager ? await env.connectPool("pool-2") : undefined;
			sweeping = (eager ? connections.stopExpiring()! : env.runtime.sweep()).then(() => {
				finished = true;
			});
			await reached.promise;
			await Bun.sleep(0);
			expect(finished).toBe(false);
			if (next) {
				let connection = connections.newest(next.id)!;
				elapsed += 91_000;
				await env.connectPool("pool-3");
				expect(connections.endedFor(connection.id)).toBeUndefined();
			}
			resume.resolve();
			await sweeping;
			expect(await store.forDocument(machine.id, doc, new Date())).toEqual([]);
		} finally {
			monotonic.mockRestore();
			resume.resolve();
			await sweeping?.catch(() => {});
			await env.cleanup();
		}
	});
}

describe("a Planner whose runner was released idle", () => {
	it("takes no runner nobody asked for when that runner goes before its copy there ends, until a turn asks", async () => {
		let failWithdrawn = false;
		let env = await poolServer({ failWithdrawn: () => failWithdrawn });
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let link = await m1.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await m1.poll([doc]);
			// Idle past its release, its runner closes; ending its copy there fails for now.
			failWithdrawn = true;
			env.advance(POOL_RUNNER_RELEASE_MS.windows + 1_000);
			await m1.poll([doc]).catch(() => {});
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "closing", closeWhy: "idle" });
			// That runner goes before its copy ends; once the copy does, the Planner isn't put back in
			// line: its runner was released, and it waits for a turn to ask.
			await m1.disconnect();
			await Bun.sleep(20);
			failWithdrawn = false;
			env.advance(60_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			let spare = await env.connectPool("pool-2");
			expect(await spare.poll([])).toEqual({ waiting: true });
			// A turn asks: it takes a runner.
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			expect((await spare.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
		} finally {
			await env.cleanup();
		}
	});
});

describe("a runner's release, against its document going unused", () => {
	type Env = Awaited<ReturnType<typeof poolServer>>;
	/** A Planner attached and idle with nothing unsaved on its runner, on a document nobody opens. */
	let attached = async (env: Env) => {
		let m1 = await env.connectPool("pool-1");
		await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
		expect((await m1.poll([])).planners).toHaveLength(1);
		let link = await m1.backend(AGENT_FEATURES.portableIdle);
		await link.next("attached");
		await m1.poll([env.channel.id]);
		return m1;
	};
	/** A quarter minute: the sweep, which ends an unused document, and the demand poll, which ticks runners. */
	let quarter = async (env: Env, order: "sweep-first" | "demand-first") => {
		env.advance(15_000);
		if (order === "sweep-first") await env.runtime.sweep();
		await env.req("GET", "/api/pool/demand", { login: "member" });
		if (order === "demand-first") await env.runtime.sweep();
	};

	for (let order of ["sweep-first", "demand-first"] as const) {
		it(
			`reopening after the runner slept leases nothing (${order})`,
			async () => {
				let env = await poolServer();
				try {
					let m1 = await attached(env);
					let spare = await env.connectPool("pool-2");
					for (let i = 0; i < POOL_RUNNER_RELEASE_MS.windows / 15_000 + 4; i++) {
						await quarter(env, order);
					}
					expect(env.runtime.runnerState(m1.id).closeWhy).toBe("idle");
					await env.runtime.plannerSeen(env.channel.id);
					expect(await spare.poll([])).toEqual({ waiting: true });
					expect(env.runtime.runnerState(spare.id).lease).toBeUndefined();
				} finally {
					await env.cleanup();
				}
			},
			60_000,
		);
	}

	it(
		"an operator's release time holds while its document is used, and is the time a document nobody uses lets its Planner and runner go",
		async () => {
			let releaseMs = 45 * 60_000;
			let env = await poolServer({ poolRunnerReleaseMs: releaseMs });
			try {
				// In use: the Planner idles past the half hour, and its runner is released at 45 minutes.
				let m1 = await attached(env);
				let closedAt = async (use: boolean) => {
					for (let at = 15_000; at <= releaseMs + 60_000; at += 15_000) {
						if (use) await env.runtime.plannerSeen(env.channel.id);
						await quarter(env, "demand-first");
						if (env.runtime.runnerState(m1.id).vm !== "open") return at;
					}
					return undefined;
				};
				expect(await closedAt(true)).toBe(releaseMs);
				// Nobody uses it: its runner is released as it goes unused, at the half hour.
				env.advance(60_000);
				await env.req("GET", "/api/pool/demand", { login: "member" });
				m1 = await env.connectPool("pool-2");
				await env.runtime.plannerAsked(env.channel.id, "chat-retry", "U_member");
				expect((await m1.poll([])).planners).toHaveLength(1);
				let link = await m1.backend(AGENT_FEATURES.portableIdle);
				await link.next("attached");
				await m1.poll([env.channel.id]);
				expect(await closedAt(false)).toBe(releaseMs);
				expect(env.runtime.runnerState(m1.id).closeWhy).toBe("idle");
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"a step of the wall clock back doesn't keep an idle runner past its release time",
		async () => {
			let env = await poolServer();
			try {
				let m1 = await attached(env);
				// The wall clock steps 2 hours back, with no time passing.
				env.stepWall(-2 * 60 * 60_000);
				for (let i = 0; i < POOL_RUNNER_RELEASE_MS.windows / 15_000 + 4; i++) {
					await quarter(env, "demand-first");
				}
				expect(env.runtime.runnerState(m1.id).closeWhy).toBe("idle");
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"a step of the wall clock forward doesn't put a document in use to sleep: it goes unused after its time",
		async () => {
			let env = await poolServer();
			try {
				let m1 = await attached(env);
				await quarter(env, "sweep-first");
				// The wall clock steps an hour on, with no time passing.
				env.stepWall(60 * 60_000);
				await quarter(env, "sweep-first");
				expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", planner: "idle" });
				expect(env.runtime.runnerState(m1.id).closeWhy).toBeUndefined();
				for (let i = 0; i < POOL_RUNNER_RELEASE_MS.windows / 15_000 + 4; i++) {
					await quarter(env, "sweep-first");
				}
				expect(env.runtime.runnerState(m1.id).closeWhy).toBe("idle");
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"a step of the wall clock back doesn't keep a document nobody uses past its time: its runner goes as it goes unused",
		async () => {
			// An operator's release time of 45 minutes: the document goes unused at 45 minutes even after
			// a 2-hour wall-clock step back.
			let env = await poolServer({ poolRunnerReleaseMs: 45 * 60_000 });
			try {
				let m1 = await attached(env);
				env.stepWall(-2 * 60 * 60_000);
				for (let i = 0; i < (45 * 60_000) / 15_000 + 4; i++) {
					await quarter(env, "sweep-first");
				}
				expect(env.runtime.runnerState(m1.id).closeWhy).toBe("idle");
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);
});

describe("an unused document's Planner with files it hasn't saved", () => {
	type Env = Awaited<ReturnType<typeof poolServer>>;
	/** What the Planner's client names as not saved, unless a test names other things. */
	let aFile = [{ reason: "uncommitted", path: "a.ts", bytes: 12 }];
	/** A Planner whose last turn ended with a file it couldn't save, on a document nobody opens. */
	let unsaved = async (
		env: Env,
		omitted: { reason: string; path?: string; commits?: number }[] = aFile,
	) => {
		let doc = env.channel.id;
		let m1 = await env.connectPool("pool-1");
		await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
		expect((await m1.poll([])).planners).toHaveLength(1);
		let link = await m1.backend(AGENT_FEATURES.portableIdle);
		await link.next("attached");
		await m1.poll([doc]);
		let started = link.next("start").then(start =>
			link.send({ type: "started", session: start.session })
		);
		let session = await env.server.links.at(-1)!.startSession("s1", {
			channelId: doc,
			isolated: false,
		});
		await started;
		let running = session.doPromptTurn({ prompt: "edit", skills: [], tools: [], emit: () => {} });
		let { turn } = await link.next("turn");
		link.send({ type: "turn-end", session: "s1", turn, status: "finished" });
		await running;
		let flushed = (saved: boolean, named = omitted) =>
			link.send({
				type: "flushed",
				session: "s1",
				turn,
				flushed: saved,
				snapshot: saved ? "snap-1" : null,
				omitted: saved ? [] : named,
			});
		flushed(false);
		await Bun.sleep(20);
		await env.req("GET", "/api/pool/demand", { login: "member" });
		expect(env.runtime.runnerState(m1.id)).toMatchObject({ planner: "idle", saved: false });
		return { m1, flushed };
	};
	/** `ms` of quarter minutes: the sweep, which ends an unused document, and the demand poll. */
	let pass = async (env: Env, ms: number) => {
		for (let at = 0; at < ms; at += 15_000) {
			env.advance(15_000);
			await env.runtime.sweep();
			await env.req("GET", "/api/pool/demand", { login: "member" });
		}
	};

	it(
		"stays on its runner past the half hour, and once it saves, its runner is released with nothing to say",
		async () => {
			let env = await poolServer();
			try {
				let { m1, flushed } = await unsaved(env);
				await pass(env, POOL_RUNNER_RELEASE_MS.windows + 60_000);
				expect(env.runtime.runnerState(m1.id)).toMatchObject({
					vm: "open",
					planner: "idle",
					saved: false,
				});
				flushed(true);
				await Bun.sleep(20);
				await pass(env, 30_000);
				expect(env.runtime.runnerState(m1.id).closeWhy).toBe("idle");
				expect(env.notices).toEqual([]);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"its machine gone after a restart, never back: its people are told once what went, as its runner's record knows",
		async () => {
			let env = await poolServer();
			try {
				let { m1 } = await unsaved(env);
				await env.restart("handover");
				// What its client said is forgotten with the restart; what its runner stored isn't.
				expect(env.server.attachments.unsaved(env.channel.id)).toBe(false);
				await pass(env, POOL_RUNNER_RECOVERY_MS + 60_000);
				expect(env.runtime.runnerState(m1.id)).toMatchObject({ closeWhy: "gone", gone: "away" });
				expect(env.notices).toEqual([[env.channel.id, NOTICES["machine-lost-unsaved"]()]]);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it("its machine leaving: its people are told once what went", async () => {
		let env = await poolServer();
		try {
			let { m1 } = await unsaved(env);
			await m1.lose();
			await pass(env, 60_000);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ closeWhy: "gone", gone: "lost" });
			expect(env.notices).toEqual([[env.channel.id, NOTICES["machine-lost-unsaved"]()]]);
		} finally {
			await env.cleanup();
		}
	}, 60_000);

	/** `ms` at once, then a quarter minute of sweeps and demand polls: a runner's timers see it all. */
	let leap = async (env: Env, ms: number) => {
		env.advance(ms);
		await pass(env, 15_000);
	};

	it(
		"never saving, stays on its runner however long, its runner closing past its 12 hours, and nothing is dropped; once it saves, it stops with nothing to say",
		async () => {
			let env = await poolServer();
			try {
				let { m1, flushed } = await unsaved(env);
				await leap(env, 2 * POOL_RUNNER_MAX_LIFE_MS);
				expect(env.runtime.runnerState(m1.id)).toMatchObject({
					vm: "closing",
					closeWhy: "max-life",
					planner: "idle",
					saved: false,
					stopping: false,
				});
				expect(env.server.attachments.attached(env.channel.id)).toBe(true);
				expect(env.notices).toEqual([]);
				flushed(true);
				await Bun.sleep(20);
				await pass(env, 30_000);
				expect(env.runtime.runnerState(m1.id).planner).not.toBe("idle");
				expect(env.notices).toEqual([]);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"a step of the wall clock past its 12 hours closes its runner, which keeps it while it hasn't saved",
		async () => {
			let env = await poolServer();
			try {
				let { m1 } = await unsaved(env);
				env.stepWall(13 * 60 * 60_000);
				await pass(env, 60_000);
				expect(env.runtime.runnerState(m1.id)).toMatchObject({
					vm: "closing",
					saved: false,
					stopping: false,
				});
				expect(env.notices).toEqual([]);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"attached again after a restart, what its runner stored as not saved keeps it there however long, with nothing dropped",
		async () => {
			let env = await poolServer();
			try {
				let { m1 } = await unsaved(env, [
					{ reason: "snapshots-off" },
					{ reason: "untracked", path: "notes.md" },
					{ reason: "unpushed", commits: 2 },
				]);
				expect((await env.storage.machines.get(m1.id))?.plannerUnsaved).toEqual([
					{ reason: "snapshots-off" },
					{ reason: "untracked", path: "notes.md" },
					{ reason: "unpushed", commits: 2 },
				]);
				await env.restart("crash");
				await m1.reconnect();
				await m1.poll([env.channel.id]);
				let next = await m1.backend(AGENT_FEATURES.portableIdle);
				await next.next("attached");
				await leap(env, 2 * POOL_RUNNER_MAX_LIFE_MS);
				expect(env.runtime.runnerState(m1.id)).toMatchObject({ saved: false, stopping: false });
				expect(env.server.attachments.attached(env.channel.id)).toBe(true);
				expect(env.notices).toEqual([]);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"a later word replaces what its Planner named as not saved, and one that says it saved clears it",
		async () => {
			let env = await poolServer();
			try {
				let { m1, flushed } = await unsaved(env);
				flushed(false, [{ reason: "store-unavailable" }]);
				await Bun.sleep(20);
				expect((await env.storage.machines.get(m1.id))?.plannerUnsaved).toEqual([
					{ reason: "store-unavailable" },
				]);
				flushed(true);
				await Bun.sleep(20);
				let stored = await env.storage.machines.get(m1.id);
				expect(stored?.plannerSaved).toBe(true);
				expect(stored?.plannerUnsaved).toBeUndefined();
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);
});

describe("a boot's one-shot connection, as `chopin connect --install-service` makes it", () => {
	it("a Planner placed on it before it ever polled, as a build asking every machine to take from the line places one, is taken up by its service's connection", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			// The one-shot connection registers and never polls; a build started meanwhile asks every
			// machine to take what it can now, and the waiting Planner is placed there.
			let fresh = await env.connectPool("pool-fresh");
			await env.runtime.pool.admitNow();
			expect(env.runtime.runnerState(fresh.id)).toMatchObject({ vm: "open", planner: "starting" });
			await fresh.disconnect();
			expect(env.runtime.runnerState(fresh.id)).toMatchObject({ vm: "open", connected: false });
			// Its service connects and polls: the Planner is there, on a VM never spent.
			env.advance(5_000);
			await fresh.reconnect();
			expect((await fresh.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			expect(env.runtime.runnerState(fresh.id)).toMatchObject({ vm: "open", planner: "starting" });
		} finally {
			await env.cleanup();
		}
	});

	it("an older connector's, which polls and takes a build before it leaves: its service's connection takes the runner up, and the build is offered there again", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			env.builds.set("b1", { state: "queued", connectionId: POOL_CHOICE });
			await env.runtime.pool.asked({
				id: "b1",
				user: "U_member",
				repositoryId: env.channel.repositoryId,
				createdAt: new Date(env.now()).toISOString(),
			} as never, doc);
			let fresh = await env.connectPool("pool-fresh");
			await fresh.pollWork();
			let first = env.builds.get("b1")!.connectionId;
			expect(first).not.toBe(POOL_CHOICE);
			await fresh.disconnect();
			expect(env.runtime.runnerState(fresh.id)).toMatchObject({
				vm: "open",
				runs: 1,
				connected: false,
			});
			let other = await env.connectPool("pool-other");
			await other.pollWork();
			expect(env.runtime.runnerState(other.id).vm).toBe("spare");
			env.advance(5_000);
			await fresh.reconnect();
			await fresh.pollWork();
			let again = env.builds.get("b1")!.connectionId;
			expect([again === POOL_CHOICE, again === first]).toEqual([false, false]);
			// The runner counts it once, as what of its document is there says at its next tick.
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(fresh.id)).toMatchObject({ vm: "open", runs: 1 });
		} finally {
			await env.cleanup();
		}
	});

	it("an older connector's, which polls and takes a waiting Planner before it leaves: its service's connection takes the runner up, and no other VM is given the Planner", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			let fresh = await env.connectPool("pool-fresh");
			expect((await fresh.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			await fresh.disconnect();
			expect(env.runtime.runnerState(fresh.id)).toMatchObject({
				vm: "open",
				planner: "starting",
				connected: false,
			});
			let other = await env.connectPool("pool-other");
			expect((await other.poll([])).planners ?? []).toEqual([]);
			// Its service connects a few seconds later and takes the runner up.
			env.advance(5_000);
			await fresh.reconnect();
			expect((await fresh.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			let link = await fresh.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await fresh.poll([doc]);
			expect(env.runtime.runnerState(fresh.id)).toMatchObject({ vm: "open", planner: "idle" });
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("when whether it is waited for can't be told, as storage fails, its VM is taken as lost, and nothing is left unhandled", async () => {
		let env = await poolServer();
		let said = spyOn(console, "error").mockImplementation(() => {});
		try {
			let doc = env.channel.id;
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			let fresh = await env.connectPool("pool-fresh");
			expect((await fresh.poll([])).planners).toHaveLength(1);
			// Storage can't read the machine, once, as its connection ends without a word.
			let get = env.storage.machines.get.bind(env.storage.machines);
			env.storage.machines.get = async () => {
				env.storage.machines.get = get;
				throw new Error("DB down");
			};
			for (let connection of env.runtime.connections.machine(fresh.id)) {
				env.runtime.connections.revoke(connection.id);
			}
			let logged = () =>
				said.mock.calls.map(call => String(call[0])).includes(
					"chopin: could not tell whether a pool machine that left is waited for -",
				);
			for (let tries = 0; tries < 50 && !logged(); tries++) await Bun.sleep(10);
			expect(logged()).toBe(true);
			// Taken as lost: its Planner goes to another VM now, not after the recovery time.
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(fresh.id)).toMatchObject({ gone: "lost" });
			let other = await env.connectPool("pool-other");
			expect((await other.poll([], 300)).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
		} finally {
			said.mockRestore();
			await env.cleanup();
		}
	});

	it("an older connector's that never comes back: past the recovery time, its Planner goes to another VM with no miss counted", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			let fresh = await env.connectPool("pool-fresh");
			expect((await fresh.poll([])).planners).toHaveLength(1);
			await fresh.disconnect();
			// The start deadline doesn't count a miss while the machine is away.
			env.advance(POOL_RUNNER_RECOVERY_MS - 1_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(fresh.id).vm).toBe("open");
			env.advance(2_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(fresh.id)).toMatchObject({ closeWhy: "gone", gone: "away" });
			let other = await env.connectPool("pool-other");
			await env.runtime.plannerSeen(doc);
			expect((await other.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			expect((await env.runtime.plannerStarting(doc))?.failure).toBeUndefined();
		} finally {
			await env.cleanup();
		}
	});
});

describe("a pool runner whose connector restarts on the same VM (`systemctl --user restart chopin`)", () => {
	const DROPPED = NOTICES["machine-lost-unsaved"]();

	/** A runner whose Planner ended a turn, its files not saved. */
	async function idleUnsaved(env: Awaited<ReturnType<typeof poolServer>>) {
		return await idleAfterTurn(env, false);
	}

	/** A runner, on `machine` if given, whose Planner ended a turn, its files saved if `saved`. */
	async function idleAfterTurn(
		env: Awaited<ReturnType<typeof poolServer>>,
		saved: boolean,
		machine?: Parameters<typeof unsavedTurn>[1],
	) {
		let { m1, link, session } = await unsavedTurn(env, machine);
		let turn = session.doPromptTurn({ prompt: "edit", skills: [], tools: [], emit: () => {} });
		let { turn: id } = await link.next("turn");
		link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
		await turn;
		link.send({
			type: "flushed",
			session: "s1",
			turn: id,
			flushed: saved,
			snapshot: null,
			omitted: [],
		});
		await Bun.sleep(20);
		await env.req("GET", "/api/pool/demand", { login: "member" });
		expect(env.runtime.runnerState(m1.id)).toMatchObject({ planner: "idle", saved });
		return { m1, link, turn: id as string };
	}

	it("idle with files it hasn't saved: the runner stays leased, the Planner starts again on that VM and saves there, and nothing is dropped", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { m1, link } = await idleUnsaved(env);
			let other = await env.connectPool("pool-other");
			await connectorStops(m1, link);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "open",
				connected: false,
				saved: false,
			});
			expect(env.runtime.runnerState(m1.id).gone).toBeUndefined();
			// Meanwhile no other VM is given its Planner.
			expect((await other.poll([])).planners ?? []).toEqual([]);
			// Its service is back a few seconds later, and is told to start the Planner again.
			env.advance(5_000);
			await m1.reconnect();
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			let again = await m1.backend(AGENT_FEATURES.portableIdle);
			await again.next("attached");
			await m1.poll([doc]);
			let started = again.next("start").then(start =>
				again.send({ type: "started", session: start.session })
			);
			let session = await env.server.links.at(-1)!.startSession("s1", {
				channelId: doc,
				isolated: false,
			});
			await started;
			let turn = session.doPromptTurn({ prompt: "go on", skills: [], tools: [], emit: () => {} });
			let { turn: id } = await again.next("turn");
			again.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
			await turn;
			again.send({
				type: "flushed",
				session: "s1",
				turn: id,
				flushed: true,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "open",
				connected: true,
				planner: "idle",
				saved: true,
			});
			expect(env.runtime.runnerState(other.id).vm).toBe("spare");
			expect(env.notices.map(([, text]) => text)).not.toContain(DROPPED);
		} finally {
			await env.cleanup();
		}
	});

	it("mid-turn: the turn ends with its Planner's process, the runner stays leased, and the Planner starts again on that VM", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { m1, link, session } = await unsavedTurn(env);
			let handle = await session.doPromptTurn({
				prompt: "long",
				skills: [],
				tools: [],
				emit: () => {},
			});
			let turn = Promise.resolve(handle.done).catch(() => {});
			await link.next("turn");
			await m1.poll([doc]);
			await connectorStops(m1, link);
			await turn;
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", connected: false });
			expect(env.runtime.runnerState(m1.id).gone).toBeUndefined();
			env.advance(5_000);
			await m1.reconnect();
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			let again = await m1.backend(AGENT_FEATURES.portableIdle);
			await again.next("attached");
			await m1.poll([doc]);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", connected: true });
			expect(env.runtime.runnerState(m1.id).planner).not.toBe("none");
			expect(env.notices.map(([, text]) => text)).not.toContain(DROPPED);
		} finally {
			await env.cleanup();
		}
	});

	it("a Planner whose link outlives its connector's restart stays attached there, and nothing moves", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { m1 } = await idleUnsaved(env);
			await m1.disconnect();
			await Bun.sleep(30);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", connected: false });
			expect(env.server.attachments.attached(doc)).toBe(true);
			env.advance(5_000);
			await m1.reconnect();
			await m1.poll([doc]);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "open",
				connected: true,
				planner: "idle",
				saved: false,
			});
			expect(env.server.attachments.attached(doc)).toBe(true);
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("a Planner whose link drops just as its connector says goodbye stays for its VM, though the line is busy as the goodbye comes", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { m1, link } = await idleUnsaved(env);
			let other = await env.connectPool("pool-other");
			// Another machine's admission holds the line as the connector stops.
			let release!: () => void;
			let busy = env.runtime.connections.locked(
				"pool",
				() => new Promise<void>(resolve => release = resolve),
			);
			// The other machine's poll waits its turn in the line, before the goodbye's.
			let polled = other.pollWork(1000);
			await Bun.sleep(30);
			let bye = m1.disconnect();
			await Bun.sleep(30);
			// Its Planner's process ends with the connector's: its link drops meanwhile.
			link.socket.close();
			await Bun.sleep(30);
			release();
			await busy;
			await polled.catch(() => {});
			await bye;
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", connected: false });
			expect(env.notices.map(([, text]) => text)).not.toContain(DROPPED);
			// Its service is back, and is told to start the Planner again there.
			env.advance(5_000);
			await m1.reconnect();
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
		} finally {
			await env.cleanup();
		}
	});

	it("a VM whose waiting is never decided, as the line never comes to it, counts as lost once the recovery time is up on this process's own clock, whatever the wall clock does", async () => {
		let env = await poolServer();
		// This process's monotonic clock, which only the test moves here, far from zero as a process's
		// that has run for days, so the time since the connection ended is the difference of two reads.
		let base = 9 * 24 * 60 * 60_000;
		let elapsed = 0;
		let monotonic = spyOn(performance, "now").mockImplementation(() => base + elapsed);
		try {
			let { m1, link } = await idleUnsaved(env);
			let other = await env.connectPool("pool-other");
			// The line never comes to the decision of whether it is waited for.
			let connections = env.runtime.connections;
			let locked = connections.locked.bind(connections);
			let stuck = true;
			connections.locked = ((id: string, action: () => Promise<unknown>) => {
				if (id !== "pool" || !stuck) return locked(id, action);
				stuck = false;
				return new Promise(() => {});
			}) as typeof connections.locked;
			void m1.disconnect();
			await Bun.sleep(30);
			link.socket.close();
			await Bun.sleep(30);
			// Within the recovery time nothing of it moves, whatever else the line does, up to its last
			// millisecond. The other machine is heard from meanwhile, as its connector polls.
			await other.pollWork(1000);
			elapsed = POOL_RUNNER_RECOVERY_MS / 2;
			await other.pollWork(1000);
			elapsed = POOL_RUNNER_RECOVERY_MS - 1;
			await other.pollWork(1000);
			expect(env.notices.map(([, text]) => text)).not.toContain(DROPPED);
			// The wall clock steps two hours back, as the recovery time is up, to the millisecond.
			env.advance(-2 * 60 * 60_000);
			elapsed = POOL_RUNNER_RECOVERY_MS;
			await other.pollWork(1000);
			expect(env.notices.map(([, text]) => text)).toContain(DROPPED);
		} finally {
			monotonic.mockRestore();
			await env.cleanup();
		}
	});

	it("a VM whose waiting isn't decided by the time the recovery time is up counts as lost then, though its runner heard it go only later", async () => {
		let env = await poolServer();
		// This process's monotonic clock, which only the test moves here.
		let base = 9 * 24 * 60 * 60_000;
		let elapsed = 0;
		let monotonic = spyOn(performance, "now").mockImplementation(() => base + elapsed);
		try {
			let doc = env.channel.id;
			let { m1, link } = await idleUnsaved(env);
			let other = await env.connectPool("pool-other");
			// The line never comes to the decision of whether it is waited for.
			let connections = env.runtime.connections;
			let locked = connections.locked.bind(connections);
			let stuck = true;
			connections.locked = ((id: string, action: () => Promise<unknown>) => {
				if (id !== "pool" || !stuck) return locked(id, action);
				stuck = false;
				return new Promise(() => {});
			}) as typeof connections.locked;
			void m1.disconnect();
			await Bun.sleep(30);
			link.socket.close();
			await Bun.sleep(30);
			// Its runner hasn't heard yet: the line, which tells it, is busy.
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ connected: true });
			// It hears half the recovery time later, as the other machine is heard from.
			elapsed = POOL_RUNNER_RECOVERY_MS / 2;
			await other.pollWork(1000);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				connected: false,
				awaySince: base + POOL_RUNNER_RECOVERY_MS / 2,
			});
			// Up to the last millisecond of the recovery time since its connection ended, its Planner
			// stays.
			elapsed = POOL_RUNNER_RECOVERY_MS - 1;
			await other.pollWork(1000);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ planner: "idle" });
			expect(env.notices.map(([, text]) => text)).not.toContain(DROPPED);
			// Then it is lost, though its runner was told it went later: its Planner moves, saying so.
			elapsed = POOL_RUNNER_RECOVERY_MS;
			await other.pollWork(1000);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ planner: "none" });
			expect(env.notices.map(([, text]) => text)).toContain(DROPPED);
			// The line's recovery time decided it: its runner, which heard later, isn't gone yet.
			expect(env.runtime.runnerState(m1.id).gone).toBeUndefined();
			// Its machine back soon after is told its Planner moved, not to go on with it.
			elapsed = POOL_RUNNER_RECOVERY_MS + 1_000;
			await m1.reconnect();
			expect(await m1.poll([])).toMatchObject({
				planners: [],
				stopped: {
					[doc]: "Chopin moved this session off its machine. Its next reply starts on another one.",
				},
			});
		} finally {
			monotonic.mockRestore();
			await env.cleanup();
		}
	});

	it("a VM whose connection hands over to a new one unable to run launches apart isn't waited for, as it never went: its idle Planner moves off at once", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { m1 } = await idleAfterTurn(env, true);
			let other = await env.connectPool("pool-other");
			await other.pollWork();
			// A new connection of its connector, whose sandbox no longer runs launches apart, opens
			// before its old one ends, as when the boot's one-shot connection hands over to its
			// service's: the VM is never without a connection.
			m1.setLaunchesApart(false);
			await m1.restartConnector();
			await Bun.sleep(30);
			// The Planner can't run there now, so it moves as soon as the other machine is heard from,
			// not once the recovery time is up.
			await other.pollWork();
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ connected: true, planner: "none" });
			expect(await m1.poll([doc])).toMatchObject({
				planners: [],
				stopped: {
					[doc]: "Chopin moved this session off its machine. Its next reply starts on another one.",
				},
			});
		} finally {
			await env.cleanup();
		}
	});

	it("a spare VM whose leaving couldn't be decided isn't waited for once it's back: a Planner placed on it later moves off as soon as it can't run there", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await m1.pollWork();
			expect(env.runtime.runnerState(m1.id).vm).toBe("spare");
			// The line fails as its connector stops, so whether it is waited for is never decided.
			let connections = env.runtime.connections;
			let locked = connections.locked.bind(connections);
			let failing = true;
			connections.locked = ((id: string, action: () => Promise<unknown>) => {
				if (id !== "pool" || !failing) return locked(id, action);
				failing = false;
				return Promise.reject(new Error("the line failed"));
			}) as typeof connections.locked;
			let logged = spyOn(console, "error").mockImplementation(() => {});
			try {
				await m1.disconnect();
				await Bun.sleep(30);
				expect(logged).toHaveBeenCalledWith(
					"chopin: could not tell whether a pool machine that left is waited for -",
					expect.any(Error),
				);
			} finally {
				logged.mockRestore();
			}
			// It had nothing to lose, so it stays spare. Its connector is back at once, and the line
			// places a Planner there, which ends a turn and saves.
			await m1.reconnect();
			await m1.pollWork();
			await idleAfterTurn(env, true, m1);
			let other = await env.connectPool("pool-other");
			await other.pollWork();
			// Well within the recovery time of its first leaving, its connection hands over to a new one
			// unable to run launches apart: the Planner moves off as soon as the other machine is heard
			// from.
			m1.setLaunchesApart(false);
			await m1.restartConnector();
			await Bun.sleep(30);
			await other.pollWork();
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ connected: true, planner: "none" });
			expect(await m1.poll([doc])).toMatchObject({
				planners: [],
				stopped: {
					[doc]: "Chopin moved this session off its machine. Its next reply starts on another one.",
				},
			});
		} finally {
			await env.cleanup();
		}
	});

	it("a VM whose waiting can't be decided, as the line fails, is lost, and nothing waits for it", async () => {
		let env = await poolServer();
		try {
			let { m1, link } = await idleUnsaved(env);
			let connections = env.runtime.connections;
			let locked = connections.locked.bind(connections);
			let failing = true;
			connections.locked = ((id: string, action: () => Promise<unknown>) => {
				if (id !== "pool" || !failing) return locked(id, action);
				failing = false;
				return Promise.reject(new Error("the line failed"));
			}) as typeof connections.locked;
			let logged = spyOn(console, "error").mockImplementation(() => {});
			try {
				await m1.disconnect();
				link.socket.close();
				await Bun.sleep(30);
				expect(logged).toHaveBeenCalledWith(
					"chopin: could not tell whether a pool machine that left is waited for -",
					expect.any(Error),
				);
			} finally {
				logged.mockRestore();
			}
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ closeWhy: "gone", gone: "lost" });
			expect(env.notices.map(([, text]) => text)).toContain(DROPPED);
		} finally {
			await env.cleanup();
		}
	});

	it("a VM that doesn't connect again is lost once the recovery time is up though nothing else polls: the server's periodic sweep ends its wait", async () => {
		let env = await poolServer();
		try {
			let { m1, link, turn } = await idleUnsaved(env);
			let doc = env.channel.id;
			await connectorStops(m1, link);
			// No machine polls and nobody asks: only the periodic sweep runs.
			env.advance(POOL_RUNNER_RECOVERY_MS - 1_000);
			await env.runtime.sweep();
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", connected: false });
			// Its unsaved turn is kept while it is waited for: what keeps a signed-out sign-in's rest.
			expect(env.runtime.runnerUnsaved(doc, { session: "s1", turn })).toBe(true);
			env.advance(2_000);
			await env.runtime.sweep();
			await Bun.sleep(20);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ closeWhy: "gone", gone: "away" });
			expect(env.notices.map(([, text]) => text)).toContain(DROPPED);
			// And spent, with nothing of it left live: its VM is the pool's to retire.
			await env.runtime.sweep();
			expect(env.runtime.runnerState(m1.id).vm).toBe("spent");
			// Nothing of that turn is kept any more, so a rest on it ends.
			expect(env.runtime.runnerUnsaved(doc, { session: "s1", turn })).toBe(false);
		} finally {
			await env.cleanup();
		}
	});

	it("a VM that doesn't connect again within the recovery time is lost: what its Planner hadn't saved is dropped, saying so, and the Planner goes to another VM", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { m1, link } = await idleUnsaved(env);
			await connectorStops(m1, link);
			env.advance(POOL_RUNNER_RECOVERY_MS - 1_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", connected: false });
			env.advance(2_000);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			await Bun.sleep(20);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ closeWhy: "gone", gone: "away" });
			expect(env.notices.map(([, text]) => text)).toContain(DROPPED);
			let other = await env.connectPool("pool-other");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await other.poll([], 300)).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			// Back too late, it is told to stop, and takes nothing.
			await m1.reconnect();
			expect((await m1.poll([])).planners ?? []).toEqual([]);
			expect(env.runtime.runnerState(m1.id).vm).toBe("spent");
		} finally {
			await env.cleanup();
		}
	});

	it("a connector that crashes and starts again before its old connection times out keeps its runner: the Planner starts again there", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { m1, link } = await idleUnsaved(env);
			// It crashes, saying nothing: its Planner's process ends with it, its old connection lingers.
			link.socket.close();
			await Bun.sleep(30);
			env.advance(5_000);
			let old = env.runtime.connections.newest(m1.id)!;
			await m1.reconnect();
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			// The old connection ends after the new one opened, as when its time runs out: nothing is
			// lost.
			await env.runtime.connections.revoke(old.id);
			await env.runtime.sweep();
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", connected: true });
			expect(env.runtime.runnerState(m1.id).gone).toBeUndefined();
			let again = await m1.backend(AGENT_FEATURES.portableIdle);
			await again.next("attached");
			await m1.poll([doc]);
			expect(env.notices.map(([, text]) => text)).not.toContain(DROPPED);
		} finally {
			await env.cleanup();
		}
	});

	it("a connection that goes silent, its connector saying nothing, may be a VM lost: it is lost at once, as before", async () => {
		let env = await poolServer();
		try {
			let { m1 } = await idleUnsaved(env);
			await m1.lose();
			await Bun.sleep(30);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ closeWhy: "gone", gone: "lost" });
			expect(env.notices.map(([, text]) => text)).toContain(DROPPED);
		} finally {
			await env.cleanup();
		}
	});

	it("a goodbye counts only for the connection it ended: after the VM is back, a silent end loses it at once", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { m1, link } = await idleUnsaved(env);
			await connectorStops(m1, link);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", connected: false });
			env.advance(5_000);
			await m1.reconnect();
			await m1.poll([]);
			let again = await m1.backend(AGENT_FEATURES.portableIdle);
			await again.next("attached");
			await m1.poll([doc]);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", connected: true });
			// This time its connection goes silent, its connector saying nothing.
			await m1.lose();
			await Bun.sleep(30);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ closeWhy: "gone", gone: "lost" });
		} finally {
			await env.cleanup();
		}
	});

	/** A build of the runner's document admitted there and running. */
	async function buildRunning(
		env: Awaited<ReturnType<typeof poolServer>>,
		vm: { pollWork: () => Promise<unknown>; id: string },
	) {
		env.builds.set("b1", { state: "queued", connectionId: POOL_CHOICE });
		await env.runtime.pool.asked({
			id: "b1",
			user: "U_member",
			repositoryId: env.channel.repositoryId,
			createdAt: new Date(env.now()).toISOString(),
		} as never, env.channel.id);
		await vm.pollWork();
		expect(env.builds.get("b1")!.connectionId).not.toBe(POOL_CHOICE);
		env.builds.set("b1", { ...env.builds.get("b1")!, state: "running" });
		await env.req("GET", "/api/pool/demand", { login: "member" });
		expect(env.runtime.runnerState(vm.id)).toMatchObject({ vm: "open", runs: 1 });
	}

	it("mid-build: the build ends as a lost machine's does, the runner keeps waiting for its Planner, and nothing unsaved is dropped", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { m1, link } = await idleUnsaved(env);
			await buildRunning(env, m1);
			await connectorStops(m1, link);
			// The build ran under the connector's process: it is reported, as its machine lost.
			expect(env.builds.get("b1")!.state).toBe("lost");
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "open",
				connected: false,
				runs: 0,
				saved: false,
			});
			expect(env.runtime.runnerState(m1.id).gone).toBeUndefined();
			env.advance(5_000);
			await m1.reconnect();
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			let again = await m1.backend(AGENT_FEATURES.portableIdle);
			await again.next("attached");
			await m1.poll([doc]);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", connected: true });
			expect(env.notices.map(([, text]) => text)).not.toContain(DROPPED);
		} finally {
			await env.cleanup();
		}
	});

	it("mid-build, its connection gone silent: the machine is lost at once, as before", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			await buildRunning(env, m1);
			await m1.lose();
			await Bun.sleep(30);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ closeWhy: "gone", gone: "lost" });
			expect(env.builds.get("b1")!.state).toBe("lost");
		} finally {
			await env.cleanup();
		}
	});
});

describe("a Planner that stalled, while the pool's start breaker is open", () => {
	it("says only that it stalled, never that the pool holds it back, once its last runner goes", async () => {
		let failWithdrawn = false;
		let env = await poolServer({ failWithdrawn: () => failWithdrawn });
		let demand = async () =>
			await (await env.req("GET", "/api/pool/demand", { login: "member" })).json();
		try {
			let doc = env.channel.id;
			let index = 0;
			let runner = async (of: string) => {
				let machine = await env.connectPool(`pool-${++index}`);
				await env.runtime.plannerAsked(of, "chat-send", "U_member");
				expect((await machine.poll([])).planners?.map((planner: { id: string }) => planner.id))
					.toEqual([of]);
				return machine;
			};
			await startFailed(env, await runner(doc), doc);
			await demand();
			let last = await runner(doc);
			failWithdrawn = true;
			await startFailed(env, last, doc);
			await demand();
			// Another document misses too: three runners in a row for two documents open the breaker.
			let two = await document(env, "Two");
			await startFailed(env, await runner(two), two);
			expect((await demand()).startBreaker).toMatchObject({ state: "open" });
			await last.disconnect();
			await Bun.sleep(20);
			failWithdrawn = false;
			env.advance(60_000);
			await demand();
			expect((await env.runtime.plannerStarting(doc))?.failure?.code).toBe("start-stalled");
			expect(await env.runtime.runnerStatus(doc)).toEqual({ os: "linux" });
		} finally {
			await env.cleanup();
		}
	});
});

describe("a document's Planner's start, as one record", () => {
	for (
		let ending of [
			"it attaches",
			"nobody uses it for a while",
			"an operator resets the breaker",
		] as const
	) {
		it(`ends whole when ${ending}: it no longer says why it started again, and its misses start over`, async () => {
			let env = await poolServer();
			let said = spyOn(console, "info").mockImplementation(() => {});
			try {
				let doc = env.channel.id;
				let m1 = await env.connectPool("pool-1");
				await env.runtime.plannerAsked(doc, "chat-send", "U_member");
				expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id))
					.toEqual([doc]);
				await startFailed(env, m1, doc);
				await env.req("GET", "/api/pool/demand", { login: "member" });
				await env.runtime.plannerAsked(doc, "chat-send", "U_member");
				expect(await env.runtime.plannerStarting(doc)).toMatchObject({ again: "start-failed" });
				let m2 = await env.connectPool("pool-2");
				if (ending === "it attaches") {
					expect((await m2.poll([])).planners?.map((planner: { id: string }) => planner.id))
						.toEqual([doc]);
					let link = await m2.backend(undefined, doc);
					await link.next("attached");
					await env.req("GET", "/api/pool/demand", { login: "member" });
					link.send({ type: "detach" });
					for (let deadline = Date.now() + 4_000; env.server.attachments.holding(doc);) {
						if (Date.now() > deadline) throw new Error("the Planner was never released");
						await Bun.sleep(50);
					}
				} else if (ending === "nobody uses it for a while") {
					env.advance(POOL_RUNNER_RELEASE_MS.windows);
					await env.runtime.sweep();
				} else {
					expect(
						(await env.req("POST", "/api/pool/start-breaker/reset", { login: "member" })).status,
					).toBe(200);
				}
				await env.runtime.plannerAsked(doc, "chat-send", "U_member");
				expect((await env.runtime.plannerStarting(doc))?.again).toBeUndefined();
				// It misses once more: a first miss again, so it moves rather than stalls.
				if (ending !== "it attaches") {
					expect((await m2.poll([])).planners?.map((planner: { id: string }) => planner.id))
						.toEqual([doc]);
				}
				await startFailed(env, m2, doc);
				await env.req("GET", "/api/pool/demand", { login: "member" });
				expect(env.notices.at(-1)?.[1]).toStartWith(
					"This session stopped before it connected to its machine, so it moved",
				);
				expect((await env.runtime.plannerStarting(doc))?.failure?.code).not.toBe("start-stalled");
			} finally {
				said.mockRestore();
				await env.cleanup();
			}
		});
	}
});

describe("a Planner whose start fails for its person's sake, their AI account", () => {
	it("keeps its runner, which no other machine would fix it on, and says why from the second exit", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await m1.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			for (let reason of ["auth", "quota", "rate-limited"]) {
				expect((await startFailed(env, m1, doc, 2, reason)).status).toBe(200);
				await env.req("GET", "/api/pool/demand", { login: "member" });
				expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", planner: "starting" });
			}
			expect((await env.runtime.plannerStarting(doc))?.failure?.reason).toBe(
				"Its AI provider's rate limit was reached (exit 1). The machine's log has the details",
			);
			// Its deadline still closes the runner, and its Chat says why it moved.
			env.advance(POOL_RUNNER_START_DEADLINE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(m1.id).closeWhy).toBe("start-deadline");
			expect(env.notices.map(([, text]) => text)).toEqual([
				"This session didn't connect to its machine within 10 minutes, so it moved to another "
				+ "one. Its AI provider's rate limit was reached (exit 1). The machine's log has the "
				+ "details.",
			]);
		} finally {
			await env.cleanup();
		}
	});

	it("never opens the pool's start breaker, however many people's keys are refused, and each stall says why", async () => {
		let env = await poolServer();
		try {
			let docs = [env.channel.id, await document(env, "Two"), await document(env, "Three")];
			let index = 0;
			// Each document misses on 2 runners in a row, refused its key on each: 6 runners, 3 people.
			for (let doc of docs) {
				for (let miss = 0; miss < 2; miss++) {
					let machine = await env.connectPool(`pool-${++index}`);
					await env.runtime.plannerAsked(doc, "chat-send", "U_member");
					expect((await machine.poll([])).planners?.map((planner: { id: string }) => planner.id))
						.toEqual([doc]);
					await startFailed(env, machine, doc, 2, "auth");
					env.advance(POOL_RUNNER_START_DEADLINE_MS);
					await env.req("GET", "/api/pool/demand", { login: "member" });
					expect(env.runtime.runnerState(machine.id).closeWhy).toBe("start-deadline");
				}
				expect((await env.runtime.plannerStarting(doc))?.failure).toMatchObject({
					code: "start-stalled",
					reason: "It didn't start on 2 machines in a row: its AI provider refused the "
						+ "sign-in or key it was given (exit 1). The machine's log has the details",
				});
			}
			let demand = await (await env.req("GET", "/api/pool/demand", { login: "member" })).json();
			expect(demand.startBreaker).toEqual({ state: "closed" });
		} finally {
			await env.cleanup();
		}
	});
});

describe("the pool's start breaker", () => {
	/** The breaker as the pool's demand tells it. */
	async function breaker(env: Awaited<ReturnType<typeof poolServer>>) {
		return (await (await env.req("GET", "/api/pool/demand", { login: "member" })).json())
			.startBreaker;
	}

	/**
	 * Expects the breaker as the demand tells it (`state`) to try again `wait` after the step that set
	 * it, which began at `from` on the monotonic clock. It tells the wait it has left from the wall
	 * clock's now, so the time that has passed since `from` may be gone from it.
	 */
	function expectRetryIn(
		env: Awaited<ReturnType<typeof poolServer>>,
		state: { retryAt: string },
		wait: number,
		from: number,
	) {
		let left = Date.parse(state.retryAt) - env.now();
		expect(left).toBeLessThanOrEqual(wait);
		// Less, at most, the time since `from` and the part of a millisecond its time drops.
		expect(left).toBeGreaterThanOrEqual(wait - (env.monotonic() - from) - 1);
	}

	/**
	 * Three documents' Planners fail to start, each on a runner of its own, with none attaching
	 * between, as each spare takes the one first in line: the breaker opens. Until then, it stays
	 * closed. `opening` is the monotonic clock as the failure that opened it began.
	 */
	async function opened() {
		let env = await poolServer();
		let docs = [env.channel.id, await document(env, "Two"), await document(env, "Three")];
		for (let doc of docs) await env.runtime.plannerAsked(doc, "chat-send", "U_member");
		let failed = new Set<string>();
		let opening = 0;
		for (let index = 1; failed.size < docs.length; index++) {
			expect(await breaker(env)).toEqual({ state: "closed" });
			let machine = await env.connectPool(`pool-${index}`);
			let [doc] = (await machine.poll([])).planners!.map((planner: { id: string }) => planner.id);
			opening = env.monotonic();
			await startFailed(env, machine, doc!);
			failed.add(doc!);
		}
		expect(await breaker(env)).toMatchObject({ state: "open" });
		return { env, docs, opening };
	}

	it("opens once three Planners in a row fail to start on three runners, and then no Planner takes a runner or asks for a VM, and each says why", async () => {
		let { env } = await opened();
		try {
			let later = await document(env, "Four");
			let spare = await env.connectPool("pool-4");
			await env.runtime.plannerAsked(later, "chat-send", "U_member");
			expect(await spare.poll([])).toEqual({ waiting: true });
			let demand = await (await env.req("GET", "/api/pool/demand", { login: "member" })).json();
			expect(demand.startBreaker).toMatchObject({ state: "open" });
			// A Planner held back asks the scaler for no VM.
			expect(demand.unplaceable).toEqual([]);
			expect(await env.runtime.plannerStarting(later)).toMatchObject({
				pool: true,
				failure: {
					reason:
						"Linux sessions are temporarily unavailable: several in a row failed to start, so Chopin paused new Linux sessions and tries again by itself in a few minutes",
					code: "pool-start-paused",
				},
			});
		} finally {
			await env.cleanup();
		}
	});

	it("Windows Planners failing to start pause only Windows starts: a Linux Planner still takes a runner", async () => {
		let env = await poolServer();
		try {
			let windows = [await document(env, "Win one"), await document(env, "Win two")];
			for (let doc of windows) {
				await env.storage.channels.setNeeds({ id: doc, needs: ["os:windows"] });
				await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			}
			// Three Windows runners in a row, for both Windows documents, and none attaches.
			let failed = 0;
			for (let index = 1; failed < 3; index++) {
				let machine = await env.connectPool(`pool-win-${index}`, "os:windows,arch:x64,size:8");
				let [doc] = (await machine.poll([])).planners!.map((planner: { id: string }) => planner.id);
				await startFailed(env, machine, doc!);
				failed++;
			}
			let demand = async () =>
				(await env.req("GET", "/api/pool/demand", { login: "member" })).json();
			expect((await demand()).startBreakers).toMatchObject({
				windows: { state: "open" },
				linux: { state: "closed" },
			});
			// A Windows Planner held back says plainly that Windows sessions are paused, not Linux ones.
			let held = await document(env, "Win three");
			await env.storage.channels.setNeeds({ id: held, needs: ["os:windows"] });
			await env.runtime.plannerAsked(held, "chat-send", "U_member");
			expect(await env.runtime.plannerStarting(held)).toMatchObject({
				failure: {
					code: "pool-start-paused",
					reason: expect.stringMatching(/^Windows sessions are temporarily unavailable/),
				},
			});
			// A Linux document's Planner still takes a Linux runner.
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			let linux = await env.connectPool("pool-linux-1");
			expect((await linux.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([env.channel.id]);
			// An operator's reset closes both.
			expect(
				(await env.req("POST", "/api/pool/start-breaker/reset", { login: "member", body: {} }))
					.status,
			)
				.toBe(200);
			expect((await demand()).startBreakers).toEqual({
				linux: { state: "closed" },
				windows: { state: "closed" },
			});
		} finally {
			await env.cleanup();
		}
	});

	it("never opens for one document alone, however often it is asked for, and opens once a second fails too", async () => {
		let env = await poolServer();
		try {
			let one = env.channel.id;
			let index = 0;
			for (let ask = 0; ask < 2; ask++) {
				// Each ask costs it at most the 2 runners its own stall allows.
				await env.runtime.plannerAsked(one, "chat-retry", "U_member");
				for (let miss = 0; miss < 2; miss++) {
					let machine = await env.connectPool(`pool-${++index}`);
					await env.runtime.plannerSeen(one);
					expect((await machine.poll([])).planners?.map((planner: { id: string }) => planner.id))
						.toEqual([one]);
					await startFailed(env, machine, one);
				}
				expect(await breaker(env)).toEqual({ state: "closed" });
			}
			// Another person's Planner fails on the pool too: the fault is the pool's.
			let two = await document(env, "Two");
			await env.runtime.plannerAsked(two, "chat-send", "U_member");
			let machine = await env.connectPool(`pool-${++index}`);
			expect((await machine.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([two]);
			await startFailed(env, machine, two);
			expect(await breaker(env)).toMatchObject({ state: "open" });
		} finally {
			await env.cleanup();
		}
	});

	it("counts only failures in a row: a Planner that starts anywhere between starts the count again", async () => {
		let env = await poolServer();
		try {
			let one = env.channel.id;
			await env.runtime.plannerAsked(one, "chat-send", "U_member");
			let first = await env.connectPool("pool-1");
			expect((await first.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([one]);
			await startFailed(env, first, one);
			// It starts on its next runner.
			let second = await env.connectPool("pool-2");
			await env.runtime.plannerAsked(one, "chat-send", "U_member");
			expect((await second.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([one]);
			let link = await second.backend(undefined, one);
			await link.next("attached");
			// Two more fail, for two other documents: two in a row, not three.
			let docs = [await document(env, "Two"), await document(env, "Three")];
			for (let doc of docs) await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			for (let index = 3; index <= 4; index++) {
				let machine = await env.connectPool(`pool-${index}`);
				let [doc] = (await machine.poll([])).planners!.map((planner: { id: string }) => planner.id);
				await startFailed(env, machine, doc!);
			}
			expect(await breaker(env)).toEqual({ state: "closed" });
		} finally {
			await env.cleanup();
		}
	});

	it("tries one Planner once its wait is up, and closes when it starts, so the rest take runners again", async () => {
		let { env } = await opened();
		try {
			let [four, five] = [await document(env, "Four"), await document(env, "Five")];
			let first = await env.connectPool("pool-4");
			let second = await env.connectPool("pool-5");
			await env.runtime.plannerAsked(four, "chat-send", "U_member");
			await env.runtime.plannerAsked(five, "chat-send", "U_member");
			env.advance(POOL_START_BREAKER_BACKOFF_MS);
			// Half-open: one try, and only one.
			let tried = (await first.poll([])).planners?.map((planner: { id: string }) => planner.id);
			expect(tried).toHaveLength(1);
			expect(await second.poll([])).toEqual({ waiting: true });
			expect(await breaker(env)).toMatchObject({ state: "half-open", probing: true });
			// The try starts: the breaker closes, and the next in line takes a runner.
			let link = await first.backend(undefined, tried![0]);
			await link.next("attached");
			expect(await breaker(env)).toEqual({ state: "closed" });
			let next = (await second.poll([])).planners?.map((planner: { id: string }) => planner.id);
			expect(next).toHaveLength(1);
			expect(next).not.toEqual(tried);
		} finally {
			await env.cleanup();
		}
	});

	it("waits out its time, not the wall clock: a step of the wall clock past its wait tries nothing early, and leaves the time it opened as it was", async () => {
		let { env, docs, opening } = await opened();
		try {
			let four = await document(env, "Four");
			let first = await env.connectPool("pool-4");
			await env.runtime.plannerAsked(four, "chat-send", "U_member");
			let openedAt = new Date(env.now()).toISOString();
			// The wall clock jumps past its wait, with no time passing.
			env.stepWall(2 * POOL_START_BREAKER_BACKOFF_MS);
			expect(await first.poll([])).toEqual({ waiting: true });
			let open = await breaker(env);
			expect(open).toMatchObject({ state: "open", openedAt });
			// It tries again once its wait is up, counted from the wall clock's now: not at a time past.
			expectRetryIn(env, open, POOL_START_BREAKER_BACKOFF_MS, opening);
			env.advance(POOL_START_BREAKER_BACKOFF_MS);
			let tried = (await first.poll([])).planners?.map((planner: { id: string }) => planner.id);
			expect(tried).toHaveLength(1);
			expect(await breaker(env)).toMatchObject({ state: "half-open", probing: true, openedAt });
			// The Planners it still holds back tell their people the same time it opened.
			for (let doc of [...docs, four].filter(value => value !== tried![0])) {
				expect((await env.runtime.plannerStarting(doc))?.failure).toMatchObject({
					code: "pool-start-paused",
					at: openedAt,
				});
			}
		} finally {
			await env.cleanup();
		}
	});

	it("asks the scaler for one VM once half-open, for one Planner however many wait; the rest say they're held back, and hear again once one tries", async () => {
		let { env, docs } = await opened();
		try {
			let more = [await document(env, "Four"), await document(env, "Five")];
			for (let doc of more) await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			let waiting = [...docs, ...more];
			let demand =
				async () => (await (await env.req("GET", "/api/pool/demand", { login: "member" })).json());
			let paused = { os: "linux", phase: "waiting", reason: "pool-start-paused" } as const;
			expect((await demand()).unplaceable).toEqual([]);
			for (let doc of waiting) expect(await env.runtime.runnerStatus(doc)).toEqual(paused);
			// Its wait is up: the settle that tells it so tells every waiting document too.
			env.runnerEvents.length = 0;
			env.advance(POOL_START_BREAKER_BACKOFF_MS);
			let half = await demand();
			for (let doc of waiting) expect(env.runnerEvents).toContain(doc);
			expect(half.startBreaker).toEqual(expect.objectContaining({ state: "half-open" }));
			expect(half.startBreaker.probing).toBeUndefined();
			expect(half.unplaceable).toEqual([expect.objectContaining({ count: 1 })]);
			expect(half.counts.find((value: { os: string }) => value.os === "linux").waiting).toBe(1);
			// One asks for a VM, first in line; every other says the pool holds it back.
			let statuses = await Promise.all(waiting.map(doc => env.runtime.runnerStatus(doc)));
			expect(statuses.filter(value => Bun.deepEquals(value, paused))).toHaveLength(4);
			let asking = waiting[statuses.findIndex(value => !Bun.deepEquals(value, paused))]!;
			expect(await env.runtime.plannerStarting(asking)).toMatchObject({ waiting: 1 });
			// It tries: none asks for a VM now, and the others hear they're still held back.
			env.runnerEvents.length = 0;
			let spare = await env.connectPool("pool-4");
			let tried = (await spare.poll([])).planners?.map((planner: { id: string }) => planner.id);
			expect(tried).toEqual([asking]);
			let trying = await demand();
			expect(trying.startBreaker).toMatchObject({ state: "half-open", probing: true });
			expect(trying.unplaceable).toEqual([]);
			for (let doc of waiting.filter(value => value !== asking)) {
				expect(env.runnerEvents).toContain(doc);
				expect(await env.runtime.runnerStatus(doc)).toEqual(paused);
			}
		} finally {
			await env.cleanup();
		}
	});

	for (
		let [how, leave] of [
			[
				"its runner is lost",
				async (
					env: Awaited<ReturnType<typeof poolServer>>,
					spare: { disconnect(): Promise<void> },
				) => {
					await spare.disconnect();
					// Its Planner never attached there: its machine is waited for, and the try is still its.
					expect(await breaker(env)).toMatchObject({ state: "half-open", probing: true });
					env.advance(POOL_RUNNER_RECOVERY_MS + 1_000);
					await env.req("GET", "/api/pool/demand", { login: "member" });
				},
			],

			[
				"its document moves to another OS",
				async (env: Awaited<ReturnType<typeof poolServer>>, _spare: unknown, doc: string) =>
					void await env.req("PUT", `/api/documents/${doc}/needs`, {
						login: "member",
						body: { os: "windows" },
					}),
			],
		] as const
	) {
		it(`gives its try up when ${how} before it starts, waits as long again, and then tries the next`, async () => {
			let { env } = await opened();
			try {
				let four = await document(env, "Four");
				await env.runtime.plannerAsked(four, "chat-send", "U_member");
				env.advance(POOL_START_BREAKER_BACKOFF_MS);
				let spare = await env.connectPool("pool-4");
				let [tried] = (await spare.poll([])).planners!.map((planner: { id: string }) => planner.id);
				expect(await breaker(env)).toMatchObject({ state: "half-open", probing: true });
				let from = env.monotonic();
				await leave(env, spare, tried!);
				await Bun.sleep(20);
				let state = await breaker(env);
				expect(state).toMatchObject({ state: "open" });
				// Nothing failed, so the wait isn't doubled.
				expectRetryIn(env, state, POOL_START_BREAKER_BACKOFF_MS, from);
				env.advance(POOL_START_BREAKER_BACKOFF_MS);
				let next = await env.connectPool("pool-5");
				expect((await next.poll([])).planners).toHaveLength(1);
				expect(await breaker(env)).toMatchObject({ state: "half-open", probing: true });
			} finally {
				await env.cleanup();
			}
		});
	}

	it("gives a Windows try up when its Windows runner is lost before it starts: the Windows breaker waits as long again, and the Linux one is untouched", async () => {
		let env = await poolServer();
		try {
			let windows = [await document(env, "Win one"), await document(env, "Win two")];
			for (let doc of windows) {
				await env.storage.channels.setNeeds({ id: doc, needs: ["os:windows"] });
				await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			}
			for (let index = 1; index <= 3; index++) {
				let machine = await env.connectPool(`pool-win-${index}`, "os:windows,arch:x64,size:8");
				let [doc] = (await machine.poll([])).planners!.map((planner: { id: string }) => planner.id);
				await startFailed(env, machine, doc!);
			}
			let breakers = async () =>
				(await (await env.req("GET", "/api/pool/demand", { login: "member" })).json())
					.startBreakers;
			expect(await breakers()).toMatchObject({
				windows: { state: "open" },
				linux: { state: "closed" },
			});
			let three = await document(env, "Win three");
			await env.storage.channels.setNeeds({ id: three, needs: ["os:windows"] });
			await env.runtime.plannerAsked(three, "chat-send", "U_member");
			env.advance(POOL_START_BREAKER_BACKOFF_MS);
			let spare = await env.connectPool("pool-win-4", "os:windows,arch:x64,size:8");
			expect((await spare.poll([])).planners).toHaveLength(1);
			expect((await breakers()).windows).toMatchObject({ state: "half-open", probing: true });
			// Its runner goes before its Planner attaches, and never comes back.
			await spare.disconnect();
			env.advance(POOL_RUNNER_RECOVERY_MS + 1_000);
			let from = env.monotonic();
			await env.req("GET", "/api/pool/demand", { login: "member" });
			await Bun.sleep(20);
			let after = await breakers();
			expect(after.windows).toMatchObject({ state: "open" });
			// Nothing failed, so the wait isn't doubled.
			expectRetryIn(env, after.windows, POOL_START_BREAKER_BACKOFF_MS, from);
			expect(after.linux).toEqual({ state: "closed" });
			env.advance(POOL_START_BREAKER_BACKOFF_MS);
			let next = await env.connectPool("pool-win-5", "os:windows,arch:x64,size:8");
			expect((await next.poll([])).planners).toHaveLength(1);
			expect((await breakers()).windows).toMatchObject({ state: "half-open", probing: true });
		} finally {
			await env.cleanup();
		}
	});

	/** `doc`'s Planner fails to start on two runners in a row: it stalls, and takes no third. */
	async function stalled(env: Awaited<ReturnType<typeof poolServer>>, doc: string, from: number) {
		for (let index = from; index < from + 2; index++) {
			let machine = await env.connectPool(`pool-${index}`);
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await machine.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([doc]);
			await startFailed(env, machine, doc);
		}
		expect((await env.runtime.plannerStarting(doc))?.failure?.reason).toBe(
			"It didn't start on 2 machines in a row: it stopped before it connected (exit 1). "
				+ "The machine's log has the details",
		);
	}

	it("a reset that couldn't ask again for a stalled document, as while the database is away, asks for it when sent again", async () => {
		let env = await poolServer();
		let said = spyOn(console, "info").mockImplementation(() => {});
		try {
			let waiting = env.channel.id;
			await stalled(env, waiting, 1);
			// Nobody has it open since, so nothing but the reset asks for its Planner.
			env.advance(POOL_RUNNER_RELEASE_MS.windows);
			await env.runtime.sweep();
			await env.storage.chatQueue.put(env.lease as never, {
				channelId: waiting,
				thread: "",
				entryId: "e1",
				userId: "U_member",
				handle: "member",
				createdAt: new Date(env.now()),
			});
			let spare = await env.connectPool("pool-6");
			expect(await spare.poll([])).toEqual({ waiting: true });
			// The stall is cleared, then the database doesn't answer what waits in its line.
			let away = spyOn(env.storage.chatQueue, "list").mockImplementationOnce(async () => {
				throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
			});
			try {
				expect((await env.req("POST", "/api/pool/start-breaker/reset", { login: "member" })).status)
					.toBe(503);
			} finally {
				away.mockRestore();
			}
			expect(await spare.poll([])).toEqual({ waiting: true });
			// Sent again, the reset asks for it, though it is no longer stalled.
			expect((await env.req("POST", "/api/pool/start-breaker/reset", { login: "member" })).status)
				.toBe(200);
			expect((await spare.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([waiting]);
			expect(said.mock.calls.map(call => call.join(" "))).toContain(
				"chopin: member reset the pool's start breaker, clearing 0 documents' start stalls "
					+ "and asking again for the 1 with messages waiting",
			);
		} finally {
			said.mockRestore();
			await env.cleanup();
		}
	});

	it("an operator's reset clears every document's start stall, unused for a while or not, and asks again at once for one whose message waits for its Planner", async () => {
		let env = await poolServer();
		let said = spyOn(console, "info").mockImplementation(() => {});
		try {
			let quiet = env.channel.id;
			let waiting = await document(env, "Waiting");
			await stalled(env, quiet, 1);
			// A Planner starts on the pool between, so the two stalls are no streak that opens the breaker.
			let starts = await document(env, "Starts");
			let host = await env.connectPool("pool-3");
			await env.runtime.plannerAsked(starts, "chat-send", "U_member");
			expect((await host.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([starts]);
			let link = await host.backend(undefined, starts);
			await link.next("attached");
			await stalled(env, waiting, 4);
			// Nobody has either open since: idling ends no stall.
			env.advance(POOL_RUNNER_RELEASE_MS.windows);
			await env.runtime.sweep();
			// A message waits in Waiting's line for its Planner.
			await env.storage.chatQueue.put(env.lease as never, {
				channelId: waiting,
				thread: "",
				entryId: "e1",
				userId: "U_member",
				handle: "member",
				createdAt: new Date(env.now()),
			});
			let spare = await env.connectPool("pool-6");
			expect(await spare.poll([])).toEqual({ waiting: true });
			let reset = await env.req("POST", "/api/pool/start-breaker/reset", { login: "member" });
			expect(reset.status).toBe(200);
			// Asked for again at once: a spare takes it, with nothing sent again.
			expect((await spare.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([waiting]);
			// The other, with nothing waiting, isn't asked for: no longer stalled, it is placed again
			// once its people use it.
			expect(await env.runtime.runnerStatus(quiet)).toEqual({ os: "linux" });
			expect(await env.runtime.plannerStarting(quiet)).toBeUndefined();
			await env.runtime.plannerAsked(quiet, "chat-send", "U_member");
			let next = await env.connectPool("pool-7");
			expect((await next.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([quiet]);
			// The operator's reset is in the server's log, with what it did.
			expect(said.mock.calls.map(call => call.join(" "))).toContain(
				"chopin: member reset the pool's start breaker, clearing 2 documents' start stalls "
					+ "and asking again for the 1 with messages waiting",
			);
		} finally {
			said.mockRestore();
			await env.cleanup();
		}
	});

	it(
		"keeps a stall through a while unused: opened again while the fault lasts, it takes no new runner until someone asks",
		async () => {
			let env = await poolServer();
			try {
				let doc = env.channel.id;
				await stalled(env, doc, 1);
				// Nobody has it open for a while; then someone opens it, which isn't asking.
				env.advance(POOL_RUNNER_RELEASE_MS.windows);
				await env.runtime.sweep();
				await env.runtime.plannerSeen(doc);
				expect((await env.runtime.plannerStarting(doc))?.failure?.code).toBe("start-stalled");
				let spare = await env.connectPool("pool-3");
				expect(await spare.poll([])).toEqual({ waiting: true });
				// Asking for it lifts the stall.
				await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
				expect((await spare.poll([])).planners?.map((planner: { id: string }) => planner.id))
					.toEqual([doc]);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it("waits twice as long when its try fails too, and an operator can close it at once", async () => {
		let { env } = await opened();
		try {
			let four = await document(env, "Four");
			let first = await env.connectPool("pool-4");
			await env.runtime.plannerAsked(four, "chat-send", "U_member");
			env.advance(POOL_START_BREAKER_BACKOFF_MS);
			let [tried] = (await first.poll([])).planners!.map((planner: { id: string }) => planner.id);
			let from = env.monotonic();
			await startFailed(env, first, tried!);
			let state = await breaker(env);
			expect(state).toMatchObject({ state: "open" });
			expectRetryIn(env, state, 2 * POOL_START_BREAKER_BACKOFF_MS, from);
			let reset = await env.req("POST", "/api/pool/start-breaker/reset", { login: "member" });
			expect(reset.status).toBe(200);
			expect(await reset.json()).toEqual({
				startBreaker: { state: "closed" },
				startBreakers: { linux: { state: "closed" }, windows: { state: "closed" } },
			});
			let second = await env.connectPool("pool-5");
			expect((await second.poll([])).planners).toHaveLength(1);
		} finally {
			await env.cleanup();
		}
	});

	it("hands its try on, staying half-open, when the Planner trying waits for its person to sign in again", async () => {
		let env = await poolServer();
		try {
			// rival's three Planners fail to start, each on a runner of its own: the breaker opens.
			let docs = [env.channel.id, await document(env, "Two"), await document(env, "Three")];
			for (let doc of docs) await env.runtime.plannerAsked(doc, "chat-send", "U_rival");
			for (let index = 1; index <= docs.length; index++) {
				let machine = await env.connectPool(`pool-${index}`);
				let [doc] = (await machine.poll([])).planners!.map((planner: { id: string }) => planner.id);
				await startFailed(env, machine, doc!);
			}
			expect(await breaker(env)).toMatchObject({ state: "open" });
			let mine = await document(env, "Mine");
			let first = await env.connectPool("pool-4");
			let second = await env.connectPool("pool-5");
			env.advance(POOL_START_BREAKER_BACKOFF_MS);
			// The first in line, one of rival's, is the try.
			let [tried] = (await first.poll([])).planners!.map((planner: { id: string }) => planner.id);
			expect(docs).toContain(tried!);
			expect(await breaker(env)).toMatchObject({ state: "half-open", probing: true });
			await env.runtime.plannerAsked(mine, "chat-send", "U_member");
			// rival signs out before it starts: that says nothing of the pool's machines.
			await env.signOut("rival");
			let state = await breaker(env);
			expect(state).toMatchObject({ state: "half-open" });
			expect(state).not.toHaveProperty("probing");
			// The next Planner that may start is the try, and its start closes the breaker.
			expect((await second.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([mine]);
			let link = await second.backend(undefined, mine);
			await link.next("attached");
			expect(await breaker(env)).toEqual({ state: "closed" });
			// However long rival stays away, their Planner's hold never opens it again.
			env.advance(POOL_RUNNER_START_DEADLINE_MS + 60_000);
			expect(await breaker(env)).toEqual({ state: "closed" });
			expect(env.runtime.runnerState(first.id)).toMatchObject({ vm: "open", planner: "starting" });
		} finally {
			await env.cleanup();
		}
	});
});

/** The documents a pool machine's poll says to run the Planners of. */
function told(poll: { planners?: Array<{ id: string }> }) {
	return poll.planners?.map(planner => planner.id);
}

/** The pool settles, as the scaler's read of its demand makes it, as member, who is signed in. */
async function tick(env: Awaited<ReturnType<typeof poolServer>>) {
	return (await env.req("GET", "/api/pool/demand", { login: "member" })).json();
}

describe("a Planner whose person isn't signed in to Chopin now", () => {
	it("takes no runner and asks for no VM, and a spare takes it once its person signs in again", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			// rival signed out of Chopin; a message they sent before asks for their Planner again.
			await env.signOut("rival");
			let spare = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_rival");
			expect(await spare.poll([])).toEqual({ waiting: true });
			expect((await tick(env)).unplaceable).toEqual([]);
			expect(env.runtime.runnerState(spare.id).vm).toBe("spare");
			// However long they are away, nothing of it counts against the pool.
			env.advance(POOL_RUNNER_START_DEADLINE_MS + 60_000);
			expect(await spare.poll([])).toEqual({ waiting: true });
			expect((await tick(env)).startBreaker).toEqual({ state: "closed" });
			await env.signIn("rival");
			expect(told(await spare.poll([]))).toEqual([doc]);
		} finally {
			await env.cleanup();
		}
	});

	it("waits on its runner when its person signs out as it starts, never missing its start for that, and lets the runner go 30 minutes on, saying why, though someone keeps the document open", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_rival");
			expect(told(await m1.poll([]))).toEqual([doc]);
			// Its backend is slow to start, and rival signs out before it attaches.
			env.advance(POOL_RUNNER_START_DEADLINE_MS - 30_000);
			await tick(env);
			await env.signOut("rival");
			await tick(env);
			// member keeps the document open all the while, and asks nothing of its Planner: it waits
			// out the release time, from when rival signed out.
			for (let waited = 0; waited < POOL_RUNNER_RELEASE_MS.windows; waited += 5 * 60_000) {
				env.advance(
					waited + 5 * 60_000 < POOL_RUNNER_RELEASE_MS.windows ? 5 * 60_000 : 5 * 60_000 - 1_000,
				);
				await env.runtime.plannerSeen(doc);
				await env.runtime.sweep();
				let demand = await tick(env);
				expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", planner: "starting" });
				expect(demand.startBreaker).toEqual({ state: "closed" });
			}
			expect(env.notices).toEqual([]);
			env.advance(1_000);
			await tick(env);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "spent", closeWhy: "idle" });
			expect(env.notices).toEqual([[
				doc,
				"This session let its machine go because @rival isn't signed in to Chopin, and it runs on "
				+ "their sign-in. Once they sign in again at https://chopin.test, a message starts it again.",
			]]);
			expect((await env.runtime.plannerStarting(doc))?.failure).toBeUndefined();
			// Whoever asks next has it started for them, on a runner of its own.
			let m2 = await env.connectPool("pool-2");
			await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
			expect(told(await m2.poll([]))).toEqual([doc]);
		} finally {
			await env.cleanup();
		}
	});

	it("waits as a signed-out one does when GitHub refuses its person's sign-in as it starts: no missed start, and its runner goes 30 minutes on, saying why", async () => {
		// GitHub refuses every refresh: the person revoked Chopin's authorization, or it expired.
		let env = await poolServer({
			refresh: async () => {
				throw new GitHubTokenError("The refresh token was revoked", 401, true);
			},
		});
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_rival");
			expect(told(await m1.poll([]))).toEqual([doc]);
			// rival's GitHub token is due for its refresh as their Planner asks for its credential.
			env.logins.skewMs = 8 * 60 * 60_000;
			let refused = await env.req("POST", "/api/connector/planner", {
				token: m1.token,
				body: { document: doc },
			});
			expect(refused.status).toBe(409);
			expect((await refused.json()).error).toBe("requester-sign-in-required");
			env.logins.skewMs = 0;
			// The refusal ended their sign-in here, which the runner sees as the pool settles.
			await tick(env);
			for (let waited = 0; waited < POOL_RUNNER_RELEASE_MS.windows; waited += 5 * 60_000) {
				env.advance(
					waited + 5 * 60_000 < POOL_RUNNER_RELEASE_MS.windows ? 5 * 60_000 : 5 * 60_000 - 1_000,
				);
				let demand = await tick(env);
				expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", planner: "starting" });
				expect(demand.startBreaker).toEqual({ state: "closed" });
			}
			expect(env.notices).toEqual([]);
			env.advance(1_000);
			await tick(env);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ closeWhy: "idle" });
			expect(env.notices).toEqual([[
				doc,
				"This session let its machine go because @rival isn't signed in to Chopin, and it runs on "
				+ "their sign-in. Once they sign in again at https://chopin.test, a message starts it again.",
			]]);
		} finally {
			await env.cleanup();
		}
	});

	it("never holds a build's runner for its person's sign-in, nor tells Chat anything of it: the runner is let go as idle runners are", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			env.builds.set("b1", { state: "queued", connectionId: POOL_CHOICE });
			await env.runtime.pool.asked({
				id: "b1",
				user: "U_rival",
				repositoryId: env.channel.repositoryId,
				createdAt: new Date(env.now()).toISOString(),
			} as never, doc);
			let m1 = await env.connectPool("pool-1");
			await m1.pollWork();
			await tick(env);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({
				vm: "open",
				planner: "none",
				runs: 1,
			});
			// rival signs out while their build runs, and it runs past the release time.
			await env.signOut("rival");
			await tick(env);
			env.advance(POOL_RUNNER_RELEASE_MS.windows + 60_000);
			await tick(env);
			env.builds.get("b1")!.state = "succeeded";
			await tick(env);
			// Its release time runs from when it went quiet, as any runner's.
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", runs: 0 });
			env.advance(POOL_RUNNER_RELEASE_MS.windows);
			await tick(env);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ closeWhy: "idle" });
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("keeps the runner of a turn that runs for 2 hours after its person signs out, and starts its wait only once the turn ends", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_rival");
			expect(told(await m1.poll([]))).toEqual([doc]);
			let link = await m1.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await m1.poll([doc]);
			let started = link.next("start").then(start =>
				link.send({ type: "started", session: start.session })
			);
			let session = await env.server.links.at(-1)!.startSession("s1", {
				channelId: doc,
				isolated: false,
			});
			await started;
			let turn = session.doPromptTurn({
				prompt: "build it",
				skills: [],
				tools: [],
				emit: () => {},
			});
			let { turn: id } = await link.next("turn");
			await tick(env);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", planner: "running-turn" });
			// rival signs out, and the turn, a long build, runs on for 2 hours.
			await env.signOut("rival");
			for (let waited = 0; waited < 2 * 60 * 60_000; waited += 5 * 60_000) {
				env.advance(5 * 60_000);
				await tick(env);
				expect(env.runtime.runnerState(m1.id)).toMatchObject({
					vm: "open",
					planner: "running-turn",
				});
			}
			link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
			await turn;
			link.send({
				type: "flushed",
				session: "s1",
				turn: id,
				flushed: true,
				snapshot: null,
				omitted: [],
			});
			await Bun.sleep(20);
			await tick(env);
			// The turn finished: its runner's wait for rival starts now, not when they signed out.
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", planner: "idle" });
			env.advance(POOL_RUNNER_RELEASE_MS.windows - 60_000);
			await tick(env);
			expect(env.runtime.runnerState(m1.id).vm).toBe("open");
			env.advance(60_000);
			await tick(env);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ closeWhy: "idle" });
		} finally {
			await env.cleanup();
		}
	});

	it("still misses its start where its machine says it failed to start it while its person is signed out", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_rival");
			expect(told(await m1.poll([]))).toEqual([doc]);
			await env.signOut("rival");
			await tick(env);
			env.advance(POOL_RUNNER_START_DEADLINE_MS);
			await tick(env);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", planner: "starting" });
			// Its backend exits before it attaches, for the machine's sake: the deadline counts again.
			expect((await startFailed(env, m1, doc, 1)).status).toBe(200);
			await tick(env);
			expect(env.runtime.runnerState(m1.id).closeWhy).toBe("start-deadline");
			expect(env.notices.map(([, text]) => text)).toEqual([
				NOTICES["start-moved"](
					"It stopped before it connected (exit 1). The machine's log has the details",
				),
			]);
		} finally {
			await env.cleanup();
		}
	});

	it("after a crash, waits on its runner when asked for again for someone who signed out, missing nothing, and lets the runner go 30 minutes on", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_rival");
			expect(told(await m1.poll([]))).toEqual([doc]);
			await (await m1.backend(undefined, doc)).next("attached");
			await env.signOut("rival");
			await env.restart("crash", 0, "restored");
			await m1.reconnect();
			// A message rival sent before the crash asks for their Planner again.
			await env.runtime.plannerAsked(doc, "chat-send", "U_rival");
			await m1.poll([doc]);
			for (let waited = 0; waited < POOL_RUNNER_RELEASE_MS.windows; waited += 5 * 60_000) {
				env.advance(
					waited + 5 * 60_000 < POOL_RUNNER_RELEASE_MS.windows ? 5 * 60_000 : 5 * 60_000 - 1_000,
				);
				await m1.poll([doc]);
				let demand = await tick(env);
				expect(demand.startBreaker).toEqual({ state: "closed" });
				expect(env.runtime.runnerState(m1.id).vm).toBe("open");
			}
			expect(env.notices).toEqual([]);
			env.advance(1_000);
			await tick(env);
			expect(env.runtime.runnerState(m1.id)).toMatchObject({ closeWhy: "idle" });
			expect(env.notices).toEqual([[
				doc,
				"This session let its machine go because @rival isn't signed in to Chopin, and it runs on "
				+ "their sign-in. Once they sign in again at https://chopin.test, a message starts it again.",
			]]);
		} finally {
			await env.cleanup();
		}
	});

	it("after a deploy, re-attaches on its runner with no browser open while its person is still signed in", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_rival");
			expect(told(await m1.poll([]))).toEqual([doc]);
			await (await m1.backend(undefined, doc)).next("attached");
			await tick(env);
			// A deploy at night: rival's browser is closed, and their sign-in is still good.
			await env.restart("handover", 0, "restored");
			await m1.reconnect();
			await m1.poll([doc]);
			await (await m1.backend(undefined, doc)).next("attached");
			for (let waited = 0; waited < 2 * POOL_RUNNER_START_DEADLINE_MS; waited += 5 * 60_000) {
				env.advance(5 * 60_000);
				let demand = await tick(env);
				expect(demand.startBreaker).toEqual({ state: "closed" });
				expect(env.server.attachments.attached(doc)).toBe(true);
				expect(env.runtime.runnerState(m1.id)).toMatchObject({ vm: "open", planner: "idle" });
			}
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});
});

/**
 * A runner's 12 hours only limit its reuse: past them it takes nothing new, what runs there runs to
 * its end, as a Devin session runs as long as its work does, and the next message wakes elsewhere.
 */
describe("a runner past its 12 hours", () => {
	it(
		"lets a reply under way there finish, however long, then saves and closes, saying nothing; the document's next build and reply start on another machine",
		async () => {
			let env = await poolServer();
			try {
				let doc = env.channel.id;
				let { m1, link, session } = await unsavedTurn(env);
				let handle = await session.doPromptTurn({
					prompt: "plan",
					skills: [],
					tools: [],
					emit: () => {},
				});
				let done = Promise.resolve(handle.done).catch((error: unknown) => error);
				let { turn } = await link.next("turn");
				let m2 = await env.connectPool("pool-2");
				let demand = () => env.req("GET", "/api/pool/demand", { login: "member" });
				// Six hours past its 12, the reply still runs there.
				env.advance(POOL_RUNNER_MAX_LIFE_MS + 6 * 3_600_000);
				await demand();
				expect(env.runtime.runnerState(m1.id)).toMatchObject({
					vm: "closing",
					closeWhy: "max-life",
					planner: "running-turn",
					stopping: false,
				});
				expect(await Promise.race([done, Bun.sleep(50).then(() => "running")])).toBe("running");
				// A build asked meanwhile starts on neither: not on the old runner, nor on another while
				// the old one is still the document's.
				env.builds.set("b1", { state: "queued", connectionId: POOL_CHOICE });
				await env.runtime.pool.asked({
					id: "b1",
					user: "U_member",
					repositoryId: env.channel.repositoryId,
					createdAt: new Date(env.now()).toISOString(),
				} as never, doc);
				await m1.pollWork();
				await m2.pollWork();
				expect(env.builds.get("b1")!.connectionId).toBe(POOL_CHOICE);
				// The reply ends, and saves: its Planner stops there, nothing is dropped, and the runner is
				// spent.
				link.send({ type: "turn-end", session: "s1", turn, status: "finished" });
				expect(await done).not.toBeInstanceOf(Error);
				link.send({
					type: "flushed",
					session: "s1",
					turn,
					flushed: true,
					snapshot: "snap-2",
					omitted: [],
				});
				await Bun.sleep(20);
				await demand();
				await demand();
				expect(env.runtime.runnerState(m1.id).vm).toBe("spent");
				// The build, then the next reply's Planner, start on the other machine.
				await m2.pollWork();
				expect(env.builds.get("b1")!.connectionId).not.toBe(POOL_CHOICE);
				await env.runtime.plannerAsked(doc, "chat-retry", "U_member");
				expect((await m2.poll([])).planners?.map((p: { id: string }) => p.id)).toEqual([doc]);
				let l2 = await m2.backend(AGENT_FEATURES.portableIdle);
				await l2.next("attached");
				await m2.poll([doc]);
				expect(env.runtime.runnerState(m2.id)).toMatchObject({ vm: "open", planner: "idle" });
				expect(env.notices).toEqual([]);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);
});

/**
 * How long a runner stayed open, its document in use (`used`) or not, a minute at a time with the
 * sweep and the demand poll each minute: when it closed, or undefined if it never did within
 * `withinMs`.
 */
async function closedAt(
	env: Awaited<ReturnType<typeof poolServer>>,
	machineId: string,
	withinMs: number,
	used = true,
) {
	for (let at = 60_000; at <= withinMs; at += 60_000) {
		if (used) await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
		env.advance(60_000);
		await env.runtime.sweep();
		await env.req("GET", "/api/pool/demand", { login: "member" });
		if (env.runtime.runnerState(machineId).vm !== "open") return at;
	}
	return undefined;
}

describe("a runner's sleep, as a Devin session's", () => {
	type Env = Awaited<ReturnType<typeof poolServer>>;
	const LINUX = "os:linux,arch:x64,size:8";
	const WINDOWS = "os:windows,arch:x64,size:8";
	/** A Planner attached and idle with nothing unsaved on a runner of `labels`, its document needing that OS. */
	let attachedOn = async (env: Env, labels: string) => {
		if (labels === WINDOWS) {
			await env.req("PUT", `/api/documents/${env.channel.id}/needs`, {
				login: "member",
				body: { needs: ["os:windows"] },
			});
		}
		let machine = await env.connectPool("pool-1", labels);
		await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
		expect((await machine.poll([])).planners).toHaveLength(1);
		let link = await machine.backend(AGENT_FEATURES.portableIdle);
		await link.next("attached");
		await machine.poll([env.channel.id]);
		return { machine, link };
	};

	it(
		"stays at 30 minutes on Linux when snapshot images are off, both used and unused",
		async () => {
			for (let used of [true, false]) {
				let env = await poolServer();
				try {
					let { machine } = await attachedOn(env, LINUX);
					expect(await closedAt(env, machine.id, 2 * 60 * 60_000, used), String(used)).toBe(
						30 * 60_000,
					);
					expect(env.runtime.runnerState(machine.id).closeWhy).toBe("idle");
				} finally {
					await env.cleanup();
				}
			}
		},
		60_000,
	);

	it(
		"sleeps a runner its document still uses after its OS's idle time with snapshot images on: 5 minutes on Linux, 30 on Windows",
		async () => {
			for (let [labels, minutes] of [[LINUX, 5], [WINDOWS, 30]] as const) {
				let env = await poolServer({ snapshotImages: true });
				try {
					let { machine } = await attachedOn(env, labels);
					expect(await closedAt(env, machine.id, 2 * 60 * 60_000)).toBe(minutes * 60_000);
					expect(env.runtime.runnerState(machine.id).closeWhy).toBe("idle");
				} finally {
					await env.cleanup();
				}
			}
		},
		60_000,
	);

	it(
		"takes an operator's release time, 5 to 120 minutes, on every OS, whether its document is used or not",
		async () => {
			for (let labels of [LINUX, WINDOWS]) {
				for (let minutes of [5, 120]) {
					for (let used of [true, false]) {
						let env = await poolServer({
							snapshotImages: true,
							poolRunnerReleaseMs: minutes * 60_000,
						});
						try {
							let { machine } = await attachedOn(env, labels);
							expect(
								await closedAt(env, machine.id, 3 * 60 * 60_000, used),
								`${labels} ${minutes} ${used}`,
							)
								.toBe(minutes * 60_000);
							expect(env.runtime.runnerState(machine.id).closeWhy).toBe("idle");
						} finally {
							await env.cleanup();
						}
					}
				}
			}
		},
		60_000,
	);

	it(
		"never cuts a turn that runs past a Linux runner's 5 minutes, and counts them from its end",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { machine, link } = await attachedOn(env, LINUX);
				let started = link.next("start").then(start =>
					link.send({ type: "started", session: start.session })
				);
				let session = await env.server.links.at(-1)!.startSession("s1", {
					channelId: env.channel.id,
					isolated: false,
				});
				await started;
				let turn = session.doPromptTurn({
					prompt: "long work",
					skills: [],
					tools: [],
					emit: () => {},
				});
				let { turn: id } = await link.next("turn");
				expect(await closedAt(env, machine.id, 20 * 60_000)).toBeUndefined();
				expect(env.runtime.runnerState(machine.id)).toMatchObject({
					vm: "open",
					planner: "running-turn",
				});
				link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
				await turn;
				link.send({
					type: "flushed",
					session: "s1",
					turn: id,
					flushed: true,
					snapshot: null,
					omitted: [],
				});
				await Bun.sleep(20);
				expect(await closedAt(env, machine.id, 2 * 60 * 60_000)).toBe(5 * 60_000);
				expect(env.runtime.runnerState(machine.id).closeWhy).toBe("idle");
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"lets a document nobody uses go after its runner's OS idle time with snapshot images on: 5 minutes on Linux, 30 on Windows",
		async () => {
			for (let [labels, minutes] of [[LINUX, 5], [WINDOWS, 30]] as const) {
				let env = await poolServer({ snapshotImages: true });
				try {
					let { machine } = await attachedOn(env, labels);
					expect(await closedAt(env, machine.id, 2 * 60 * 60_000, false)).toBe(minutes * 60_000);
					expect(env.runtime.runnerState(machine.id).closeWhy).toBe("idle");
				} finally {
					await env.cleanup();
				}
			}
		},
		60_000,
	);

	it(
		"a wall-clock step forward or back neither ends an unused Linux Planner early nor stretches its 5-minute window",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { machine } = await attachedOn(env, LINUX);
				// Jump wall clock +10 min with only 1 min of monotonic time elapsed: stays open.
				env.stepWall(10 * 60_000);
				env.advance(60_000);
				await env.runtime.sweep();
				await env.req("GET", "/api/pool/demand", { login: "member" });
				expect(env.runtime.runnerState(machine.id)).toMatchObject({ vm: "open" });
				// Jump wall clock -20 min, then advance the remaining 4m01s monotonic: releases on time.
				env.stepWall(-20 * 60_000);
				env.advance(4 * 60_000 + 1_000);
				await env.runtime.sweep();
				await env.req("GET", "/api/pool/demand", { login: "member" });
				expect(env.runtime.runnerState(machine.id)).toMatchObject({
					vm: "spent",
					closeWhy: "idle",
				});
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"bounds serial idle-time storage reads per sweep oldest-first and drains remaining due documents on the next sweep without starving Linux behind Windows",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				// 1. 40 due Linux documents: sweep 1 reads 32 oldest-first, sweep 2 reads the remaining 8.
				let docs: string[] = [];
				for (let i = 0; i < 40; i++) {
					let id = await document(env, `Due-${i}`);
					docs.push(id);
					await env.runtime.plannerSeen(id);
					env.advance(1_000);
				}
				env.advance(6 * 60_000);
				let reads: string[] = [];
				let orig = env.storage.channels.get.bind(env.storage.channels);
				env.storage.channels.get = async (id: string) => {
					if ((new Error().stack ?? "").includes("plannerIdleMs")) reads.push(id);
					return orig(id);
				};
				await env.runtime.sweep();
				expect(reads).toEqual(docs.slice(0, 32));
				reads = [];
				await env.runtime.sweep();
				expect(reads).toEqual(docs.slice(32));
				reads = [];
				await env.runtime.sweep();
				expect(reads).toEqual([]);

				// 2. 35 older Windows documents (10 min idle, not yet past 30 min) do not starve a newer
				// Linux document (6 min idle) across consecutive sweeps.
				env.storage.channels.get = orig;
				let winDocs: string[] = [];
				for (let i = 0; i < 35; i++) {
					let id = await document(env, `Win-${i}`);
					await env.storage.channels.setNeeds({ id, needs: ["os:windows"] });
					winDocs.push(id);
					await env.runtime.plannerSeen(id);
					env.advance(1_000);
				}
				env.advance(4 * 60_000);
				let linuxDoc = await document(env, "Linux-behind-win");
				await env.runtime.plannerSeen(linuxDoc);
				env.advance(6 * 60_000);
				reads = [];
				env.storage.channels.get = async (id: string) => {
					if ((new Error().stack ?? "").includes("plannerIdleMs")) reads.push(id);
					return orig(id);
				};
				await env.runtime.sweep();
				expect(reads).toHaveLength(32);
				expect(reads).not.toContain(linuxDoc);
				reads = [];
				await env.runtime.sweep();
				expect(reads).toContain(linuxDoc);

				// 3. A later due document deleted while an earlier OS read is pending is skipped without
				// reading its OS or reintroducing stale ordering metadata.
				env.storage.channels.get = orig;
				let first = await document(env, "Del-first");
				let second = await document(env, "Del-second");
				await env.runtime.plannerSeen(first);
				env.advance(1_000);
				await env.runtime.plannerSeen(second);
				env.advance(6 * 60_000);
				let deleted = (await env.storage.channels.get(second))!;
				reads = [];
				env.storage.channels.get = async (id: string) => {
					if ((new Error().stack ?? "").includes("plannerIdleMs")) {
						reads.push(id);
						if (id === first) await env.runtime.documentsDeleted([deleted], "alice");
					}
					return orig(id);
				};
				await env.runtime.sweep();
				expect(reads).toContain(first);
				expect(reads).not.toContain(second);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"gives previously checked due documents a share of the read budget under sustained first-check bursts",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				// 20 Windows documents checked once at 6 min idle (not yet past 30 min threshold).
				let winDocs: string[] = [];
				for (let i = 0; i < 20; i++) {
					let id = await document(env, `Win-recheck-${i}`);
					await env.storage.channels.setNeeds({ id, needs: ["os:windows"] });
					winDocs.push(id);
					await env.runtime.plannerSeen(id);
					env.advance(1_000);
				}
				env.advance(6 * 60_000);
				await env.runtime.sweep();

				// Sustained load: 40 newly due unchecked documents arrive before sweep 2, and another 40
				// before sweep 3, while the 20 Windows documents are now past 30 min idle.
				let orig = env.storage.channels.get.bind(env.storage.channels);
				let addBurst = async (prefix: string) => {
					for (let i = 0; i < 40; i++) {
						let id = await document(env, `${prefix}-${i}`);
						await env.storage.channels.setNeeds({ id, needs: ["os:windows"] });
						await env.runtime.plannerSeen(id);
						env.advance(1_000);
					}
					env.advance(6 * 60_000);
				};
				env.advance(25 * 60_000);
				await addBurst("Burst-A");
				let reads: string[] = [];
				env.storage.channels.get = async (id: string) => {
					if ((new Error().stack ?? "").includes("plannerIdleMs")) reads.push(id);
					return orig(id);
				};
				await env.runtime.sweep();
				expect(reads).toHaveLength(32);
				// 16 of the 20 previously checked Windows documents are rechecked on sweep 2.
				let recheckedSweep2 = reads.filter(id => winDocs.includes(id));
				expect(recheckedSweep2).toHaveLength(16);
				expect(recheckedSweep2).toEqual(winDocs.slice(0, 16));

				// Another 40 newly due unchecked documents arrive before sweep 3: the remaining 4
				// Windows documents still get rechecked instead of starving.
				env.storage.channels.get = orig;
				await addBurst("Burst-B");
				reads = [];
				env.storage.channels.get = async (id: string) => {
					if ((new Error().stack ?? "").includes("plannerIdleMs")) reads.push(id);
					return orig(id);
				};
				await env.runtime.sweep();
				expect(reads).toHaveLength(32);
				for (let id of winDocs.slice(16)) expect(reads).toContain(id);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);
});

/**
 * Holds the next read of `documentId`'s record until `release` is called, as a slow storage would:
 * `held` settles once a read waits there.
 */
function holdNextRead(env: Awaited<ReturnType<typeof poolServer>>, documentId: string) {
	let read = env.storage.channels.get.bind(env.storage.channels);
	let release!: () => void;
	let gate = new Promise<void>(resolve => {
		release = resolve;
	});
	let reached!: () => void;
	let held = new Promise<void>(resolve => {
		reached = resolve;
	});
	let armed = true;
	env.storage.channels.get = async (id: string) => {
		if (armed && id === documentId) {
			armed = false;
			reached();
			await gate;
		}
		return read(id);
	};
	return { held, release };
}

describe("a sweep that waits on storage for a document's idle time", () => {
	const LINUX = "os:linux,arch:x64,size:8";

	it("never cuts a turn that starts while it waits", async () => {
		let env = await poolServer({ snapshotImages: true });
		try {
			let machine = await env.connectPool("pool-1", LINUX);
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await machine.poll([])).planners).toHaveLength(1);
			// Its client can't say whether its turns are saved, so a running turn alone keeps it.
			let link = await machine.backend();
			await link.next("attached");
			await machine.poll([env.channel.id]);
			let started = link.next("start").then(start =>
				link.send({ type: "started", session: start.session })
			);
			let session = await env.server.links.at(-1)!.startSession("s1", {
				channelId: env.channel.id,
				isolated: false,
			});
			await started;
			// Nobody has used the document for longer than a Linux runner's 5 minutes.
			env.advance(5 * 60_000 + 1_000);
			let read = holdNextRead(env, env.channel.id);
			let sweep = env.runtime.sweep();
			await read.held;
			// A turn starts, and reaches the machine, while the sweep waits on storage.
			let handle = await session.doPromptTurn({
				prompt: "work",
				skills: [],
				tools: [],
				emit: () => {},
			});
			let done = Promise.resolve(handle.done).then(
				() => "finished",
				(error: Error) => error.message,
			);
			let { turn: id } = await link.next("turn");
			read.release();
			await sweep;
			link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
			expect(await done).toBe("finished");
			expect(env.runtime.runnerState(machine.id)).toMatchObject({ vm: "open" });
		} finally {
			await env.cleanup();
		}
	}, 60_000);

	it("keeps the runner of a document opened again while it waits", async () => {
		let env = await poolServer({ snapshotImages: true });
		try {
			let machine = await env.connectPool("pool-1", LINUX);
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await machine.poll([])).planners).toHaveLength(1);
			// The Planner attaches 4 minutes on, so its runner has been idle for less than its 5 minutes
			// when the document has gone unused for longer.
			env.advance(4 * 60_000);
			let link = await machine.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await machine.poll([env.channel.id]);
			env.advance(60_000 + 1_000);
			let read = holdNextRead(env, env.channel.id);
			let sweep = env.runtime.sweep();
			await read.held;
			// Someone opens the document while the sweep waits on storage.
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			read.release();
			await sweep;
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.runtime.runnerState(machine.id)).toMatchObject({ vm: "open" });
			expect(env.runtime.runnerState(machine.id).closeWhy).toBeUndefined();
		} finally {
			await env.cleanup();
		}
	}, 60_000);
});

describe("a sweep's idle check, for each document it reads", () => {
	const LINUX = "os:linux,arch:x64,size:8";
	/** A document's Planner placed on and attached to a new Linux runner named `label`. */
	let attached = async (
		env: Awaited<ReturnType<typeof poolServer>>,
		label: string,
		documentId: string,
	) => {
		let machine = await env.connectPool(label, LINUX);
		await env.runtime.plannerAsked(documentId, "chat-send", "U_member");
		expect((await machine.poll([])).planners).toHaveLength(1);
		let link = await machine.backend(AGENT_FEATURES.portableIdle, documentId);
		await link.next("attached");
		await machine.poll([documentId]);
		return machine;
	};

	it("leaves a document first used while it waits to the next sweep", async () => {
		let env = await poolServer({ snapshotImages: true });
		try {
			await attached(env, "pool-1", env.channel.id);
			let other = await document(env, "Other");
			env.advance(5 * 60_000 + 1_000);
			let read = holdNextRead(env, env.channel.id);
			let sweep = env.runtime.sweep();
			await read.held;
			// Someone opens another document for the first time, and its Planner starts on a runner,
			// while the sweep waits on storage.
			let second = await attached(env, "pool-2", other);
			read.release();
			await sweep;
			expect(env.runtime.runnerState(second.id)).toMatchObject({ vm: "open", planner: "idle" });
			expect(env.runtime.runnerState(second.id).closeWhy).toBeUndefined();
		} finally {
			await env.cleanup();
		}
	}, 60_000);

	it(
		"skips idle-time storage reads when snapshot images are off or an operator override is set, and skips fresh documents when snapshot images are on",
		async () => {
			for (
				let opts of [
					{},
					{ snapshotImages: true, poolRunnerReleaseMs: 10 * 60_000 },
				] as const
			) {
				let env = await poolServer(opts);
				try {
					let opened = await document(env, "Opened");
					await env.runtime.plannerSeen(opened);
					let reads: string[] = [];
					let orig = env.storage.channels.get.bind(env.storage.channels);
					env.storage.channels.get = async (id: string) => {
						if ((new Error().stack ?? "").includes("plannerIdleMs")) reads.push(id);
						return orig(id);
					};
					env.advance(40 * 60_000);
					await env.runtime.sweep();
					expect(reads).toEqual([]);
				} finally {
					await env.cleanup();
				}
			}
			// With snapshot images on and no override, only documents past the shortest OS idle time are read.
			let env = await poolServer({ snapshotImages: true });
			try {
				let dueDoc = await document(env, "Due");
				let freshDoc = await document(env, "Fresh");
				await env.runtime.plannerSeen(dueDoc);
				env.advance(4 * 60_000);
				await env.runtime.plannerSeen(freshDoc);
				env.advance(2 * 60_000);
				let reads: string[] = [];
				let orig = env.storage.channels.get.bind(env.storage.channels);
				env.storage.channels.get = async (id: string) => {
					if ((new Error().stack ?? "").includes("plannerIdleMs")) reads.push(id);
					return orig(id);
				};
				await env.runtime.sweep();
				expect(reads).toEqual([dueDoc]);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it("still releases the others when a document it reads has been deleted", async () => {
		let env = await poolServer({ snapshotImages: true });
		try {
			let machine = await attached(env, "pool-1", env.channel.id);
			let gone = await document(env, "Gone");
			await env.runtime.plannerSeen(gone);
			let read = env.storage.channels.get.bind(env.storage.channels);
			env.storage.channels.get = async (id: string) => id === gone ? undefined : read(id);
			env.advance(5 * 60_000 + 1_000);
			await env.runtime.sweep();
			expect(env.runtime.runnerState(machine.id)).toMatchObject({ vm: "spent", closeWhy: "idle" });
		} finally {
			await env.cleanup();
		}
	}, 60_000);

	it(
		"still releases the others when storage can't read one document just then",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let machine = await attached(env, "pool-1", env.channel.id);
				let other = await document(env, "Other");
				await env.runtime.plannerSeen(other);
				let read = env.storage.channels.get.bind(env.storage.channels);
				env.storage.channels.get = async (id: string) => {
					if (id === other) throw new Error("storage unavailable");
					return read(id);
				};
				env.advance(5 * 60_000 + 1_000);
				await env.runtime.sweep();
				expect(env.runtime.runnerState(machine.id)).toMatchObject({
					vm: "spent",
					closeWhy: "idle",
				});
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);
});
