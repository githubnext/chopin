import { describe, expect, it } from "bun:test";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
} from "@chopin/protocol/connector";
import { poolServer } from "../testing/pool-runners";

/**
 * A settle reads each runner's document twice over if it isn't careful: once for its Planner in the
 * line, once for what the runner's machine covers. Under load each read waits its turn for a
 * database connection, so a settle should read each document, and the active investigations, once.
 */
describe("a settle of the pool", () => {
	it("reads each Planner's document once, and the active investigations once, however many runners there are", async () => {
		let env = await poolServer();
		try {
			const RUNNERS = 6;
			let documents = [env.channel.id];
			while (documents.length < RUNNERS) {
				let id = crypto.randomUUID();
				await env.storage.channels.create({
					id,
					repositoryId: env.channel.repositoryId,
					repositoryOwner: env.channel.repositoryOwner,
					repositoryName: env.channel.repositoryName,
					title: `document ${documents.length}`,
					createdBy: "U_member",
					now: new Date(env.now()),
				});
				documents.push(id);
			}
			for (let [index, document] of documents.entries()) {
				await env.runtime.plannerAsked(document, "chat-send", "U_member");
				let machine = await env.connectPool(`pool-${index}`);
				expect((await machine.poll([])).planners?.map((planner: { id: string }) => planner.id))
					.toEqual([document]);
			}
			let reads = new Map<string, number>();
			let get = env.storage.channels.get.bind(env.storage.channels);
			env.storage.channels.get = (async (id: string) => {
				if (new Error().stack?.includes("settlePool")) reads.set(id, (reads.get(id) ?? 0) + 1);
				return await get(id);
			}) as typeof env.storage.channels.get;
			let active = 0;
			let activeIn = env.runtime.service.store.active.bind(env.runtime.service.store);
			env.runtime.service.store.active = async () => {
				if (new Error().stack?.includes("settlePool")) active++;
				return await activeIn();
			};

			// The scaler's demand settles the pool once.
			expect((await env.req("GET", "/api/pool/demand", { login: "member" })).status).toBe(200);

			expect([...reads.keys()].toSorted()).toEqual(documents.toSorted());
			expect([...reads.values()].every(count => count === 1)).toBe(true);
			expect(active).toBe(1);
		} finally {
			await env.cleanup();
		}
	});
	it("closes no runner on needs it read before they changed: a runner the settle's read wouldn't cover is checked against storage first", async () => {
		let env = await poolServer();
		try {
			let machine = await env.connectPool("pool-1", "os:linux,arch:x64,size:8");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await machine.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([env.channel.id]);
			expect(env.runtime.runnerState(machine.id).lease?.document).toBe(env.channel.id);
			// The settle's pass over its line reads the document as needing Windows, which this machine
			// doesn't have; by the time its runner hears the time, the document's needs have changed
			// back, as a save of its needs lands outside the line's lock.
			let get = env.storage.channels.get.bind(env.storage.channels);
			env.storage.channels.get = (async (id: string) => {
				let channel = await get(id);
				let stack = new Error().stack ?? "";
				return id === env.channel.id && channel && stack.includes("settlePool")
						&& !stack.includes("runnerCovers")
					? { ...channel, needs: ["os:windows"] }
					: channel;
			}) as typeof env.storage.channels.get;

			expect((await env.req("GET", "/api/pool/demand", { login: "member" })).status).toBe(200);

			let state = env.runtime.runnerState(machine.id);
			expect(state.vm).toBe("open");
			expect(state.lease?.document).toBe(env.channel.id);
		} finally {
			await env.cleanup();
		}
	});
	it("reads a machine's capabilities after the document it checks them against, so a reconnect during that read counts", async () => {
		let env = await poolServer();
		try {
			let machine = await env.connectPool("pool-1", "os:linux,arch:x64,size:8");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await machine.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([env.channel.id]);
			// The document needs a tool the machine's connection doesn't report yet. While its runner's
			// coverage is checked against storage, the machine reconnects reporting it.
			let get = env.storage.channels.get.bind(env.storage.channels);
			let reconnected = false;
			env.storage.channels.get = (async (id: string) => {
				let channel = await get(id);
				if (id !== env.channel.id || !channel) return channel;
				let stack = new Error().stack ?? "";
				if (!stack.includes("settlePool")) return channel;
				if (stack.includes("runnerCovers") && !reconnected) {
					reconnected = true;
					let res = await env.req("POST", "/api/connector/connections", {
						token: machine.token,
						body: { label: "pool-1", checkouts: [] },
						headers: {
							[CONNECTOR_GUESTS_HEADER]: "1",
							[CONNECTOR_PLANNER_COMMAND_HEADER]: "1",
							[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8,tool:x",
						},
					});
					expect(res.status).toBe(200);
				}
				return { ...channel, needs: ["tool:x"] };
			}) as typeof env.storage.channels.get;

			expect((await env.req("GET", "/api/pool/demand", { login: "member" })).status).toBe(200);

			expect(reconnected).toBe(true);
			let state = env.runtime.runnerState(machine.id);
			expect(state.vm).toBe("open");
			expect(state.lease?.document).toBe(env.channel.id);
		} finally {
			await env.cleanup();
		}
	});
	it("judges a runner's coverage by what its machine's live connection reports, over what storage last recorded", async () => {
		let env = await poolServer();
		try {
			let machine = await env.connectPool("pool-1", "os:linux,arch:x64,size:8,tool:x");
			await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
			expect((await machine.poll([])).planners?.map((planner: { id: string }) => planner.id))
				.toEqual([env.channel.id]);
			// The document now needs a tool the machine's live connection reports, while storage's
			// record of the machine is older and lacks it.
			await env.storage.channels.setNeeds({ id: env.channel.id, needs: ["tool:x"] });
			await env.storage.machines.reportCapabilities(machine.id, ["os:linux", "arch:x64", "size:8"]);
			expect((await env.storage.channels.get(env.channel.id))?.needs).toContain("tool:x");
			expect((await env.storage.machines.get(machine.id))?.capabilities).not.toContain("tool:x");
			expect(env.runtime.connections.newest(machine.id)?.about?.capabilities).toContain("tool:x");

			expect((await env.req("GET", "/api/pool/demand", { login: "member" })).status).toBe(200);

			let state = env.runtime.runnerState(machine.id);
			expect(state.vm).toBe("open");
			expect(state.lease?.document).toBe(env.channel.id);
		} finally {
			await env.cleanup();
		}
	});
});
