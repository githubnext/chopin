import { describe, expect, it, spyOn } from "bun:test";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import { poolServer } from "../testing/pool-runners";
import { NONPORTABLE_YIELD_MS } from "./routes";

import type { ResourcesReport } from "@chopin/protocol/connector";

/**
 * An 8-core runner as the pool makes it: a 28 GiB memory limit, and a Planner and a build of
 * 16 GiB each, so a build of its document never fits beside its Planner.
 */
const ONE_AT_A_TIME: ResourcesReport = {
	host: { processors: 8, memoryMib: 32_086, multiVcpu: true },
	applied: {
		cpus: 8,
		memoryMib: 28_672,
		capped: true,
		agentProcessors: 8,
		agentMemoryMib: 16_384,
		sizes: {
			planner: { processors: 8, memoryMib: 16_384 },
			build: { processors: 8, memoryMib: 16_384 },
		},
		builds: 1,
	},
};

/** The same runner, its connector holding its launches under one budget. */
const SHARED: ResourcesReport = {
	...ONE_AT_A_TIME,
	applied: { ...ONE_AT_A_TIME.applied!, sharedBudget: true },
};

type Env = Awaited<ReturnType<typeof poolServer>>;

/**
 * The document's runner, its Planner attached there and its one turn ended, saved or not
 * (`flushed`). Without `portable`, its client can't say whether a turn is saved.
 */
async function plannerAfterTurn(
	env: Env,
	flushed: boolean,
	portable = true,
	resources: ResourcesReport = ONE_AT_A_TIME,
) {
	let doc = env.channel.id;
	let vm = await env.connectPool("pool-1", "os:linux,arch:x64,size:8", resources);
	await env.runtime.plannerAsked(doc, "chat-send", "U_member");
	expect((await vm.poll([])).planners).toHaveLength(1);
	let link = await vm.backend(portable ? AGENT_FEATURES.portableIdle : undefined);
	await link.next("attached");
	await vm.poll([doc]);
	let started = link.next("start").then(start =>
		link.send({ type: "started", session: start.session })
	);
	let session = await env.server.links.at(-1)!.startSession("s1", {
		channelId: doc,
		isolated: false,
	});
	await started;
	let turn = session.doPromptTurn({ prompt: "edit", skills: [], tools: [], emit: () => {} });
	let { turn: id } = await link.next("turn");
	link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
	await turn;
	if (portable) {
		link.send({
			type: "flushed",
			session: "s1",
			turn: id,
			flushed,
			snapshot: null,
			omitted: flushed ? [] : [{ reason: "changed", path: "notes.md" }],
		});
	}
	await Bun.sleep(20);
	return { vm, session, link };
}

/** A build of the document, asked for on the pool. */
async function askBuild(env: Env, id = "b1") {
	env.builds.set(id, { state: "queued", connectionId: POOL_CHOICE });
	await env.runtime.pool.asked({
		id,
		user: "U_member",
		repositoryId: env.channel.repositoryId,
		createdAt: new Date(env.now()).toISOString(),
	} as never, env.channel.id);
}

/** Why the runner's connector is told the document's Planner stopped there. */
async function stopped(env: Env, vm: Awaited<ReturnType<Env["connectPool"]>>) {
	return (await vm.poll([env.channel.id])).stopped?.[env.channel.id];
}

