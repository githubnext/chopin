import { expect, test } from "bun:test";
import { Connections } from "./connections";

/** A connection of Alice's shared machine whose connector runs `builds` builds at once. */
function shared(connections: Connections, builds: number) {
	return connections.open(
		{ id: "machine", owner: "alice", login: "alice", autoRun: false, shared: true },
		"Workstation",
		[{ repository: "org/repo", repositoryId: "repo", commit: "a".repeat(40) }],
		{
			resources: {
				host: { processors: 8, memoryMib: 32_768, multiVcpu: true },
				applied: {
					cpus: 8,
					memoryMib: 30_720,
					capped: true,
					agentProcessors: 8,
					agentMemoryMib: 16_384,
					builds,
				},
			},
		},
	).connection;
}

test("a shared machine starts its owner's builds first, then teammates' in turn", () => {
	let connections = new Connections(() => 0);
	let { id } = shared(connections, 1);
	expect(connections.take(id, "bob-1", 1, false, "bob")).toBe("held");
	connections.take(id, "bob-2", 2, false, "bob");
	connections.take(id, "bob-3", 3, false, "bob");
	connections.take(id, "carol-1", 4, false, "carol");
	connections.take(id, "alice-1", 5, false, "alice");
	// Alice owns the machine; Carol hasn't had a turn and Bob has, though he asked first.
	expect(connections.queued(id)).toEqual(["alice-1", "carol-1", "bob-2", "bob-3"]);
	expect(connections.place(id, "carol-1")).toEqual({ held: false, ahead: 1, holding: ["bob-1"] });
	connections.release("bob-1");
	expect(connections.heldBy(id)).toEqual(["alice-1"]);
	connections.release("alice-1");
	expect(connections.heldBy(id)).toEqual(["carol-1"]);
	connections.release("carol-1");
	expect(connections.heldBy(id)).toEqual(["bob-2"]);
	expect(connections.queued(id)).toEqual(["bob-3"]);
});

test("a teammate holds at most their cap of a shared machine's slots; its owner has none", () => {
	let connections = new Connections(() => 0);
	connections.caps = { planners: 1, runs: 2 };
	let { id } = shared(connections, 6);
	for (let at of [1, 2, 3]) connections.take(id, `bob-${at}`, at, false, "bob");
	for (let at of [4, 5, 6]) connections.take(id, `alice-${at}`, at, false, "alice");
	connections.take(id, "carol-7", 7, false, "carol");
	// Bob's third waits though slots were free when he asked: his cap holds it back, not the machine.
	expect(connections.heldBy(id)).toEqual([
		"bob-1",
		"bob-2",
		"alice-4",
		"alice-5",
		"alice-6",
		"carol-7",
	]);
	expect(connections.queued(id)).toEqual(["bob-3"]);
	expect(connections.room(id)).toBe(false);
	// Bob's third starts once one of his ends, not when someone else's does.
	connections.release("alice-4");
	expect(connections.queued(id)).toEqual(["bob-3"]);
	connections.release("bob-1");
	expect(connections.heldBy(id)).toContain("bob-3");
	expect(connections.queued(id)).toEqual([]);
});

test("a slot given back before its build is claimed gives back its turn too", () => {
	let connections = new Connections(() => 0);
	let connection = shared(connections, 2);
	let { id } = connection;
	connections.take(id, "bob-1", 1, false, "bob");
	connections.take(id, "carol-1", 2, false, "carol");
	connections.hold(id, "carol-1");
	connections.take(id, "carol-2", 3, false, "carol");
	// The connector now runs one build at a time: Bob's unclaimed slot goes back, and so does his
	// turn, so he is next again rather than behind Carol.
	connection.about!.resources!.applied!.builds = 1;
	connections.resized(id);
	expect(connections.heldBy(id)).toEqual(["carol-1"]);
	expect(connections.queued(id)).toEqual(["bob-1", "carol-2"]);
	connections.release("carol-1");
	expect(connections.heldBy(id)).toEqual(["bob-1"]);
});

test("a teammate held back by their cap is shown, and started, after one who isn't", () => {
	let connections = new Connections(() => 0);
	connections.caps = { runs: 1 };
	let { id } = shared(connections, 2);
	connections.take(id, "bob-1", 1, false, "bob");
	connections.take(id, "carol-1", 2, false, "carol");
	connections.release("carol-1");
	connections.take(id, "alice-1", 3, false, "alice");
	connections.take(id, "bob-2", 4, false, "bob");
	connections.take(id, "carol-2", 5, false, "carol");
	// Bob was served longest ago, but he holds a slot already, which is his cap.
	expect(connections.queued(id)).toEqual(["carol-2", "bob-2"]);
	expect(connections.place(id, "carol-2")).toMatchObject({ ahead: 0 });
	connections.release("alice-1");
	expect(connections.heldBy(id)).toEqual(["bob-1", "carol-2"]);
	expect(connections.queued(id)).toEqual(["bob-2"]);
});

test("a machine that runs fewer builds at once gives back a teammate's slot before its owner's", () => {
	let connections = new Connections(() => 0);
	let connection = shared(connections, 2);
	let { id } = connection;
	connections.take(id, "bob-1", 1, false, "bob");
	connections.take(id, "alice-1", 2, false, "alice");
	connection.about!.resources!.applied!.builds = 1;
	connections.resized(id);
	expect(connections.heldBy(id)).toEqual(["alice-1"]);
	expect(connections.queued(id)).toEqual(["bob-1"]);
});
