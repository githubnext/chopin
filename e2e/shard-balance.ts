/**
 * Shards a browser suite by recorded duration instead of by test count.
 *
 * Playwright's own `--shard` cuts the test list into equal counts, so one CI
 * shard can draw most of the slow files and finish minutes after the others.
 * Add this reporter beside the others (`--reporter=github,blob,./e2e/shard-balance.ts`)
 * and it takes over sharding: every runner sees the same full suite, places
 * work on the least loaded shard, longest first, and runs only its own.
 *
 * A file goes whole to one shard unless it alone would outlast a worker's share
 * of a shard. Such a file is cut into runs of consecutive tests, each within
 * that share, and the runs are placed like files. A run keeps the file's order
 * and its hooks: each shard that draws one starts the file's `beforeAll` for its
 * own tests, as a retry does. A file in `serial` mode is never cut, since its
 * tests stand on one another.
 *
 * The weights in `shard-timings.json` beside the config's test directory, or
 * the file there that `CHOPIN_SHARD_TIMINGS` names, only decide placement. A file
 * or test missing from them, or a stale entry, still runs exactly once; it is only
 * weighed by its file's mean, or the suite's. Refresh them with
 * `bun scripts/e2e-shard-timings.ts <report.json> <timings.json>`.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import type { FullConfig, Reporter, Suite, TestCase, TestRun } from "@playwright/test/reporter";

/** Per file: the first attempt's milliseconds over its tests, and per test for a long file. */
export type Timings = Record<string, { ms: number; tests: number; cases?: Record<string, number> }>;

/** A test's name within its file: its describe titles and its own, as the JSON report nests them. */
export function caseKey(test: TestCase): string {
	return test.titlePath().slice(3).join(" › ");
}

/** Whether a file runs its tests in `serial` mode, so none may run without the ones before it. */
function serial(file: string): boolean {
	try {
		return /mode:\s*["']serial["']/.test(readFileSync(file, "utf8"));
	} catch {
		return true;
	}
}

type Unit = { key: string; items: (Suite | TestCase)[]; weight: number };

/**
 * Cuts the suite into units of work and places them on `total` shards, longest first, each on the
 * least loaded. A file is one unit unless it outweighs `limit` and isn't serial; then each run of
 * consecutive tests that fits within `limit` is one, and a single test heavier than it is its own.
 * Returns the shard index each unit goes to.
 */
export function placeUnits(
	files: { key: string; suite: Suite; tests: TestCase[]; weights: number[]; serial: boolean }[],
	total: number,
	workers: number,
): Map<Unit, number> {
	let sum = files.reduce((all, file) => all + file.weights.reduce((a, b) => a + b, 0), 0);
	let limit = sum / total / Math.max(1, workers);
	let units: Unit[] = [];
	for (let file of files) {
		let weight = file.weights.reduce((a, b) => a + b, 0);
		if (file.serial || weight <= limit || file.tests.length < 2) {
			units.push({ key: file.key, items: [file.suite], weight });
			continue;
		}
		let run: Unit = { key: `${file.key}\0${0}`, items: [], weight: 0 };
		file.tests.forEach((test, index) => {
			let next = file.weights[index]!;
			if (run.items.length && run.weight + next > limit) {
				units.push(run);
				run = { key: `${file.key}\0${index}`, items: [], weight: 0 };
			}
			run.items.push(test);
			run.weight += next;
		});
		units.push(run);
	}
	units.sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	let load = Array.from({ length: total }, () => 0);
	let placed = new Map<Unit, number>();
	for (let unit of units) {
		let target = load.indexOf(Math.min(...load));
		load[target]! += unit.weight;
		placed.set(unit, target);
	}
	return placed;
}

export default class ShardBalance implements Reporter {
	async preprocess(
		{ config, suite, testRun }: { config: FullConfig; suite: Suite; testRun: TestRun },
	) {
		let shard = config.shard;
		if (!shard || shard.total < 2) return;
		let source = join(config.rootDir, process.env.CHOPIN_SHARD_TIMINGS || "shard-timings.json");
		let timings: Timings = existsSync(source) ? JSON.parse(readFileSync(source, "utf8")) : {};
		let known = Object.values(timings);
		let perTest = known.reduce((sum, entry) => sum + entry.ms, 0)
				/ Math.max(1, known.reduce((sum, entry) => sum + entry.tests, 0)) || 1;

		let files = [];
		for (let project of suite.suites) {
			for (let file of project.suites) {
				let path = file.location?.file ?? file.title;
				let name = relative(config.rootDir, path);
				let entry = timings[name];
				let mean = entry && entry.tests > 0 ? entry.ms / entry.tests : perTest;
				let tests = file.allTests();
				files.push({
					key: `${project.title}\0${name}`,
					suite: file,
					tests,
					weights: tests.map(test => entry?.cases?.[caseKey(test)] ?? mean),
					serial: serial(path),
				});
			}
		}

		testRun.skipSharding();
		for (let [unit, target] of placeUnits(files, shard.total, config.workers)) {
			if (target === shard.current - 1) continue;
			for (let item of unit.items) testRun.exclude(item);
		}
	}

	printsToStdio() {
		return false;
	}
}
