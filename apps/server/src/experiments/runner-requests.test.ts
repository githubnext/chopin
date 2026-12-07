import { expect, test } from "bun:test";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import { poolServer } from "../testing/pool-runners";
import { type LeaseCause, mayLease } from "./lease-cause";
import {
	POOL_RUNNER_RECOVERY_MS,
	POOL_RUNNER_RELEASE_MS,
	POOL_RUNNER_START_DEADLINE_MS,
} from "./runner-machine";
import { FOCUS_KEEPALIVE_MS, TYPING_WAKE_EXPIRY_MS } from "./view-activity";

const LINUX = "os:linux,arch:x64,size:8";
const RELEASE_MS = 5 * 60_000;

test("opening and reading a document leases no machine", async () => {
	let env = await poolServer();
	try {
		let spare = await env.connectPool("pool-1", LINUX);
		for (let opened = 0; opened < 4; opened++) await env.runtime.plannerSeen(env.channel.id);
		expect(await env.runtime.plannerStarting(env.channel.id)).toBeUndefined();
		await env.runtime.sweep();
		expect(await spare.poll([])).toEqual({ waiting: true });
		expect(env.runtime.runnerState(spare.id).lease).toBeUndefined();
	} finally {
		await env.cleanup();
	}
});

test(
	"reopening a document after its runner slept or the server restarted leases nothing",
	async () => {
		let env = await poolServer({ poolRunnerReleaseMs: RELEASE_MS });
		try {
			let doc = env.channel.id;
			let active = await env.connectPool("pool-1", LINUX);
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await active.poll([])).planners).toHaveLength(1);
			let link = await active.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await active.poll([doc]);
			for (let elapsed = 0; elapsed <= RELEASE_MS; elapsed += 15_000) {
				env.advance(15_000);
				await env.runtime.plannerSeen(doc);
				await env.runtime.sweep();
				await env.req("GET", "/api/pool/demand", { login: "member" });
				await active.poll([doc]).catch(() => {});
			}
			expect(env.runtime.runnerState(active.id).closeWhy).toBe("idle");
			let spare = await env.connectPool("pool-2", LINUX);
			await env.runtime.plannerSeen(doc);
			expect(await spare.poll([])).toEqual({ waiting: true });
			env.advance(RELEASE_MS + 1_000);
			await env.runtime.sweep();
			await env.runtime.plannerSeen(doc);
			expect(await spare.poll([])).toEqual({ waiting: true });
			await env.restart("handover");
			await spare.reconnect();
			await env.runtime.plannerSeen(doc);
			expect(await spare.poll([])).toEqual({ waiting: true });
			expect(env.runtime.runnerState(spare.id).lease).toBeUndefined();
		} finally {
			await env.cleanup();
		}
	},
	30_000,
);

test("keeping a document in view with focus leases no machine", async () => {
	let env = await poolServer();
	try {
		let spare = await env.connectPool("pool-1", LINUX);
		for (let report = 0; report < 4; report++) await env.runtime.plannerFocused(env.channel.id);
		expect(await env.runtime.plannerStarting(env.channel.id)).toBeUndefined();
		await env.runtime.sweep();
		expect(await spare.poll([])).toEqual({ waiting: true });
		expect(env.runtime.runnerState(spare.id).lease).toBeUndefined();
	} finally {
		await env.cleanup();
	}
});

test(
	"a document kept in view with focus keeps its runner awake past its release time, which sleeps once focus stops",
	async () => {
		let env = await poolServer({ poolRunnerReleaseMs: RELEASE_MS });
		try {
			let doc = env.channel.id;
			let active = await env.connectPool("pool-1", LINUX);
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await active.poll([])).planners).toHaveLength(1);
			let link = await active.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await active.poll([doc]);
			let minute = async (focused: boolean) => {
				env.advance(60_000);
				if (focused) await env.runtime.plannerFocused(doc);
				await env.runtime.sweep();
				await env.req("GET", "/api/pool/demand", { login: "member" });
				await active.poll([doc]).catch(() => {});
			};
			for (let at = 0; at < 2 * RELEASE_MS; at += 60_000) await minute(true);
			expect(env.runtime.runnerState(active.id).vm).toBe("open");
			for (let at = 0; at <= RELEASE_MS; at += 60_000) await minute(false);
			expect(env.runtime.runnerState(active.id).closeWhy).toBe("idle");
		} finally {
			await env.cleanup();
		}
	},
	30_000,
);

