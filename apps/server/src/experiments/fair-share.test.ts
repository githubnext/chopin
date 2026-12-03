import { describe, expect, test } from "bun:test";
import { admit, fairOrder, Turns } from "./fair-share";

let entry = (user: string, id: string) => ({ user, id });
let ids = (entries: Array<{ id: string }>) => entries.map(value => value.id);

describe("fairOrder", () => {
	test("is the line itself while one person waits", () => {
		let turns = new Turns();
		let line = [entry("ann", "a1"), entry("ann", "a2"), entry("ann", "a3")];
		expect(ids(fairOrder(line, "owner", user => turns.last(user), value => value.user))).toEqual([
			"a1",
			"a2",
			"a3",
		]);
	});

	test("puts the owner's work first, then takes everyone else's in turn", () => {
		let turns = new Turns();
		let line = [
			entry("ann", "a1"),
			entry("ann", "a2"),
			entry("ann", "a3"),
			entry("bob", "b1"),
			entry("owner", "o1"),
			entry("cat", "c1"),
			entry("bob", "b2"),
		];
		expect(ids(fairOrder(line, "owner", user => turns.last(user), value => value.user)))
			.toEqual(["o1", "a1", "b1", "c1", "a2", "b2", "a3"]);
	});

	test("serves the person served longest ago first", () => {
		let turns = new Turns();
		turns.served("ann");
		turns.served("bob");
		let line = [entry("bob", "b1"), entry("ann", "a1"), entry("cat", "c1")];
		// Cat was never served, Ann before Bob.
		expect(ids(fairOrder(line, undefined, user => turns.last(user), value => value.user))).toEqual([
			"c1",
			"a1",
			"b1",
		]);
	});

	test("a turn given back is undone, unless the person was served again since", () => {
		let turns = new Turns();
		let first = turns.served("ann");
		turns.served("bob");
		turns.undo("ann", first);
		expect(turns.last("ann")).toBe(-1);
		let again = turns.served("ann");
		turns.served("ann");
		turns.undo("ann", again);
		expect(turns.last("ann")).toBe(4);
	});
});

describe("admit", () => {
	test("starts the owner's work whatever the cap, and others' only under it", () => {
		let order = [
			entry("owner", "o1"),
			entry("owner", "o2"),
			entry("ann", "a1"),
			entry("ann", "a2"),
			entry("bob", "b1"),
		];
		// Ann already runs one, so with a cap of 2 she may start one more.
		let running = new Map([["ann", 1], ["owner", 5]]);
		let started = admit(order, "owner", 4, (user, more) => (running.get(user) ?? 0) + more < 2);
		expect(ids(started)).toEqual(["o1", "o2", "a1", "b1"]);
	});

	test("starts nothing without a free slot", () => {
		expect(admit([entry("ann", "a1")], undefined, 0, () => true)).toEqual([]);
		expect(admit([entry("ann", "a1")], undefined, -1, () => true)).toEqual([]);
	});
});
