import { expect, test } from "bun:test";
import { Connections } from "../experiments/connections";
import { implementationConnector } from "./connector";
import type { BuildRequest } from "@chopin/protocol/implementation";
import type { Plan } from "../plan/service";

let checkout = [{ repository: "org/repo", repositoryId: "repo", commit: "a".repeat(40) }];

function build(id: string, machineId: string, connectionId: string, state: BuildRequest["state"]) {
	return {
		id,
		state,
		machineId,
		connectionId,
		user: "alice",
		repositoryId: "repo",
		createdAt: new Date(0).toISOString(),
		expiresAt: Date.now() + 60_000,
	} as BuildRequest;
}

test("a finished build's late check never takes the slot its document's next build holds", async () => {
	let connections = new Connections();
	let machine = (id: string) =>
		connections.open({ id, owner: "alice", login: "alice", autoRun: false }, "Laptop", checkout)
			.connection;
	let laptop = machine("laptop");
	let desktop = machine("desktop");
	let plan = { id: "doc", builds: [build("first", "laptop", laptop.id, "failed")] } as Plan;
	// The laptop still lists the document, as when its release was missed.
	connections.hold(laptop.id, "doc");
	let connector = implementationConnector(
		async (_id, action) => {
			let result = await action(plan);
			// Right after its read, the document's next build takes a slot on the desktop.
			if (plan.builds.length === 1) {
				plan.builds = [...plan.builds, build("next", "desktop", desktop.id, "queued")];
				connections.take(desktop.id, "doc", 1);
			}
			return result;
		},
		connections,
		async id => `https://chopin.test/${id}`,
		async () => true,
	);
	expect(await connector.offers(laptop)).toEqual([]);
	expect(connections.heldBy(laptop.id)).toEqual([]);
	expect(connections.heldBy(desktop.id)).toEqual(["doc"]);
});
