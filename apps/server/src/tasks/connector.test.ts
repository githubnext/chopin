import { expect, spyOn, test } from "bun:test";
import { Connections } from "../experiments/connections";
import { implementationConnector } from "./connector";
import type { BuildRequest } from "@chopin/protocol/implementation";
import { close } from "../plan/service";
import { openPlan } from "../testing/plan";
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

test("a build is on the machine its record names, or that of the live connection it names, and on none once it waits in the line", async () => {
	let connections = new Connections();
	let laptop = connections.open(
		{ id: "laptop", owner: "alice", login: "alice", autoRun: false },
		"Laptop",
		checkout,
	).connection;
	let recorded = { ...build("recorded", "desktop", laptop.id, "running"), checkout: checkout[0] };
	let unrecorded = { ...build("unrecorded", "", laptop.id, "running"), checkout: checkout[0] };
	delete (unrecorded as { machineId?: string }).machineId;
	let waiting = { ...build("waiting", "", "pool", "queued"), checkout: checkout[0] };
	delete (waiting as { machineId?: string }).machineId;
	let plan = { id: "doc", builds: [recorded, unrecorded, waiting] } as unknown as Plan;
	let connector = implementationConnector(
		async (_id, action) => await action(plan),
		connections,
		async id => `https://chopin.test/${id}`,
		async () => true,
	);
	expect((await connector.build("doc", "recorded"))?.machineId).toBe("desktop");
	expect((await connector.build("doc", "unrecorded"))?.machineId).toBe("laptop");
	expect(await connector.build("doc", "waiting")).toMatchObject({ starter: "alice" });
	expect((await connector.build("doc", "waiting"))?.machineId).toBeUndefined();
	connections.revoke(laptop.id);
	expect((await connector.build("doc", "unrecorded"))?.machineId).toBeUndefined();
});

test("a queued build of a connection an earlier process held waits out the window after a restart, counted from this process's start", async () => {
	let { plan } = await openPlan("# Plan\n");
	try {
		plan.builds = [{
			id: crypto.randomUUID(),
			user: "U_test",
			connectionId: crypto.randomUUID(),
			machineId: "machine",
			repositoryId: "R_test",
			checkout: { repository: "owner/repository", commit: "a".repeat(40) },
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
			createdAt: new Date().toISOString(),
			expiresAt: Date.now() + 60_000,
			state: "queued",
		}] as BuildRequest[];
		let connector = implementationConnector(
			async (_id, action) => await action(plan),
			new Connections(),
			async () => "https://chopin.test/doc",
			async () => true,
		);
		connector.track(plan.id);
		await connector.sweep();
		expect(plan.builds.at(-1)?.state).toBe("queued");
	} finally {
		await close(plan);
	}
});

test("a queued build of a connection an earlier process held is kept until this process has run for its window, and ended at it", async () => {
	// This process started days into the clock that only moves forward.
	let elapsed = 10 * 24 * 60 * 60_000;
	let clock = spyOn(performance, "now").mockImplementation(() => elapsed);
	let { plan } = await openPlan("# Plan\n");
	try {
		plan.builds = [{
			id: crypto.randomUUID(),
			user: "U_test",
			connectionId: crypto.randomUUID(),
			machineId: "machine",
			repositoryId: "R_test",
			checkout: { repository: "owner/repository", commit: "a".repeat(40) },
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
			createdAt: new Date().toISOString(),
			expiresAt: Date.now() + 60_000,
			state: "queued",
		}] as BuildRequest[];
		let connector = implementationConnector(
			async (_id, action) => await action(plan),
			new Connections(),
			async () => "https://chopin.test/doc",
			async () => true,
			undefined,
			{ resumeMs: 60_000 },
		);
		connector.track(plan.id);
		elapsed += 60_000 - 1;
		await connector.sweep();
		expect(plan.builds.at(-1)?.state).toBe("queued");
		elapsed += 1;
		await connector.sweep();
		expect(plan.builds.at(-1)?.state).toBe("failed");
	} finally {
		clock.mockRestore();
		await close(plan);
	}
});
