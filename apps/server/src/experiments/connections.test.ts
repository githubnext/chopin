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
	let connections = new Connections(() => now, undefined, undefined, () => now);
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
	let connections = new Connections(() => now, undefined, undefined, () => now);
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
	let connections = new Connections(() => now, undefined, undefined, () => now);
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

test("a step of the wall clock neither lets a pool machine open more nor makes it wait longer", () => {
	let wall = 1_000_000;
	let elapsed = 0;
	let connections = new Connections(() => wall, undefined, undefined, () => elapsed);
	for (let index = 0; index < POOL_MACHINE_OPENS; index++) {
		expect(poolRefusal(connections, "pool-0"), `open ${index}`).toBeUndefined();
		void connections.revoke(connections.all().at(-1)!.id);
		elapsed += 5_000;
	}
	// An hour forward on the wall: still the same minute of opens.
	wall += 3_600_000;
	expect(poolRefusal(connections, "pool-0")).toMatchObject({
		code: "connection-rate-limited",
		retryAfter: 30,
	});
	// An hour back: the wait isn't stretched by it.
	wall -= 7_200_000;
	expect(poolRefusal(connections, "pool-0")).toMatchObject({ retryAfter: 30 });
	elapsed = POOL_OPEN_WINDOW_MS;
	expect(poolRefusal(connections, "pool-0")).toBeUndefined();
});

test("while connections aren't being expired, one whose time is up still counts toward no limit", () => {
	let now = 0;
	let connections = new Connections(() => now, undefined, undefined, () => now);
	// As a server handing over to another stops expiring connections, so they stay in its list.
	void connections.stopExpiring();
	for (let index = 0; index < POOL_MACHINE_CONNECTIONS; index++) poolConnect(connections, "pool-0");
	for (let index = 0; index < 32; index++) personConnect(connections, `alice-${index}`);
	expect(poolRefusal(connections, "pool-0")).toMatchObject({ code: "connection-limit" });
	expect(personConnect(connections, "alice-32")).toBe("connection-limit");
	// A connection lives 90 s from its last renewal: at 90 s exactly, it no longer counts.
	now = 90_000;
	expect(poolRefusal(connections, "pool-0")).toBeUndefined();
	expect(personConnect(connections, "alice-32")).toMatchObject({ owner: "alice" });
});

test("an older connector serves one repository at a time, at most 8 of a person's connections each", () => {
	let connections = new Connections(() => 0);
	let open = (machineId: string, repositoryId: string, protocol: number) => {
		try {
			return connections.open(
				{ id: machineId, owner: "alice", login: "alice", autoRun: false, protocol },
				machineId,
				[{ repository: `org/${repositoryId}`, repositoryId, commit: "a".repeat(40) }],
			).connection;
		} catch (error) {
			return (error as { code?: string }).code;
		}
	};
	for (let index = 0; index < 8; index++) {
		expect(open(`old-${index}`, "repo", 4), `old ${index}`).toMatchObject({ owner: "alice" });
	}
	expect(open("old-8", "repo", 4)).toBe("connection-limit");
	// Another repository, and a connector of protocol 5 or later, which serves any, aren't held back.
	expect(open("old-9", "other", 4)).toMatchObject({ owner: "alice" });
	expect(open("new-0", "repo", 5)).toMatchObject({ owner: "alice" });
});

test("each refusal of a pool machine's connection says what happened and when to connect again", () => {
	let now = 0;
	let refusal = (connections: Connections, machineId: string) => {
		try {
			connections.open(
				{ id: machineId, owner: POOL_OWNER, login: POOL_LOGIN, autoRun: false },
				machineId,
				[],
			);
		} catch (error) {
			return { name: (error as Error).name, message: (error as Error).message };
		}
	};
	let live = new Connections(() => now, undefined, undefined, () => now);
	for (let index = 0; index < POOL_MACHINE_CONNECTIONS; index++) refusal(live, "pool-0");
	expect(refusal(live, "pool-0")).toEqual({
		name: "ConnectLater",
		message:
			"This pool machine already has 4 live connections. Chopin takes another as one ends: connect again after the time in Retry-After.",
	});
	let churn = new Connections(() => now, undefined, undefined, () => now);
	for (let index = 0; index < POOL_MACHINE_OPENS; index++) {
		refusal(churn, "pool-0");
		void churn.revoke(churn.all().at(-1)!.id);
	}
	expect(refusal(churn, "pool-0")).toEqual({
		name: "ConnectLater",
		message:
			"This pool machine opened 6 connections in the last minute. Connect again after the time in Retry-After.",
	});
	let full = new Connections(() => now, undefined, 32, () => now);
	for (let index = 0; index < 32; index++) refusal(full, `pool-${index}`);
	expect(refusal(full, "pool-32")).toEqual({
		name: "ConnectLater",
		message:
			"This server already has its most live pool connections (POOL_CONNECTIONS_MAX, 32). Connect again after the time in Retry-After.",
	});
});

