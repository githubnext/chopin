import { expect, test } from "bun:test";

import {
	afterRead,
	machineButtonLabel,
	plannerLastSeen,
	plannerMachineName,
	presence,
	showsPlacement,
} from "./machine-placement";

import type { MachinePlacement, OwnMachine } from "./machine-placement";
import type { Machine } from "./machine-summary";

const NOW = Date.UTC(2026, 9, 14, 12);

function machine(overrides: Partial<OwnMachine> = {}): OwnMachine {
	return {
		id: "M_box",
		label: "build-box",
		connected: true,
		reauthorize: false,
		createdAt: NOW - 10_000,
		lastSeenAt: NOW,
		version: "0.0.5",
		hostname: "build-box",
		platform: { os: "linux", arch: "x64" },
		agent: null,
		service: true,
		...overrides,
	};
}

function placement(overrides: Partial<MachinePlacement> = {}): MachinePlacement {
	return { machines: [machine()], ...overrides };
}

test("the button names the machine the line placed the Planner on: the person's own, another's, the pool's", () => {
	let own = placement({ planner: { state: "starting", login: null, machine: "M_box" } });
	expect(machineButtonLabel(own)).toBe("Runs on build-box");
	let theirs = placement({
		planner: { state: "starting", login: "rival", machine: null, label: "rack" },
	});
	expect(machineButtonLabel(theirs)).toBe("Runs on rack");
	// Held by someone else on the pool, attached: still named.
	let pooled = placement({
		planner: { state: "held", login: "rival", machine: null, label: "Chopin pool", pool: true },
	});
	expect(machineButtonLabel(pooled)).toBe("Runs on the pool");
	let waiting = placement({ planner: { state: "waiting", login: null, machine: null, place: 1 } });
	expect(machineButtonLabel(waiting)).toBe("Runs on: no machine yet");
	expect(machineButtonLabel(placement({ planner: { state: "none", login: null, machine: null } })))
		.toBe("Runs on: no machine");
	expect(machineButtonLabel(undefined)).toBe("Runs on: no machine");
});

test("where it runs shows once the person has a machine, or the Planner runs or waits somewhere", () => {
	expect(showsPlacement(undefined)).toBe(false);
	expect(showsPlacement([])).toBe(false);
	expect(showsPlacement([{ id: "M_box" }])).toBe(true);
	let none = placement({ machines: [], planner: { state: "none", login: null, machine: null } });
	expect(showsPlacement([], none)).toBe(false);
	let pool = placement({
		machines: [],
		planner: { state: "starting", login: null, machine: null, label: "pool-1", pool: true },
	});
	expect(showsPlacement([], pool)).toBe(true);
	let waiting = placement({
		machines: [],
		planner: { state: "waiting", login: null, machine: null },
	});
	expect(showsPlacement([], waiting)).toBe(true);
});

test("names the person's own machine a Planner starts on from the socket's word at once, and from the list once it is current", () => {
	let state = placement({
		machines: [machine(), machine({ id: "M_laptop", label: "laptop" })],
		planner: { state: "starting", login: "mona", machine: "M_box" },
	});
	// The word names the machine: named from the list at once, however old the list's other news.
	expect(
		plannerMachineName(
			state,
			{ state: "starting", login: "mona", machine: "M_laptop" },
			"mona",
			true,
			false,
		),
	)
		.toBe("laptop");
	// A word that names no machine waits for a list read after it.
	expect(plannerMachineName(state, { state: "starting", login: "mona" }, "mona", true, false))
		.toBeNull();
	expect(plannerMachineName(state, { state: "starting", login: "mona" }, "mona", true, true))
		.toBe("build-box");
	// A list of another account's Planner than the socket describes says nothing.
	expect(plannerMachineName(state, { state: "starting", login: "rival" }, "mona", true, true))
		.toBeNull();
	// Someone else's machine is never named: the status says whose it is by login.
	let theirs = placement({
		planner: { state: "starting", login: "rival", machine: null, label: "rack" },
	});
	expect(plannerMachineName(theirs, { state: "starting", login: "rival" }, "mona", true, true))
		.toBeUndefined();
	// While it describes another account's Planner than the word, on whoever's machine, nothing is
	// said, even of a machine of the person's own the word names.
	expect(plannerMachineName(theirs, { state: "disconnected", login: "bob" }, "mona", true, true))
		.toBeNull();
	expect(
		plannerMachineName(
			{ ...theirs, machines: [machine({ id: "M_laptop", label: "laptop" })] },
			{ state: "starting", login: "mona", machine: "M_laptop" },
			"mona",
			true,
			true,
		),
	)
		.toBeNull();
	// Loading says nothing yet; attached needs no name.
	expect(plannerMachineName(undefined, { state: "starting", login: "mona" }, "mona", true, true))
		.toBeNull();
	expect(plannerMachineName(state, { state: "attached", login: "mona" }, "mona", true, true))
		.toBeUndefined();
});

test("gives the time the person's machine a Planner dropped from was last seen, only while it is offline", () => {
	let away = machine({ connected: false, lastSeenAt: NOW - 3_600_000 });
	let dropped = (machines: OwnMachine[]) =>
		placement({ machines, planner: { state: "disconnected", login: "mona", machine: "M_box" } });
	expect(plannerLastSeen(dropped([away]))).toBe(new Date(NOW - 3_600_000).toISOString());
	expect(plannerLastSeen(dropped([machine()]))).toBeUndefined();
	expect(plannerLastSeen(undefined)).toBeUndefined();
});

test("the placement is read again only when one of the person's machines changes state", () => {
	let list = (connected: boolean) =>
		[{ id: "M_box", connected, reauthorize: false }] as unknown as Machine[];
	expect(presence(list(true))).toBe(presence(list(true)));
	expect(presence(list(true))).not.toBe(presence(list(false)));
	expect(presence(undefined)).toBeUndefined();
});

test("a read that repeats the held placement changes nothing the page draws, unless a socket word came between", () => {
	let state = placement();
	let held = afterRead({ read: 0 }, state, 1, 0);
	expect(held).toEqual({ state, read: 1 });
	// The next read, with nothing between: the very same hold.
	expect(afterRead(held, placement(), 2, 1)).toBe(held);
	// A word of the socket's came between (3 was minted for it): the read is now the later one.
	expect(afterRead(held, placement(), 4, 2)).toEqual({ state, read: 4 });
	// Something new is always held.
	let moved = placement({ planner: { state: "starting", login: null, machine: "M_box" } });
	expect(afterRead(held, moved, 2, 1)).toEqual({ state: moved, read: 2 });
});
