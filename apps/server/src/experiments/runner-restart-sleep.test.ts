import { describe, expect, it } from "bun:test";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { poolServer } from "../testing/pool-runners";

type Env = Awaited<ReturnType<typeof poolServer>>;
const LINUX = "os:linux,arch:x64,size:8";
const MINUTE = 60_000;

/** Ticks and sweeps, as a live server does every 15 seconds, while the machine polls with its Planner. */
async function pass(env: Env, ms: number, poll: () => Promise<unknown>, open = true) {
	for (let left = ms; left > 0; left -= 15_000) {
		// Someone has the document open the whole time, so only the runner's own idle time can release it.
		if (open) await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
		env.advance(Math.min(15_000, left));
		await env.runtime.sweep();
		await env.req("GET", "/api/pool/demand", { login: "member" });
		await poll().catch(() => {});
	}
}

describe("a Linux runner whose server restarts while a turn runs", () => {
	for (let how of ["handover", "crash"] as const) {
		it(
			`${how}: stays while the turn's files are unsaved, however long, and sleeps 5 minutes after they are saved`,
			async () => {
				let env = await poolServer({ snapshotImages: true });
				try {
					let doc = env.channel.id;
					let m1 = await env.connectPool("pool-1", LINUX);
					await env.runtime.plannerAsked(doc, "chat-send", "U_member");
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
					void Promise.resolve(
						session.doPromptTurn({ prompt: "edit", skills: [], tools: [], emit: () => {} }),
					)
						.then((h: any) => h.done).catch(() => {});
					let { turn } = await link.next("turn");
					await pass(env, 2 * MINUTE, () => m1.poll([doc]));
					// The server is replaced while the turn runs on the machine, which goes on with it.
					await env.restart(how);
					link.socket.close();
					await m1.reconnect();
					await m1.poll([doc]);
					let next = await m1.backend(AGENT_FEATURES.portableIdle);
					await next.next("attached");
					// The turn runs on for 40 minutes, far past Linux's 5.
					await pass(env, 40 * MINUTE, () => m1.poll([doc]));
					let during = env.runtime.runnerState(m1.id);
					// It ends, and its files are saved.
					next.send({
						type: "flushed",
						session: "s1",
						turn,
						flushed: true,
						snapshot: "snap-1",
						omitted: [],
					});
					await Bun.sleep(20);
					let savedAt = env.now();
					let closedAt: number | undefined;
					for (let i = 0; i < 60 && closedAt === undefined; i++) {
						await pass(env, 15_000, () => m1.poll([doc]));
						if (env.runtime.runnerState(m1.id).closeWhy) closedAt = env.now();
					}
					expect(during).toMatchObject({ vm: "open" });
					expect(closedAt).toBeDefined();
					expect(closedAt! - savedAt).toBeGreaterThanOrEqual(5 * MINUTE - 15_000);
					expect(closedAt! - savedAt).toBeLessThanOrEqual(5 * MINUTE + 30_000);
					expect(env.notices).toEqual([]);
				} finally {
					await env.cleanup();
				}
			},
			120_000,
		);
	}
});
