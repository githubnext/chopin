import { describe, expect, it } from "bun:test";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { poolServer } from "../testing/pool-runners";
import { PoolQueue } from "./pool-queue";
import { POOL_RUNNER_MAX_LIFE_MS, POOL_RUNNER_RELEASE_MS } from "./routes";
import { runnerKey } from "./runner-key";

/**
 * Traces of the PoolRunner TLA+ model run through the real server: routes, polls, fake pool and
 * personal connectors, links, a fake clock and storage that can fail. Each asserts what the model's
 * property says (named in each, with its configuration), from a review of how the routes carry out
 * the runner state machine.
 */
describe("PoolRunner traces through the real server (integration, with faults)", () => {
	it("A. a gone closing runner whose Planner copy failed to end is ended again once storage recovers, and spent; the document's next turn takes the next runner (EndCopyStep retried, SpendAfterEnd; MaxLife: Copy, Design5_live)", async () => {
		let failWithdrawn = true;
		let env = await poolServer({ failWithdrawn: () => failWithdrawn });
		try {
			let m1 = await env.connectPool("pool-1", "os:linux,arch:x64,size:8");
			let m2 = await env.connectPool("pool-2", "os:linux,arch:x64,size:8");
			await env.runtime.plannerUsed(env.channel.id, false, "U_member");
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
			await env.runtime.plannerUsed(env.channel.id, true, "U_member");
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
			await env.runtime.plannerUsed(env.channel.id, false, "U_member");
			expect((await spare.poll([])).planners).toHaveLength(1);
		} finally {
			await env.cleanup();
		}
	});

	it("C1. past max life by the clock, with no poll since, a new turn is held (closing is a function of the clock: NoTurnPastLife, Time_pure)", async () => {
		let env = await poolServer();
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
		let env = await poolServer();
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
			await env.restart();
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
		let env = await poolServer({ failSpend: () => failSpend });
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
			await env.runtime.plannerUsed(doc, false, "U_member");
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
				body: { needs: ["tool:verus"] },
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
			await env.runtime.plannerUsed(doc, true, "U_member");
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
