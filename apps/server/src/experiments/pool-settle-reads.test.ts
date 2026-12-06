import { describe, expect, it } from "bun:test";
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
});