describe("a document's Planner and its builds share its pool runner", () => {
	it("a document's build starts beside its own Planner on its pool runner when their sizes together pass the runner's memory", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			// Its last turn kept files it hasn't saved, so it never gives up its place.
			let { vm } = await plannerAfterTurn(env, false, true, SHARED);
			await askBuild(env);
			await vm.pollWork();
			expect(env.builds.get("b1")).toMatchObject({ state: "queued", machineId: vm.id });
			expect(env.runtime.runnerState(vm.id)).toMatchObject({ vm: "open", planner: "idle" });
			expect(env.server.attachments.attached(doc)).toBe(true);
			expect(env.runtime.pool.waitingForPlanner("b1")).toBeUndefined();
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("an investigation starts beside its own Planner the same way", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { vm } = await plannerAfterTurn(env, false, true, SHARED);
			let id = crypto.randomUUID();
			let path = `/api/documents/${doc}/experiments`;
			await env.req("POST", path, { login: "member", body: { id, brief: "Measure startup" } });
			await env.req("POST", `${path}/${id}/run`, { login: "member", body: {} });
			await vm.pollWork();
			expect((await env.runtime.service.store.get(id))?.connectionId)
				.toBe(env.runtime.connections.newest(vm.id)!.id);
			expect(env.runtime.runnerState(vm.id)).toMatchObject({ vm: "open", planner: "idle" });
		} finally {
			await env.cleanup();
		}
	});

	it("a connector that doesn't hold them under one budget keeps the build waiting for its Planner, saying so", async () => {
		let env = await poolServer();
		try {
			let { vm } = await plannerAfterTurn(env, false, true, ONE_AT_A_TIME);
			await askBuild(env);
			await vm.pollWork();
			expect(env.builds.get("b1")).toEqual({ state: "queued", connectionId: POOL_CHOICE });
			expect(env.runtime.pool.waitingForPlanner("b1")).toMatchObject({ unsaved: true });
		} finally {
			await env.cleanup();
		}
	});

	it("a connector that stops holding them under one budget is admitted by summed sizes again, and by slots once it holds them again", async () => {
		let env = await poolServer();
		try {
			let { vm } = await plannerAfterTurn(env, false, true, SHARED);
			// It falls back (say, a launch's own share of the pool couldn't be made) and says so.
			vm.setResources(ONE_AT_A_TIME);
			await vm.pollWork();
			await askBuild(env);
			await vm.pollWork();
			expect(env.builds.get("b1")).toEqual({ state: "queued", connectionId: POOL_CHOICE });
			expect(env.runtime.pool.waitingForPlanner("b1")).toMatchObject({ unsaved: true });
			// It holds them under one budget again.
			vm.setResources(SHARED);
			await vm.pollWork();
			expect(env.builds.get("b1")).toMatchObject({ state: "queued", machineId: vm.id });
		} finally {
			await env.cleanup();
		}
	});

	it("a connector that stops holding them under one budget is heard at once though storage can't keep its report, and its report is kept once storage can", async () => {
		let env = await poolServer();
		let report = env.storage.machines.reportResources.bind(env.storage.machines);
		let logged = spyOn(console, "error").mockImplementation(() => {});
		try {
			let { vm } = await plannerAfterTurn(env, false, true, SHARED);
			env.storage.machines.reportResources = async () => {
				throw new Error("storage is down");
			};
			vm.setResources(ONE_AT_A_TIME);
			await vm.pollWork();
			await askBuild(env);
			await vm.pollWork();
			// Its build doesn't start beside its Planner, whose last turn isn't saved.
			expect(env.builds.get("b1")).toEqual({ state: "queued", connectionId: POOL_CHOICE });
			expect(env.runtime.pool.waitingForPlanner("b1")).toMatchObject({ unsaved: true });
			expect((await env.storage.machines.get(vm.id))?.resourceReport?.applied?.sharedBudget)
				.toBe(true);
			// Its next request, once storage is back, keeps the report it already said.
			env.storage.machines.reportResources = report;
			await vm.pollWork();
			expect((await env.storage.machines.get(vm.id))?.resourceReport).toEqual(ONE_AT_A_TIME);
		} finally {
			env.storage.machines.reportResources = report;
			logged.mockRestore();
			await env.cleanup();
		}
	});

	it("a connector's reports that wait for its machine together are heard in the order they came, and storage keeps the last", async () => {
		let env = await poolServer();
		try {
			let { vm } = await plannerAfterTurn(env, false, true, ONE_AT_A_TIME);
			// Something else holds the machine's admission meanwhile.
			let release!: () => void;
			let held = env.runtime.connections.admitting(
				vm.id,
				() => new Promise<void>(resolve => release = resolve),
			);
			vm.setResources(SHARED);
			let first = vm.pollWork();
			await Bun.sleep(20);
			// It stops holding its launches under one budget before that report is heard.
			vm.setResources(ONE_AT_A_TIME);
			let second = vm.pollWork();
			await Bun.sleep(20);
			release();
			await Promise.all([held, first, second]);
			expect(env.runtime.connections.newest(vm.id)?.about?.resources).toEqual(ONE_AT_A_TIME);
			expect((await env.storage.machines.get(vm.id))?.resourceReport).toEqual(ONE_AT_A_TIME);
			await askBuild(env);
			await vm.pollWork();
			expect(env.builds.get("b1")).toEqual({ state: "queued", connectionId: POOL_CHOICE });
		} finally {
			await env.cleanup();
		}
	});

	it("a connector that connects again while a report of its last connection waits for its machine is heard last, and storage keeps what it connected with", async () => {
		let env = await poolServer();
		try {
			let { vm } = await plannerAfterTurn(env, false, true, ONE_AT_A_TIME);
			let release!: () => void;
			let held = env.runtime.connections.admitting(
				vm.id,
				() => new Promise<void>(resolve => release = resolve),
			);
			vm.setResources(SHARED);
			let first = vm.pollWork();
			await Bun.sleep(20);
			// It connects again, no longer holding its launches under one budget.
			vm.setResources(ONE_AT_A_TIME);
			let second = vm.reconnect();
			await Bun.sleep(20);
			release();
			await Promise.all([held, first, second]);
			expect((await env.storage.machines.get(vm.id))?.resourceReport).toEqual(ONE_AT_A_TIME);
			expect(env.runtime.connections.newest(vm.id)?.about?.resources).toEqual(ONE_AT_A_TIME);
		} finally {
			await env.cleanup();
		}
	});

	it("only a machine's newest connection speaks for it in storage: an older one still polling with what it held changes nothing", async () => {
		let env = await poolServer();
		try {
			let { vm } = await plannerAfterTurn(env, false, true, SHARED);
			let older = await vm.reconnect();
			vm.setResources(ONE_AT_A_TIME);
			await vm.reconnect();
			expect((await env.storage.machines.get(vm.id))?.resourceReport).toEqual(ONE_AT_A_TIME);
			// The process that holds the older connection still polls on it, saying what it held.
			vm.setResources(SHARED);
			await vm.pollWork(80, older);
			expect((await env.storage.machines.get(vm.id))?.resourceReport).toEqual(ONE_AT_A_TIME);
			expect(env.runtime.connections.newest(vm.id)?.about?.resources).toEqual(ONE_AT_A_TIME);
		} finally {
			await env.cleanup();
		}
	});

	it("a connection Chopin refuses to open keeps nothing of what it said its machine holds", async () => {
		let env = await poolServer();
		try {
			let { vm } = await plannerAfterTurn(env, false, true, ONE_AT_A_TIME);
			// Its machine has as many live connections as a pool machine may.
			for (let opened = 1; opened < 4; opened++) await vm.reconnect();
			vm.setResources(SHARED);
			expect((await vm.opening()).status).not.toBe(200);
			expect((await env.storage.machines.get(vm.id))?.resourceReport).toEqual(ONE_AT_A_TIME);
			expect(env.runtime.connections.newest(vm.id)?.about?.resources).toEqual(ONE_AT_A_TIME);
		} finally {
			await env.cleanup();
		}
	});

	it("a connection that reports no resources, whose opening storage couldn't keep, has storage let its machine's earlier report go once it can", async () => {
		let env = await poolServer();
		let report = env.storage.machines.reportResources.bind(env.storage.machines);
		let logged = spyOn(console, "error").mockImplementation(() => {});
		try {
			let { vm } = await plannerAfterTurn(env, false, true, SHARED);
			// Its connector starts again as one from before machine resources, as storage fails.
			vm.setResources(undefined);
			env.storage.machines.reportResources = async () => {
				throw new Error("storage is down");
			};
			await vm.reconnect();
			expect((await env.storage.machines.get(vm.id))?.resourceReport).toEqual(SHARED);
			env.storage.machines.reportResources = report;
			await vm.pollWork();
			expect((await env.storage.machines.get(vm.id))?.resourceReport).toBeUndefined();
		} finally {
			env.storage.machines.reportResources = report;
			logged.mockRestore();
			await env.cleanup();
		}
	});

	it("a request that reports no resources, waiting behind one that reports some, keeps what that one reported", async () => {
		let env = await poolServer();
		try {
			let { vm } = await plannerAfterTurn(env, false, true, ONE_AT_A_TIME);
			let release!: () => void;
			let held = env.runtime.connections.admitting(
				vm.id,
				() => new Promise<void>(resolve => release = resolve),
			);
			vm.setResources(SHARED);
			let first = vm.pollWork();
			await Bun.sleep(20);
			// A request of the same connection that carries no report, as some of a connector's do.
			vm.setResources(undefined);
			let second = vm.pollWork();
			await Bun.sleep(20);
			release();
			await Promise.all([held, first, second]);
			expect(env.runtime.connections.newest(vm.id)?.about?.resources).toEqual(SHARED);
			expect((await env.storage.machines.get(vm.id))?.resourceReport).toEqual(SHARED);
		} finally {
			await env.cleanup();
		}
	});

	it("build slots still bound runs on a pool runner", async () => {
		let env = await poolServer();
		try {
			let { vm } = await plannerAfterTurn(env, true, true, SHARED);
			await askBuild(env, "b1");
			await askBuild(env, "b2");
			await vm.pollWork();
			// The runner runs one build at a time: the second waits for the first's slot, not for the
			// Planner.
			expect(env.builds.get("b1")).toMatchObject({ state: "queued", machineId: vm.id });
			expect(env.builds.get("b2")).toEqual({ state: "queued", connectionId: POOL_CHOICE });
			expect(env.runtime.pool.waitingForPlanner("b2")).toBeUndefined();
			expect(env.runtime.runnerState(vm.id).planner).not.toBe("none");
		} finally {
			await env.cleanup();
		}
	});
});

