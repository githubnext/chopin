import { describe, expect, test } from "bun:test";
import { fairOrder, Turns } from "./fair-share";

let entry = (user: string, id: string) => ({ user, id });
let ids = (entries: Array<{ id: string }>) => entries.map(value => value.id);

describe("fairOrder", () => {
	test("is the line itself while one person waits", () => {
		let turns = new Turns();
		let line = [entry("ann", "a1"), entry("ann", "a2"), entry("ann", "a3")];
		expect(ids(fairOrder(line, user => turns.last(user), value => value.user))).toEqual([
			"a1",
			"a2",
			"a3",
		]);
	});

	test("takes everyone's work in turn, the machine owner's like anyone's", () => {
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
		expect(ids(fairOrder(line, user => turns.last(user), value => value.user)))
			.toEqual(["a1", "b1", "o1", "c1", "a2", "b2", "a3"]);
	});

	test("serves the person served longest ago first", () => {
		let turns = new Turns();
		turns.served("ann");
		turns.served("bob");
		let line = [entry("bob", "b1"), entry("ann", "a1"), entry("cat", "c1")];
		// Cat was never served, Ann before Bob.
		expect(ids(fairOrder(line, user => turns.last(user), value => value.user))).toEqual([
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