test("typing in a sleeping document's composer starts its Planner's wake", async () => {
	let env = await poolServer();
	try {
		let spare = await env.connectPool("pool-1", LINUX);
		await env.runtime.plannerAsked(env.channel.id, "composer-typing", "U_member");
		expect((await spare.poll([])).planners).toHaveLength(1);
		expect(env.runtime.runnerState(spare.id).lease?.document).toBe(env.channel.id);
	} finally {
		await env.cleanup();
	}
});

test("typing never retries a Planner's failed start; a message does", async () => {
	let env = await poolServer();
	try {
		let doc = env.channel.id;
		for (let label of ["pool-1", "pool-2"]) {
			let machine = await env.connectPool(label, LINUX);
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await machine.poll([])).planners).toHaveLength(1);
			// Its backend never attaches.
			env.advance(POOL_RUNNER_START_DEADLINE_MS);
			await env.req("GET", "/api/pool/demand", { login: "member" });
		}
		expect((await env.runtime.plannerStarting(doc))?.failure?.code).toBe("start-stalled");
		// Its request is let go, as once the document sits unused; then someone types.
		env.runtime.forgetPlannerRequest(doc);
		let spare = await env.connectPool("pool-3", LINUX);
		await env.runtime.plannerAsked(doc, "composer-typing", "U_member");
		expect(await spare.poll([])).toEqual({ waiting: true });
		expect((await env.runtime.plannerStarting(doc))?.failure?.code).toBe("start-stalled");
		await env.runtime.plannerAsked(doc, "chat-send", "U_member");
		expect((await spare.poll([])).planners).toHaveLength(1);
	} finally {
		await env.cleanup();
	}
});

test("a wake typing started lets go five minutes later if no message follows, and a message keeps it", async () => {
	expect(TYPING_WAKE_EXPIRY_MS).toBe(5 * 60_000);
	let env = await poolServer();
	try {
		let doc = env.channel.id;
		// Only a machine of another OS is connected, so the Planner waits in the line.
		await env.connectPool("pool-windows", "os:windows,arch:x64,size:8");
		await env.runtime.plannerAsked(doc, "composer-typing", "U_member");
		expect(await env.runtime.plannerStarting(doc)).toMatchObject({ waiting: expect.any(Number) });
		env.advance(TYPING_WAKE_EXPIRY_MS - 1_000);
		await env.runtime.sweep();
		expect(await env.runtime.plannerStarting(doc)).toMatchObject({ waiting: expect.any(Number) });
		env.advance(1_000);
		await env.runtime.sweep();
		expect(await env.runtime.plannerStarting(doc)).toBeUndefined();
		let spare = await env.connectPool("pool-1", LINUX);
		expect(await spare.poll([])).toEqual({ waiting: true });

		// Typed, then sent: the message keeps the request past five minutes.
		await env.runtime.plannerAsked(doc, "composer-typing", "U_member");
		await env.runtime.plannerAsked(doc, "chat-send", "U_member");
		env.advance(TYPING_WAKE_EXPIRY_MS + 1_000);
		await env.runtime.sweep();
		expect((await spare.poll([])).planners).toHaveLength(1);
	} finally {
		await env.cleanup();
	}
});

test("a wake typing started lets go after five minutes of time, however the wall clock steps", async () => {
	let env = await poolServer();
	try {
		let doc = env.channel.id;
		// Only a machine of another OS is connected, so the Planner waits in the line.
		await env.connectPool("pool-windows", "os:windows,arch:x64,size:8");
		await env.runtime.plannerAsked(doc, "composer-typing", "U_member");
		// The wall clock steps an hour back, then an hour and a half on: no time passes.
		env.stepWall(-60 * 60_000);
		await env.runtime.sweep();
		expect(await env.runtime.plannerStarting(doc)).toMatchObject({ waiting: expect.any(Number) });
		env.stepWall(90 * 60_000);
		await env.runtime.sweep();
		expect(await env.runtime.plannerStarting(doc)).toMatchObject({ waiting: expect.any(Number) });
		env.advance(TYPING_WAKE_EXPIRY_MS);
		await env.runtime.sweep();
		expect(await env.runtime.plannerStarting(doc)).toBeUndefined();
	} finally {
		await env.cleanup();
	}
});

