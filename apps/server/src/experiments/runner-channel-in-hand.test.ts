import { describe, expect, it } from "bun:test";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { POOL_RUNNER_MAX_LIFE_MS } from "./routes";
import { poolServer } from "../testing/pool-runners";

type Env = Awaited<ReturnType<typeof poolServer>>;

/** Counts the channel reads `action` makes. */
async function reads<T>(env: Env, action: () => Promise<T>): Promise<{ value: T; reads: number }> {
	let channels = env.storage.channels;
	let get = channels.get.bind(channels);
	let count = 0;
	channels.get = (async (id: string) => {
		count++;
		return get(id);
	}) as never;
	try {
		let value = await action();
		return { value, reads: count };
	} finally {
		channels.get = get as never;
	}
}

describe("a pool runner's answers, from the channel its caller already holds", () => {
	it("says where a document's runner stands without reading the channel again", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			let channel = (await env.storage.channels.get(doc))!;
			let read = await reads(env, () => env.runtime.runnerStatus(doc));
			let held = await reads(env, () => env.runtime.runnerStatus(doc, channel));
			expect(held.value).toEqual(read.value);
			expect(read.reads).toBe(1);
			expect(held.reads).toBe(0);
		} finally {
			await env.cleanup();
		}
	});

	it("says a document's Planner is starting without reading the channel again", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			await env.connectPool("pool-1");
			await env.runtime.plannerAsked(doc, "chat-send", "U_member");
			let channel = (await env.storage.channels.get(doc))!;
			let read = await reads(env, () => env.runtime.plannerStarting(doc));
			let held = await reads(env, () => env.runtime.plannerStarting(doc, channel));
			expect(held.value).toEqual(read.value);
			expect(read.value).toBeDefined();
			expect(read.reads).toBe(1);
			expect(held.reads).toBe(0);
		} finally {
			await env.cleanup();
		}
	});

	it("keeps a document in use without reading the channel again", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let channel = (await env.storage.channels.get(doc))!;
			expect((await reads(env, () => env.runtime.plannerSeen(doc, channel))).reads).toBe(0);
			// A channel for another document is read as before.
			let other = { ...channel, id: crypto.randomUUID() };
			expect((await reads(env, () => env.runtime.plannerSeen(doc, other))).reads).toBe(1);
		} finally {
			await env.cleanup();
		}
	});

	it("holds a turn on a closing runner from the channel in hand, without reading it again", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let link = await m1.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await m1.poll([env.channel.id]);
			env.advance(POOL_RUNNER_MAX_LIFE_MS + 60_000);
			let channel = (await env.storage.channels.get(env.channel.id))!;
			let held = await reads(
				env,
				() => env.runtime.runnerTurnHeld(env.channel.id, undefined, channel),
			);
			expect(held.value).toBe(true);
			expect(held.reads).toBe(0);
		} finally {
			await env.cleanup();
		}
	});

	it("reads the channel again before it takes the one in hand to say its runner can't serve it", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let link = await m1.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await m1.poll([env.channel.id]);
			env.advance(POOL_RUNNER_MAX_LIFE_MS + 60_000);
			// The caller's copy says the document needs Windows; storage says what it needs now.
			let stale = { ...(await env.storage.channels.get(env.channel.id))!, needs: ["os:windows"] };
			let held = await reads(
				env,
				() => env.runtime.runnerTurnHeld(env.channel.id, undefined, stale),
			);
			expect(held.value).toBe(true);
			expect(held.reads).toBe(1);
		} finally {
			await env.cleanup();
		}
	});

	it("wakes a document's connectors reading its repository once, as it never changes", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let woken = await reads(env, async () => {
				env.runtime.plannerChanged(doc);
				await Bun.sleep(5);
				env.runtime.plannerChanged(doc);
				await Bun.sleep(5);
			});
			expect(woken.reads).toBe(1);
		} finally {
			await env.cleanup();
		}
	});
});