describe("a build of a document whose runner has room for its Planner or the build, not both", () => {
	it("starts at once in the room of a Planner that saved its last turn and is idle", async () => {
		let env = await poolServer();
		try {
			let { vm } = await plannerAfterTurn(env, true);
			await askBuild(env);
			await vm.pollWork();
			expect(env.builds.get("b1")).toMatchObject({ state: "queued", machineId: vm.id });
			expect(env.runtime.runnerState(vm.id)).toMatchObject({ vm: "open", planner: "none" });
			expect(await stopped(env, vm)).toBe(
				"pool-1 runs this document's build in the room its Planner had, so the Planner stopped "
					+ "once it had saved its work. It starts again the next time it's used.",
			);
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("waits while its Planner keeps files it hadn't saved, which are never dropped for it", async () => {
		let env = await poolServer();
		try {
			let leased = env.now();
			let { vm } = await plannerAfterTurn(env, false);
			await askBuild(env);
			await vm.pollWork();
			env.advance(60 * 60_000);
			await vm.pollWork();
			expect(env.builds.get("b1")).toEqual({ state: "queued", connectionId: POOL_CHOICE });
			// Its runner's life ends 12 hours after its lease: it takes no new work from then on.
			expect(env.runtime.pool.waitingForPlanner("b1")).toEqual({
				unsaved: true,
				closingBy: new Date(leased + 12 * 60 * 60_000).toISOString(),
			});
			expect(env.runtime.runnerState(vm.id)).toMatchObject({ vm: "open", planner: "idle" });
			expect(env.notices).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	it("starts at once in the room of a Planner that saved its last turn when it is an investigation", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { vm } = await plannerAfterTurn(env, true);
			let id = crypto.randomUUID();
			let path = `/api/documents/${doc}/experiments`;
			let created = await env.req("POST", path, {
				login: "member",
				body: { id, brief: "Measure startup" },
			});
			expect(created.status).toBe(200);
			expect((await env.req("POST", `${path}/${id}/run`, { login: "member", body: {} })).status)
				.toBe(200);
			await vm.pollWork();
			expect((await env.runtime.service.store.get(id))?.connectionId)
				.toBe(env.runtime.connections.newest(vm.id)!.id);
			expect(await stopped(env, vm)).toBe(
				"pool-1 runs this document's investigation in the room its Planner had, so the Planner "
					+ "stopped once it had saved its work. It starts again the next time it's used.",
			);
		} finally {
			await env.cleanup();
		}
	});

	it("takes the room of a Planner whose client can't say what it saved after 4 hours idle, naming the build", async () => {
		let env = await poolServer();
		try {
			let { vm } = await plannerAfterTurn(env, false, false);
			await askBuild(env);
			await vm.pollWork();
			env.advance(NONPORTABLE_YIELD_MS - 60_000);
			await vm.pollWork();
			expect(env.builds.get("b1")).toEqual({ state: "queued", connectionId: POOL_CHOICE });
			env.advance(2 * 60_000);
			await vm.pollWork();
			expect(env.builds.get("b1")).toMatchObject({ state: "queued", machineId: vm.id });
			expect(await stopped(env, vm)).toBe(
				"Nobody used this document's Planner for 4 hours, so pool-1 runs this document's build "
					+ "in its room. It starts again the next time it's used.",
			);
		} finally {
			await env.cleanup();
		}
	});

	it("waits for a Planner whose turn runs, saying so, and starts once that turn ends saved", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let vm = await env.connectPool("pool-1", "os:linux,arch:x64,size:8", ONE_AT_A_TIME);
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			await vm.poll([]);
			let link = await vm.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await vm.poll([doc]);
			let started = link.next("start").then(start =>
				link.send({ type: "started", session: start.session })
			);
			let session = await env.server.links.at(-1)!.startSession("s1", {
				channelId: doc,
				isolated: false,
			});
			await started;
			let turn = session.doPromptTurn({ prompt: "edit", skills: [], tools: [], emit: () => {} });
			let { turn: id } = await link.next("turn");
			await askBuild(env);
			await vm.pollWork();
			expect(env.builds.get("b1")).toEqual({ state: "queued", connectionId: POOL_CHOICE });
			expect(env.runtime.pool.waitingForPlanner("b1")).toEqual({ replying: true });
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
			await vm.pollWork();
			expect(env.builds.get("b1")).toMatchObject({ state: "queued", machineId: vm.id });
			expect(env.runtime.pool.waitingForPlanner("b1")).toBeUndefined();
		} finally {
			await env.cleanup();
		}
	});

	it("says nothing of a Planner while the document has no runner yet", async () => {
		let env = await poolServer();
		try {
			await askBuild(env);
			await env.req("GET", "/api/pool/demand", { login: "member" });
			expect(env.builds.get("b1")).toEqual({ state: "queued", connectionId: POOL_CHOICE });
			expect(env.runtime.pool.waitingForPlanner("b1")).toBeUndefined();
		} finally {
			await env.cleanup();
		}
	});

	it("names the Planner only for the work the runner takes next, not for what waits behind it", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let { vm } = await plannerAfterTurn(env, false);
			let id = crypto.randomUUID();
			let path = `/api/documents/${doc}/experiments`;
			await env.req("POST", path, { login: "member", body: { id, brief: "Measure startup" } });
			await env.req("POST", `${path}/${id}/run`, { login: "member", body: {} });
			env.advance(1_000);
			await askBuild(env);
			await vm.pollWork();
			expect(env.runtime.pool.waitingForPlanner(id)).toMatchObject({ unsaved: true });
			expect(env.runtime.pool.waitingForPlanner("b1")).toBeUndefined();
		} finally {
			await env.cleanup();
		}
	});

	it("never takes the room of a Planner whose next turn is starting, and takes it once that turn ends saved", async () => {
		let env = await poolServer();
		try {
			let { vm, session, link } = await plannerAfterTurn(env, true);
			// A person's message starts its next turn; the turn waits at its runner's check meanwhile.
			let release!: () => void;
			let gate = new Promise<void>(resolve => release = resolve);
			let turnStart = env.runtime.runnerTurnStart;
			env.runtime.runnerTurnStart = async (...args: Parameters<typeof turnStart>) => {
				await gate;
				return turnStart(...args);
			};
			let turn = session.doPromptTurn({ prompt: "more", skills: [], tools: [], emit: () => {} });
			await Bun.sleep(20);
			await askBuild(env);
			await vm.pollWork();
			expect(env.builds.get("b1")).toEqual({ state: "queued", connectionId: POOL_CHOICE });
			expect(env.runtime.runnerState(vm.id).planner).not.toBe("none");
			// The turn is sent and runs on; once it ends saved, the build takes the Planner's room.
			release();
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
			await vm.pollWork();
			expect(env.builds.get("b1")).toMatchObject({ state: "queued", machineId: vm.id });
		} finally {
			await env.cleanup();
		}
	});
});