test("a pool machine's opens are timed by default on a clock that runs on its own", () => {
	let connections = new Connections();
	for (let index = 0; index < POOL_MACHINE_OPENS; index++) {
		expect(poolRefusal(connections, "pool-0"), `open ${index}`).toBeUndefined();
		void connections.revoke(connections.all().at(-1)!.id);
	}
	expect(poolRefusal(connections, "pool-0")).toMatchObject({ code: "connection-rate-limited" });
});

test("a person's machine that connects again and again is never slowed for it", () => {
	let connections = new Connections(() => 0, undefined, undefined, () => 0);
	for (let index = 0; index < 3 * POOL_MACHINE_OPENS; index++) {
		expect(personConnect(connections, "alice-0"), `open ${index}`).toMatchObject({
			owner: "alice",
		});
		void connections.revoke(connections.all().at(-1)!.id);
	}
});

test("what a process keeps of pool machines' opens stays bounded by those that opened in the last minute, however many machines connected", () => {
	let now = 0;
	let connections = new Connections(() => now, undefined, undefined, () => now);
	for (let index = 0; index < 50; index++) {
		poolConnect(connections, `pool-${index}`);
		void connections.revoke(connections.all().at(-1)!.id);
	}
	expect(connections.poolOpenRecord()).toEqual({ machines: 50, opens: 50 });
	// A minute on, to the millisecond, the next open finds them all gone from its window.
	now = POOL_OPEN_WINDOW_MS;
	poolConnect(connections, "pool-50");
	expect(connections.poolOpenRecord()).toEqual({ machines: 1, opens: 1 });
	// A machine keeps only its opens of the last minute too: three now, one half a minute on, and
	// one a minute on, which leaves the last two.
	for (let index = 0; index < 2; index++) {
		void connections.revoke(connections.all().at(-1)!.id);
		poolConnect(connections, "pool-50");
	}
	now += POOL_OPEN_WINDOW_MS / 2;
	void connections.revoke(connections.all().at(-1)!.id);
	poolConnect(connections, "pool-50");
	now += POOL_OPEN_WINDOW_MS / 2;
	void connections.revoke(connections.all().at(-1)!.id);
	poolConnect(connections, "pool-50");
	expect(connections.poolOpenRecord()).toEqual({ machines: 1, opens: 2 });
});

test("a kept pool machine's older open is counted until it connects again or a sweep drops it", () => {
	let now = 0;
	let connections = new Connections(() => now, undefined, undefined, () => now);
	let open = (machine: string) => {
		poolConnect(connections, machine);
		void connections.revoke(connections.all().at(-1)!.id);
	};
	open("a");
	now = POOL_OPEN_WINDOW_MS / 2;
	open("a");
	now = POOL_OPEN_WINDOW_MS;
	open("b");
	// a's first open is a minute old, but a's last is within it: a is kept with both.
	expect(connections.poolOpenRecord()).toEqual({ machines: 2, opens: 3 });
	// Once a's last open is a minute old too, a sweep drops a.
	now = POOL_OPEN_WINDOW_MS * 1.5;
	void connections.sweep();
	expect(connections.poolOpenRecord()).toEqual({ machines: 1, opens: 1 });
});

test("a pool machine refused before it ever opened leaves nothing kept once its minute is up", () => {
	let now = 0;
	let connections = new Connections(() => now, undefined, 32, () => now);
	for (let index = 0; index < 32; index++) poolConnect(connections, `pool-${index}`);
	expect(poolRefusal(connections, "pool-late")).toMatchObject({ code: "pool-connections-full" });
	now = POOL_OPEN_WINDOW_MS;
	void connections.revoke(connections.all()[0]!.id);
	poolConnect(connections, "pool-0");
	expect(connections.poolOpenRecord()).toEqual({ machines: 1, opens: 1 });
});

test("a person's machine's opens aren't kept with the pool's", () => {
	let connections = new Connections(() => 0, undefined, undefined, () => 0);
	for (let index = 0; index < 5; index++) personConnect(connections, `alice-${index}`);
	expect(connections.poolOpenRecord()).toEqual({ machines: 0, opens: 0 });
});

test("a machine's newest connection is the one it opened last, and how long it has been connected counts on the clock that only moves forward, whatever the wall clock says", () => {
	let now = 10_000_000;
	let elapsed = 0;
	let connections = new Connections(() => now, undefined, undefined, () => elapsed);
	let first = shared(connections, 1);
	elapsed += 5_000;
	// The wall clock steps back an hour before the machine opens its second connection.
	now -= 60 * 60_000;
	let second = shared(connections, 1);
	expect(connections.newest("machine")?.id).toBe(second.id);
	expect(connections.newest("machine")?.id).not.toBe(first.id);
	// Ten seconds on, the wall clock 70: the machine has been connected 15 seconds, since its first
	// connection opened.
	now += 70_000;
	elapsed += 10_000;
	expect(connections.connectedFor("machine")).toBe(15_000);
});