test("a wake typing started takes one machine: one it missed moves to no other, and a message asks again", async () => {
	let env = await poolServer();
	try {
		let doc = env.channel.id;
		let first = await env.connectPool("pool-1", LINUX);
		await env.runtime.plannerAsked(doc, "composer-typing", "U_member");
		expect((await first.poll([])).planners).toHaveLength(1);
		// Its backend never attaches.
		env.advance(POOL_RUNNER_START_DEADLINE_MS);
		await env.req("GET", "/api/pool/demand", { login: "member" });
		expect(env.runtime.runnerState(first.id).closeWhy).toBe("start-deadline");
		let second = await env.connectPool("pool-2", LINUX);
		expect(await second.poll([])).toEqual({ waiting: true });
		expect(env.runtime.runnerState(second.id).lease).toBeUndefined();
		await env.runtime.plannerAsked(doc, "chat-send", "U_member");
		expect((await second.poll([])).planners).toHaveLength(1);
	} finally {
		await env.cleanup();
	}
});

test("a wake typing started whose machine missed its start takes one machine again the next time someone types", async () => {
	let env = await poolServer();
	try {
		let doc = env.channel.id;
		let first = await env.connectPool("pool-1", LINUX);
		await env.runtime.plannerAsked(doc, "composer-typing", "U_member");
		expect((await first.poll([])).planners).toHaveLength(1);
		env.advance(POOL_RUNNER_START_DEADLINE_MS);
		await env.req("GET", "/api/pool/demand", { login: "member" });
		expect(env.runtime.runnerState(first.id).closeWhy).toBe("start-deadline");
		// That wake let go: the next typing is a new wake, with its own one machine.
		await env.runtime.plannerAsked(doc, "composer-typing", "U_member");
		let second = await env.connectPool("pool-2", LINUX);
		expect((await second.poll([])).planners).toHaveLength(1);
	} finally {
		await env.cleanup();
	}
});

test("typing turned down keeps no earlier request alive past its idle time", async () => {
	let env = await poolServer();
	try {
		let doc = env.channel.id;
		await env.connectPool("pool-windows", "os:windows,arch:x64,size:8");
		await env.runtime.plannerAsked(doc, "chat-send", "U_member");
		expect(await env.runtime.plannerStarting(doc)).toMatchObject({ waiting: expect.any(Number) });
		// Just before its idle time, someone types: the request is already made, so typing adds nothing.
		env.advance(POOL_RUNNER_RELEASE_MS.windows - 1_000);
		await env.runtime.plannerAsked(doc, "composer-typing", "U_member");
		env.advance(2_000);
		await env.runtime.sweep();
		expect(await env.runtime.plannerStarting(doc)).toBeUndefined();
	} finally {
		await env.cleanup();
	}
});

test("a typing wake past its five minutes leases no runner, even before the sweep lets it go", async () => {
	let env = await poolServer();
	try {
		let doc = env.channel.id;
		await env.connectPool("pool-windows", "os:windows,arch:x64,size:8");
		await env.runtime.plannerAsked(doc, "composer-typing", "U_member");
		let demand = await (await env.req("GET", "/api/pool/demand", { login: "member" })).json();
		expect(demand.unplaceable).toEqual([
			expect.objectContaining({ count: 1, reason: "no-capable-connected" }),
		]);
		env.advance(TYPING_WAKE_EXPIRY_MS + 1_000);
		// No sweep yet: the scaler is asked for no machine for it.
		demand = await (await env.req("GET", "/api/pool/demand", { login: "member" })).json();
		expect(demand.unplaceable).toEqual([]);
		// And a machine that can take it connects and asks.
		let spare = await env.connectPool("pool-1", LINUX);
		expect(await spare.poll([])).toEqual({ waiting: true });
		expect(env.runtime.runnerState(spare.id).lease).toBeUndefined();
	} finally {
		await env.cleanup();
	}
});

