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

/**
 * Round-robin, checked over every line of up to 7 entries from 3 people with every mix of past turns:
 * between two consecutive picks of the same person, every other person who still has work waiting is picked
 * (no one waiting is skipped twice in a row); each person's own work keeps its line order; nothing is lost or added.
 */
describe("fairOrder", () => {
	const users = ["a", "b", "c"];
	function* lines(length: number): Generator<string[]> {
		if (length === 0) {
			yield [];
			return;
		}
		for (let rest of lines(length - 1)) for (let user of users) yield [...rest, user];
	}

	test("serves everyone in turn", () => {
		let checked = 0;
		for (let length = 0; length <= 7; length++) {
			for (let owners of lines(length)) {
				let line = owners.map((user, index) => ({ user, index }));
				for (let pa = -1; pa <= 2; pa++) {
					for (let pb = -1; pb <= 2; pb++) {
						for (let pc = -1; pc <= 2; pc++) {
							let past: Record<string, number> = { a: pa, b: pb, c: pc };
							let order = fairOrder(line, user => past[user]!, entry => entry.user);
							checked++;
							// The same entries, each person's in line order.
							expect([...order].sort((x, y) => x.index - y.index)).toEqual(line);
							for (let user of users) {
								let theirs = order.filter(entry => entry.user === user).map(entry => entry.index);
								expect(theirs).toEqual([...theirs].sort((x, y) => x - y));
							}
							// Between two consecutive picks of one person, everyone else still waiting is picked.
							for (let i = 0; i < order.length; i++) {
								let k = order.findIndex((entry, at) => at > i && entry.user === order[i]!.user);
								if (k < 0) continue;
								for (let other of users) {
									if (other === order[i]!.user) continue;
									let waiting = order.slice(i + 1).some(entry => entry.user === other);
									let served = order.slice(i + 1, k).some(entry => entry.user === other);
									if (waiting) expect(served).toBe(true);
								}
							}
						}
					}
				}
			}
		}
		expect(checked).toBeGreaterThan(100_000);
	});
});
