import { describe, expect, it } from "bun:test";
import { AGENT_FEATURES } from "@chopin/agent-link";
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

	it("holds a closing runner's turn by the needs storage has now, read for that decision", async () => {
		let env = await poolServer();
		try {
			let m1 = await env.connectPool("pool-1");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await m1.poll([])).planners).toHaveLength(1);
			let link = await m1.backend(AGENT_FEATURES.portableIdle);
			await link.next("attached");
			await m1.poll([env.channel.id]);
			// A caller read the channel while the Linux runner could serve it; then its needs change.
			expect((await env.storage.channels.get(env.channel.id))?.needs ?? []).not.toContain(
				"os:windows",
			);
			expect(
				(await env.storage.channels.setNeeds({ id: env.channel.id, needs: ["os:windows"] }))
					.refused,
			)
				.toBeUndefined();
			let held = await reads(env, () => env.runtime.runnerTurnHeld(env.channel.id));
			// Its runner can't serve it now, so it closes, and the turn is held: decided on storage.
			expect(held.value).toBe(true);
			expect(held.reads).toBeGreaterThan(0);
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

	it("keeps no repository from a read a deletion overtook, so a deleted document's stays forgotten", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let channels = env.storage.channels;
			let get = channels.get.bind(channels);
			let count = 0;
			let release!: () => void;
			let gate = new Promise<void>(resolve => {
				release = resolve;
			});
			let reached!: () => void;
			let held = new Promise<void>(resolve => {
				reached = resolve;
			});
			let armed = true;
			channels.get = (async (id: string) => {
				count++;
				let read = await get(id);
				if (armed && id === doc) {
					armed = false;
					reached();
					await gate;
				}
				return read;
			}) as never;
			// The first change reads the channel, and the read is slow; the document is deleted meanwhile.
			env.runtime.plannerChanged(doc);
			await held;
			let channel = (await get(doc))!;
			await env.runtime.documentsDeleted([channel], "ana");
			release();
			await Bun.sleep(5);
			// The next change finds nothing kept, and reads again.
			env.runtime.plannerChanged(doc);
			await Bun.sleep(5);
			expect(count).toBe(2);
		} finally {
			await env.cleanup();
		}
	});

	it("keeps no repository from a caller's copy of a document deleted since", async () => {
		let env = await poolServer();
		try {
			let doc = env.channel.id;
			let prior = (await env.storage.channels.get(doc))!;
			await env.runtime.documentsDeleted([prior], "ana");
			// A caller still holding its copy asks where the runner stands; that copy keeps nothing.
			await env.runtime.runnerStatus(doc, prior);
			let woken = await reads(env, async () => {
				env.runtime.plannerChanged(doc);
				await Bun.sleep(5);
			});
			expect(woken.reads).toBe(1);
		} finally {
			await env.cleanup();
		}
	});
});