test("a wake typing started takes one machine: one lost before its Planner attached isn't replaced", async () => {
	let env = await poolServer();
	try {
		let doc = env.channel.id;
		let first = await env.connectPool("pool-1", LINUX);
		await env.runtime.plannerAsked(doc, "composer-typing", "U_member");
		expect((await first.poll([])).planners).toHaveLength(1);
		// The machine goes away before its Planner attaches, and stays away.
		await first.disconnect();
		env.advance(POOL_RUNNER_RECOVERY_MS + 1_000);
		// The scaler is asked for no machine to replace it.
		let demand = await (await env.req("GET", "/api/pool/demand", { login: "member" })).json();
		expect(demand.unplaceable).toEqual([]);
		let second = await env.connectPool("pool-2", LINUX);
		expect(await second.poll([])).toEqual({ waiting: true });
		expect(env.runtime.runnerState(second.id).lease).toBeUndefined();
		await env.runtime.plannerAsked(doc, "chat-send", "U_member");
		expect((await second.poll([])).planners).toHaveLength(1);
	} finally {
		await env.cleanup();
	}
});

test("focus keeps no request waiting for a machine alive", async () => {
	let env = await poolServer();
	try {
		let doc = env.channel.id;
		await env.connectPool("pool-windows", "os:windows,arch:x64,size:8");
		await env.runtime.plannerAsked(doc, "chat-send", "U_member");
		expect(await env.runtime.plannerStarting(doc)).toMatchObject({ waiting: expect.any(Number) });
		for (let at = 0; at <= POOL_RUNNER_RELEASE_MS.windows; at += 60_000) {
			env.advance(60_000);
			await env.runtime.plannerFocused(doc);
			await env.runtime.sweep();
		}
		// Nobody used it but by looking at it: the request is let go as for any unused document.
		expect(await env.runtime.plannerStarting(doc)).toBeUndefined();
	} finally {
		await env.cleanup();
	}
});

test(
	"focus keeps an awake runner from sleeping for at most half an hour after the document's last real work",
	async () => {
		expect(FOCUS_KEEPALIVE_MS).toBe(30 * 60_000);
		let env = await poolServer({ poolRunnerReleaseMs: RELEASE_MS });
		try {
			let doc = env.channel.id;
			let active = await env.connectPool("pool-1", LINUX);
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			expect((await active.poll([])).planners).toHaveLength(1);
			let link = await active.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await active.poll([doc]);
			let closedAt: number | undefined;
			for (let at = 60_000; at <= 60 * 60_000 && closedAt === undefined; at += 60_000) {
				env.advance(60_000);
				await env.runtime.plannerFocused(doc);
				await env.runtime.sweep();
				await env.req("GET", "/api/pool/demand", { login: "member" });
				await active.poll([doc]).catch(() => {});
				if (env.runtime.runnerState(active.id).vm !== "open") closedAt = at;
			}
			// Kept past its five minutes while focused, and let go one release time after the cap.
			expect(closedAt).toBeGreaterThan(FOCUS_KEEPALIVE_MS);
			expect(closedAt).toBeLessThanOrEqual(FOCUS_KEEPALIVE_MS + RELEASE_MS + 60_000);
			expect(env.runtime.runnerState(active.id).closeWhy).toBe("idle");
		} finally {
			await env.cleanup();
		}
	},
	60_000,
);

test("Build leases only one runner", async () => {
	let env = await poolServer();
	try {
		let spares = [await env.connectPool("pool-1", LINUX), await env.connectPool("pool-2", LINUX)];
		env.builds.set("build", { state: "queued", connectionId: POOL_CHOICE });
		await env.runtime.pool.asked({
			id: "build",
			user: "U_member",
			repositoryId: env.channel.repositoryId,
			createdAt: new Date(env.now()).toISOString(),
		} as never, env.channel.id);
		for (let spare of spares) await spare.pollWork().catch(() => {});
		expect(spares.filter(spare => env.runtime.runnerState(spare.id).lease)).toHaveLength(1);
	} finally {
		await env.cleanup();
	}
});

