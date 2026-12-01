import { expect, test } from "bun:test";

import type { Suite, TestCase } from "@playwright/test/reporter";

import { placeUnits } from "./shard-balance";

function file(key: string, weights: number[], serial = false) {
	let suite = { key } as unknown as Suite;
	let tests = weights.map((_, index) => ({ key: `${key}#${index}` }) as unknown as TestCase);
	return { key, suite, tests, weights, serial };
}

function shards(files: ReturnType<typeof file>[], total: number, workers: number) {
	let placed = placeUnits(files, total, workers);
	let byShard: { items: string[]; weight: number }[] = Array.from(
		{ length: total },
		() => ({ items: [], weight: 0 }),
	);
	for (let [unit, target] of placed) {
		byShard[target]!.items.push(
			...unit.items.map(item => (item as unknown as { key: string }).key),
		);
		byShard[target]!.weight += unit.weight;
	}
	return byShard;
}

test("a file no longer than a worker's share of a shard goes whole to one shard", () => {
	let placed = shards([file("a", [10, 10]), file("b", [10, 10]), file("c", [5])], 2, 1);
	let items = placed.flatMap(shard => shard.items).sort();
	expect(items).toEqual(["a", "b", "c"]);
	expect(placed.map(shard => shard.weight).sort()).toEqual([20, 25]);
});

test("a file that would outlast a worker's share is cut into runs of consecutive tests, each run once", () => {
	// 120 over 4 shards and 1 worker is 30 a shard: the long file's 80 goes as runs of at most 30.
	let long = file("long", [10, 10, 10, 10, 10, 10, 10, 10]);
	let placed = shards([long, file("short", [20]), file("other", [20])], 4, 1);
	let every = placed.flatMap(shard => shard.items);
	expect(every.filter(item => item.startsWith("long#")).sort()).toEqual(
		long.tests.map(test => (test as unknown as { key: string }).key).sort(),
	);
	expect(every).not.toContain("long");
	for (let shard of placed) {
		let runs = shard.items.filter(item => item.startsWith("long#")).map(item =>
			Number(item.slice(5))
		);
		// Each shard's share of the long file is one run of consecutive tests, in order.
		for (let index = 1; index < runs.length; index++) {
			expect(runs[index]).toBe(runs[index - 1]! + 1);
		}
	}
	let units = [...placeUnits([long, file("short", [20]), file("other", [20])], 4, 1).keys()];
	let runs = units.filter(unit => unit.key.startsWith("long"));
	expect(runs.map(unit => unit.weight)).toEqual([30, 30, 20]);
});

test("a serial file is never cut, whatever it weighs", () => {
	let placed = shards([file("serial", [50, 50, 50], true), file("x", [10])], 4, 1);
	expect(placed.flatMap(shard => shard.items)).toContain("serial");
	expect(placed.flatMap(shard => shard.items).some(item => item.startsWith("serial#"))).toBe(false);
});

test("a single test heavier than the share is a run of its own", () => {
	let placed = shards([file("f", [100, 1, 1])], 3, 1);
	let runs = placed.map(shard => shard.items).filter(items => items.length);
	expect(runs).toContainEqual(["f#0"]);
	expect(runs.flat().sort()).toEqual(["f#0", "f#1", "f#2"]);
});

test("every runner places the same suite the same way", () => {
	let files = [file("a", [7, 3, 9, 1]), file("b", [4, 4]), file("c", [12]), file("d", [2, 2, 2])];
	expect(shards(files, 3, 2)).toEqual(shards(files, 3, 2));
});