test("only live connections are listed: one unheard for its life leaves the list, and no machine reads as connected", () => {
	let elapsed = 0;
	let connections = new Connections(() => 0, undefined, undefined, () => elapsed);
	let connection = shared(connections, 1);
	expect(connections.all().map(value => value.id)).toEqual([connection.id]);
	elapsed += 90_000;
	expect(connections.all()).toEqual([]);
	expect(connections.any()).toBe(false);
});

test("a connection is fresh until it has gone 45 seconds unheard, not at that moment, and again once it is heard from", () => {
	let elapsed = 0;
	let connections = new Connections(() => 0, undefined, undefined, () => elapsed);
	let connection = shared(connections, 1);
	elapsed += 45_000 - 1;
	expect(connections.fresh(connection)).toBe(true);
	elapsed += 1;
	expect(connections.fresh(connection)).toBe(false);
	expect(connections.touch(connection)).toBe(true);
	expect(connections.fresh(connection)).toBe(true);
});

test("a connection lives as long as it is heard from on the clock that only moves forward, whatever steps the wall clock takes", () => {
	let now = 10_000_000;
	let elapsed = 0;
	let connections = new Connections(() => now, undefined, undefined, () => elapsed);
	let older = shared(connections, 1);
	elapsed += 1_000;
	// The wall clock steps an hour back before the machine opens another, which its connector polls.
	now -= 60 * 60_000;
	let newer = shared(connections, 1);
	// Then ten minutes on: by the wall clock both would be long unheard.
	now += 10 * 60_000;
	elapsed += 60_000;
	connections.touch(newer);
	expect(connections.get(older.id)?.id).toBe(older.id);
	expect(connections.get(newer.id)?.id).toBe(newer.id);
	// Once the older has gone unheard for its life on that clock, it is gone, and the one heard
	// from stays the newest.
	elapsed += 35_000;
	expect(connections.get(older.id)).toBeUndefined();
	expect(connections.newest("machine")?.id).toBe(newer.id);
	expect(connections.fresh(newer)).toBe(true);
});

test("a machine is back after a connection only on a live one it opened later, the newest of them, and not on one it never knew or one forgotten", () => {
	let now = 10_000_000;
	let elapsed = 0;
	let connections = new Connections(() => now, undefined, undefined, () => elapsed);
	let build = shared(connections, 1);
	// Its own connection, live, isn't one opened after it; one this process never knew has no after.
	expect(connections.backFor("machine", build.id)).toBeUndefined();
	elapsed += 10_000;
	let later = shared(connections, 1);
	elapsed += 20_000;
	let newest = shared(connections, 1);
	elapsed += 5_000;
	expect(connections.backFor("machine", "never-known")).toBeUndefined();
	// The newest of those opened after it: 5 seconds, not the 25 of the one before.
	expect(connections.backFor("machine", build.id)).toBe(5_000);
	expect(connections.backFor("machine", later.id)).toBe(5_000);
	expect(connections.backFor("machine", newest.id)).toBeUndefined();
	// An ended connection is known for an hour after it ended, then forgotten, its order with it.
	void connections.revoke(build.id);
	elapsed += 60 * 60_000 - 1;
	connections.sweep();
	shared(connections, 1);
	expect(connections.known(build.id)).toBe(true);
	expect(connections.backFor("machine", build.id)).toBe(0);
	elapsed += 1;
	connections.sweep();
	expect(connections.known(build.id)).toBe(false);
	expect(connections.backFor("machine", build.id)).toBeUndefined();
});

test("an ended connection is known for its hour on the clock that only moves forward, whatever the wall clock does", () => {
	let now = 1_000_000_000;
	let elapsed = 4_000_000;
	let connections = new Connections(() => now, undefined, undefined, () => elapsed);
	let previous = shared(connections, 1);
	void connections.revoke(previous.id);
	// A second on, the wall clock steps an hour forward.
	elapsed += 1_000;
	now += 60 * 60_000 + 1;
	connections.sweep();
	expect(connections.known(previous.id)).toBe(true);
	expect(connections.endedFor(previous.id)).toBe(1_000);
});

test("a heartbeat that comes in as its connection ends, or as its life runs out, doesn't bring it back", () => {
	let elapsed = 0;
	let connections = new Connections(() => 0, undefined, undefined, () => elapsed);
	let ended = shared(connections, 1);
	void connections.revoke(ended.id);
	// It says it wasn't heard, which its request is refused on.
	expect(connections.touch(ended)).toBe(false);
	expect(connections.fresh(ended)).toBe(false);
	expect(connections.get(ended.id)).toBeUndefined();
	let lapsed = shared(connections, 1);
	elapsed += 90_000;
	expect(connections.touch(lapsed)).toBe(false);
	expect(connections.get(lapsed.id)).toBeUndefined();
	let live = shared(connections, 1);
	expect(connections.touch(live)).toBe(true);
});

test("revoking a connection this process never knew leaves it unknown, with no end to count from", () => {
	let connections = new Connections();
	let id = crypto.randomUUID();
	void connections.revoke(id);
	expect(connections.known(id)).toBe(false);
	expect(connections.endedFor(id)).toBeUndefined();
});
