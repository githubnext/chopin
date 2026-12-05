import { expect, test } from "bun:test";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import { poolServer } from "../testing/pool-runners";
import { type LeaseCause, mayLease } from "./lease-cause";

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

const causes: Array<[LeaseCause, boolean]> = [
	["chat-send", true],
	["chat-retry", true],
	["comment-send", true],
	["decision-answer", true],
	["build", true],
	["investigation-run", true],
	["investigation-from-turn", true],
	["system", false],
	["background", false],
];

test.each(causes)("runner permission for %s is %s", (cause, allowed) => {
	expect(mayLease(cause)).toBe(allowed);
});
