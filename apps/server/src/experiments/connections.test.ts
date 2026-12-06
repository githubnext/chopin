import { expect, test } from "bun:test";
import {
	Connections,
	ConnectLater,
	POOL_LOGIN,
	POOL_MACHINE_CONNECTIONS,
	POOL_MACHINE_OPENS,
	POOL_OPEN_WINDOW_MS,
	POOL_OWNER,
} from "./connections";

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

/** Opens a connection of a pool machine, or says why Chopin refused it. */
function poolConnect(connections: Connections, machineId: string) {
	return poolRefusal(connections, machineId)?.code ?? connections.all().at(-1)!;
}

/** Opens a connection of a pool machine: the refusal, if Chopin refused it, else nothing. */
function poolRefusal(connections: Connections, machineId: string) {
	try {
		connections.open(
			{ id: machineId, owner: POOL_OWNER, login: POOL_LOGIN, autoRun: false },
			machineId,
			[],
		);
	} catch (error) {
		if (!(error instanceof ConnectLater)) throw error;
		return { code: error.code, status: error.status, retryAfter: error.retryAfter };
	}
}

/** Opens a connection of Alice's machine `machineId`, or says why Chopin refused it. */
function personConnect(connections: Connections, machineId: string, owner = "alice") {
	try {
		return connections.open(
			{ id: machineId, owner, login: owner, autoRun: false, protocol: 5 },
			machineId,
			[],
		).connection;
	} catch (error) {
		return (error as { code?: string }).code;
	}
}

test("a surge of pool machines all connect, each with no more than a few connections at once", () => {
	let connections = new Connections(() => 0);
	// 400 pool machines, well past what one person's machines may hold together: none is refused.
	for (let index = 0; index < 400; index++) {
		expect(poolConnect(connections, `pool-${index}`), `pool-${index}`).toMatchObject({
			machineId: `pool-${index}`,
		});
	}
	// One pool machine holds a few connections at once, for its service to hand over, and no more.
	for (let index = 1; index < POOL_MACHINE_CONNECTIONS; index++) {
		expect(poolConnect(connections, "pool-0")).toMatchObject({ machineId: "pool-0" });
	}
	expect(poolConnect(connections, "pool-0")).toBe("connection-limit");
	// Its neighbors are untouched.
	expect(poolConnect(connections, "pool-1")).toMatchObject({ machineId: "pool-1" });
	expect(poolConnect(connections, "pool-400")).toMatchObject({ machineId: "pool-400" });
});

test("a pool machine's connection that expired leaves room for a new one", () => {
	let now = 0;
	let connections = new Connections(() => now);
	for (let index = 0; index < POOL_MACHINE_CONNECTIONS; index++) poolConnect(connections, "pool-0");
	expect(poolConnect(connections, "pool-0")).toBe("connection-limit");
	now += 91_000;
	expect(poolConnect(connections, "pool-0")).toMatchObject({ machineId: "pool-0" });
});

test("a person's machines keep their own limit together, which the pool's connections don't take from", () => {
	let connections = new Connections(() => 0);
	for (let index = 0; index < 50; index++) poolConnect(connections, `pool-${index}`);
	for (let index = 0; index < 32; index++) {
		expect(personConnect(connections, `alice-${index % 3}`), `alice ${index}`).toMatchObject({
			owner: "alice",
		});
	}
	expect(personConnect(connections, "alice-3")).toBe("connection-limit");
	// Another person, and the pool, are untouched by Alice's limit.
	expect(personConnect(connections, "bob-0", "bob")).toMatchObject({ owner: "bob" });
	expect(poolConnect(connections, "pool-50")).toMatchObject({ machineId: "pool-50" });
});

test("a pool machine refused for its live connections is told to try again as its oldest one expires", () => {
	let now = 0;
	let connections = new Connections(() => now);
	for (let index = 0; index < POOL_MACHINE_CONNECTIONS; index++) {
		poolConnect(connections, "pool-0");
		now += 10_000;
	}
	// Its oldest connection, opened at 0, expires at 90 s; it is now 40 s.
	expect(poolRefusal(connections, "pool-0")).toEqual({
		code: "connection-limit",
		status: 429,
		retryAfter: 50,
	});
});

test("a pool machine that opens connections in a loop is slowed, and a refused open doesn't count", () => {
	let now = 0;
	let connections = new Connections(() => now);
	for (let index = 0; index < POOL_MACHINE_OPENS; index++) {
		expect(poolRefusal(connections, "pool-0"), `open ${index}`).toBeUndefined();
		// Each one ends at once, as a connector that crashes and starts again leaves it.
		void connections.revoke(connections.all().at(-1)!.id);
		now += 5_000;
	}
	// Six opens at 0, 5, … 25 s: the next may come once the first leaves the window, at 60 s.
	expect(poolRefusal(connections, "pool-0")).toEqual({
		code: "connection-rate-limited",
		status: 429,
		retryAfter: 30,
	});
	// Refusals don't add to the wait.
	now = POOL_OPEN_WINDOW_MS - 1_000;
	expect(poolRefusal(connections, "pool-0")).toMatchObject({ retryAfter: 1 });
	now = POOL_OPEN_WINDOW_MS;
	expect(poolRefusal(connections, "pool-0")).toBeUndefined();
	// Another pool machine was never slowed.
	expect(poolRefusal(connections, "pool-1")).toBeUndefined();
});

test("a server's pool takes no more live connections than it is set to, and people's machines aren't counted", () => {
	let connections = new Connections(() => 0, undefined, 3);
	for (let index = 0; index < 3; index++) {
		expect(poolRefusal(connections, `pool-${index}`), `pool-${index}`).toBeUndefined();
	}
	expect(poolRefusal(connections, "pool-3")).toEqual({
		code: "pool-connections-full",
		status: 503,
		retryAfter: 30,
	});
	expect(personConnect(connections, "alice-0")).toMatchObject({ owner: "alice" });
	void connections.revoke(connections.all()[0]!.id);
	expect(poolRefusal(connections, "pool-3")).toBeUndefined();
});
