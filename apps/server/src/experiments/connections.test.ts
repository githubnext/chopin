import { expect, test } from "bun:test";
import { Connections } from "./connections";

/** A connection of Alice's machine whose connector runs `builds` builds at once. */
function shared(connections: Connections, builds: number) {
	return connections.open(
		{ id: "machine", owner: "alice", login: "alice", autoRun: false },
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

test("a machine's own builds start in turn by person, its owner's like anyone's", () => {
	let connections = new Connections(() => 0);
	let { id } = shared(connections, 1);
	expect(connections.take(id, "bob-1", 1, false, "bob")).toBe("held");
	connections.take(id, "bob-2", 2, false, "bob");
	connections.take(id, "bob-3", 3, false, "bob");
	connections.take(id, "carol-1", 4, false, "carol");
	connections.take(id, "alice-1", 5, false, "alice");
	// Alice owns the machine, and waits her turn: Carol asked before her, and Bob had his.
	expect(connections.queued(id)).toEqual(["carol-1", "alice-1", "bob-2", "bob-3"]);
	expect(connections.place(id, "alice-1")).toEqual({ held: false, ahead: 1, holding: ["bob-1"] });
	connections.release("bob-1");
	expect(connections.heldBy(id)).toEqual(["carol-1"]);
	connections.release("carol-1");
	expect(connections.heldBy(id)).toEqual(["alice-1"]);
	connections.release("alice-1");
	expect(connections.heldBy(id)).toEqual(["bob-2"]);
	expect(connections.queued(id)).toEqual(["bob-3"]);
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

test("a machine that runs fewer builds at once gives back the latest slot not claimed yet, its owner's too", () => {
	let connections = new Connections(() => 0);
	let connection = shared(connections, 2);
	let { id } = connection;
	connections.take(id, "bob-1", 1, false, "bob");
	connections.take(id, "alice-1", 2, false, "alice");
	connection.about!.resources!.applied!.builds = 1;
	connections.resized(id);
	expect(connections.heldBy(id)).toEqual(["bob-1"]);
	expect(connections.queued(id)).toEqual(["alice-1"]);
});
