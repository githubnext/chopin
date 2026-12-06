import { describe, expect, it } from "bun:test";
import { poolServer } from "../testing/pool-runners";

/**
 * Before it admits, the pool settles: it reads storage for every Planner in its line. Every pool
 * machine polls for its Planners, and after a deploy they all poll at once, so what a poll costs
 * under the line's lock decides how long a Planner's turn waits behind the polls.
 */
describe("Planner polls from many pool machines at once", () => {
	it("share their settles, so the burst reads storage like a few polls, not like one poll each", async () => {
		let env = await poolServer();
		try {
			const MACHINES = 12;
			let documents = [env.channel.id];
			while (documents.length < MACHINES) {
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
			let placed: Array<
				{ machine: Awaited<ReturnType<typeof env.connectPool>>; document: string }
			> = [];
			for (let [index, document] of documents.entries()) {
				await env.runtime.plannerAsked(document, "chat-send", "U_member");
				let machine = await env.connectPool(`pool-${index}`);
				expect((await machine.poll([])).planners?.map((planner: { id: string }) => planner.id))
					.toEqual([document]);
				placed.push({ machine, document });
			}
			// Each read of a document takes a database's round trip, as on a hosted deployment.
			let reads = 0;
			let get = env.storage.channels.get.bind(env.storage.channels);
			env.storage.channels.get = (async (id: string) => {
				if (documents.includes(id)) reads++;
				await Bun.sleep(2);
				return await get(id);
			}) as typeof env.storage.channels.get;
			let [first] = placed;
			await first!.machine.poll([first!.document], 150);
			let alone = reads;
			reads = 0;
			await Promise.all(placed.map(({ machine, document }) => machine.poll([document], 150)));

			expect(alone).toBeGreaterThan(0);
			// Each poll settling the line on its own would read MACHINES times what one poll reads.
			expect(reads).toBeLessThan(alone * MACHINES / 2);
		} finally {
			await env.cleanup();
		}
	});
});
