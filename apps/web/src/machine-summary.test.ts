import { expect, test } from "bun:test";
import {
	machineFeed,
	machinesLabel,
	summarizeLive,
	summarizeMachines,
	updateAvailable,
} from "./machine-summary";

let machine = (connected: boolean) => ({ connected });

test("the summary counts machines and those connected now", () => {
	expect(summarizeMachines([])).toEqual({ total: 0, connected: 0 });
	expect(summarizeMachines([machine(true), machine(false), machine(true)])).toEqual({
		total: 3,
		connected: 2,
	});
});

test("the Machines entry names how many machines are connected", () => {
	expect(machinesLabel(undefined)).toBe("Machines");
	expect(machinesLabel({ total: 0, connected: 0 })).toBe("Machines, none connected");
	expect(machinesLabel({ total: 1, connected: 1 })).toBe("Machines, 1 connected");
	expect(machinesLabel({ total: 2, connected: 2 })).toBe("Machines, 2 connected");
});

test("the name repeats the visible total when some machines are offline", () => {
	expect(machinesLabel({ total: 2, connected: 1 })).toBe("Machines, 1 of 2 connected");
	expect(machinesLabel({ total: 1, connected: 0 })).toBe("Machines, none of 1 connected");
	expect(machinesLabel({ total: 3, connected: 0 })).toBe("Machines, none of 3 connected");
});

test("the live summary counts the person's own machines, and nothing before an answer", () => {
	let own = [{ ...machine(true), id: "mine" }, { ...machine(false), id: "old" }] as never;
	expect(summarizeLive({ machines: own, error: "" })).toEqual({ total: 2, connected: 1 });
	expect(summarizeLive({ error: "" })).toBeUndefined();
});

test("a machine has an update when its release is older than the one the server recommends", () => {
	expect(updateAvailable("0.1.2", "0.1.3")).toBe(true);
	expect(updateAvailable("0.9.9", "0.10.0")).toBe(true);
	expect(updateAvailable("0.1.3-rc.1", "0.1.3")).toBe(true);
	expect(updateAvailable("0.1.3", "0.1.3")).toBe(false);
	expect(updateAvailable("0.2.0", "0.1.3")).toBe(false);
	// Without both releases there is nothing to compare.
	expect(updateAvailable(null, "0.1.3")).toBe(false);
	expect(updateAvailable("0.1.2", null)).toBe(false);
});

function machineOf(id: string, connected: boolean) {
	return { id, connected } as import("./machine-summary").Machine;
}

test("the live list is asked again every few seconds while something polls, and stops after", async () => {
	let answers = 0;
	let online = true;
	let third = Promise.withResolvers<void>();
	let feed = machineFeed(async () => {
		if (++answers === 3) third.resolve();
		return [machineOf("box", online)];
	}, { interval: 20 });
	let heard: boolean[] = [];
	let initial = Promise.withResolvers<void>();
	let unwatch = feed.watch(() => {
		heard.push(feed.snapshot().machines![0]!.connected);
		if (heard.length === 1) initial.resolve();
	});
	let stop = feed.poll();
	let stopped = false;
	try {
		await initial.promise;
		expect(answers).toBe(1);
		online = false;
		await third.promise;
		stop();
		stopped = true;
		let after = answers;
		await Bun.sleep(60);
		expect(answers).toBe(after);
		// Each answer was heard once it said something new: the machine going offline, not the
		// answers that repeated it.
		expect(heard).toEqual([true, false]);
	} finally {
		unwatch();
		if (!stopped) stop();
	}
});

test("two pollers share one list, which keeps polling until both stop", async () => {
	let answers = 0;
	let refreshed = Promise.withResolvers<void>();
	let feed = machineFeed(async () => {
		// Two pollers started two asks at once; the third is the list asked again after the interval.
		if (++answers === 3) refreshed.resolve();
		return [];
	}, { interval: 20 });
	let initial = Promise.withResolvers<void>();
	let unwatch = feed.watch(() => initial.resolve());
	let first = feed.poll();
	let second = feed.poll();
	first();
	let stopped = false;
	try {
		await initial.promise;
		let before = answers;
		await refreshed.promise;
		expect(answers).toBeGreaterThan(before);
		second();
		stopped = true;
		let after = answers;
		await Bun.sleep(50);
		expect(answers).toBe(after);
	} finally {
		unwatch();
		if (!stopped) second();
	}
});

test("a failed answer keeps the list it had and says why; a hidden page asks nothing", async () => {
	let fail = false;
	let visible = true;
	let answers = 0;
	let feed = machineFeed(async () => {
		answers++;
		if (fail) throw new Error("unavailable");
		return [machineOf("box", true)];
	}, { visible: () => visible });
	await feed.load();
	fail = true;
	await feed.load();
	expect(feed.snapshot()).toEqual({
		machines: [machineOf("box", true)],
		error: "unavailable",
	});
	visible = false;
	await feed.load();
	expect(answers).toBe(2);
	feed.update(list => list.filter(machine => machine.id !== "box"));
	expect(feed.snapshot().machines).toEqual([]);
});

test("an answer that changes nothing is not published again; a change, a failure and a recovery are", async () => {
	let online = true;
	let fail = "";
	let feed = machineFeed(async () => {
		if (fail) throw new Error(fail);
		return [machineOf("box", online)];
	});
	let heard = 0;
	feed.watch(() => heard++);
	// The first answer is news even if it is an empty list.
	await feed.load();
	expect(heard).toBe(1);
	let held = feed.snapshot();
	// Answers that say what the page already holds publish nothing, and keep the very same list, so
	// nothing that renders it renders again.
	await feed.load();
	await feed.load();
	expect(heard).toBe(1);
	expect(feed.snapshot()).toBe(held);
	online = false;
	await feed.load();
	expect(heard).toBe(2);
	expect(feed.snapshot().machines![0]!.connected).toBe(false);
	// A failure is told once; the same failure again is not news, a different one is.
	fail = "unavailable";
	await feed.load();
	await feed.load();
	expect(heard).toBe(3);
	fail = "offline";
	await feed.load();
	expect(heard).toBe(4);
	// A good answer after a failure clears the error, though the list is the one it held.
	fail = "";
	await feed.load();
	expect(heard).toBe(5);
	expect(feed.snapshot().error).toBe("");
	// What the page changes itself is always published, before the server says.
	feed.update(list => list.filter(value => value.id !== "box"));
	expect(heard).toBe(6);
});