test("a Chat send and a Build for one document in the same moment lease one runner and start one Planner", async () => {
	let env = await poolServer();
	try {
		let spares = [await env.connectPool("pool-1", LINUX), await env.connectPool("pool-2", LINUX)];
		env.builds.set("build", { state: "queued", connectionId: POOL_CHOICE });
		await Promise.all([
			env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member"),
			env.runtime.pool.asked({
				id: "build",
				user: "U_member",
				repositoryId: env.channel.repositoryId,
				createdAt: new Date(env.now()).toISOString(),
			} as never, env.channel.id),
		]);
		let polled = await Promise.all(spares.map(spare => spare.poll([]).catch(() => undefined)));
		for (let spare of spares) await spare.pollWork().catch(() => {});
		expect(spares.filter(spare => env.runtime.runnerState(spare.id).lease)).toHaveLength(1);
		expect(polled.flatMap(answer => answer?.planners ?? [])).toHaveLength(1);
	} finally {
		await env.cleanup();
	}
});

test("a waiting message still gets a runner after the document has been idle", async () => {
	let env = await poolServer();
	try {
		let doc = env.channel.id;
		await env.storage.chatQueue.put(env.lease, {
			channelId: doc,
			thread: "",
			entryId: "message-1",
			userId: "U_member",
			handle: "member",
			createdAt: new Date(env.now()),
		});
		await env.runtime.plannerAsked(doc, "queued-message", "U_member");
		env.advance(POOL_RUNNER_RELEASE_MS.windows + 1_000);
		await env.runtime.sweep();
		let first = await env.connectPool("pool-1", LINUX);
		let second = await env.connectPool("pool-2", LINUX);
		expect((await first.poll([])).planners).toHaveLength(1);
		expect(await second.poll([])).toEqual({ waiting: true });
	} finally {
		await env.cleanup();
	}
});

test("a deleted document's waiting request doesn't lease a runner", async () => {
	let env = await poolServer();
	try {
		let doc = env.channel.id;
		await env.runtime.plannerAsked(doc, "chat-send", "U_member");
		expect(await env.runtime.plannerStarting(doc)).toBeDefined();
		env.runtime.documentsDeleted([env.channel], "member");
		let spare = await env.connectPool("pool-1", LINUX);
		expect(await spare.poll([])).toEqual({ waiting: true });
		expect(env.runtime.runnerState(spare.id).lease).toBeUndefined();
	} finally {
		await env.cleanup();
	}
});

test("a request isn't lost when the attached runner goes away during admission", async () => {
	let env = await poolServer();
	let checking = Promise.withResolvers<void>();
	let resume = Promise.withResolvers<void>();
	try {
		let doc = env.channel.id;
		let old = await env.connectPool("pool-1", LINUX);
		await env.runtime.plannerAsked(doc, "chat-send", "U_member");
		await old.poll([]);
		let link = await old.backend(AGENT_FEATURES.portableIdle);
		await link.next("attached");
		await old.poll([doc]);
		let spare = await env.connectPool("pool-2", LINUX);
		let get = env.storage.channels.get.bind(env.storage.channels);
		let reads = 0;
		env.storage.channels.get = async id => {
			if (id === doc && ++reads === 2) {
				env.storage.channels.get = get;
				checking.resolve();
				await resume.promise;
			}
			return get(id);
		};
		let asked = env.runtime.plannerAsked(doc, "chat-send", "U_member");
		await checking.promise;
		await old.lose();
		await link.next("refused");
		await env.req("GET", "/api/pool/demand", { login: "member" });
		resume.resolve();
		await asked;
		expect((await spare.poll([])).planners).toHaveLength(1);
	} finally {
		resume.resolve();
		await env.cleanup();
	}
});

const causes: Array<[LeaseCause, boolean]> = [
	["chat-send", true],
	["chat-retry", true],
	["queued-message", true],
	["comment-send", true],
	["decision-answer", true],
	["build", true],
	["investigation-run", true],
	["investigation-from-turn", true],
	["composer-typing", true],
	["focused-view", false],
	["system", false],
	["background", false],
];

test.each(causes)("runner permission for %s is %s", (cause, allowed) => {
	expect(mayLease(cause)).toBe(allowed);
});
