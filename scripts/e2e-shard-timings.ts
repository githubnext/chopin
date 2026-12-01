/**
 * Writes a suite's `shard-timings.json` from its merged browser report, so
 * `e2e/shard-balance.ts` can place files, and runs of a long file's tests, by
 * how long they took. CI keeps the reports as the `browser-test-summary`
 * artifact (`integration.json` and `design.json`).
 *
 *   bun scripts/e2e-shard-timings.ts path/to/integration.json e2e/shard-timings.json
 *   bun scripts/e2e-shard-timings.ts path/to/design.json e2e/design/shard-timings.json
 */

import { readFile, writeFile } from "node:fs/promises";

import type { JSONReport, JSONReportSuite } from "@playwright/test/reporter";

import type { Timings } from "../e2e/shard-balance";

/** A file this long, in milliseconds, keeps its tests' own times, since it may be cut across shards. */
const CASES_FROM_MS = 60_000;

let [source, target] = process.argv.slice(2);
if (!source || !target) {
	throw new Error("usage: bun scripts/e2e-shard-timings.ts <report.json> <shard-timings.json>");
}
let report: JSONReport = JSON.parse(await readFile(source, "utf8"));

let files: Timings = {};
let cases: Record<string, Record<string, { ms: number; runs: number }>> = {};
function visit(suite: JSONReportSuite, titles: string[]) {
	for (let spec of suite.specs) {
		for (let test of spec.tests) {
			let entry = files[spec.file] ??= { ms: 0, tests: 0 };
			// The first attempt: a retry is the exception, not the expected cost.
			let ms = Math.round(test.results[0]?.duration ?? 0);
			entry.ms += ms;
			entry.tests += 1;
			let key = [...titles, spec.title].join(" › ");
			let own = (cases[spec.file] ??= {})[key] ??= { ms: 0, runs: 0 };
			own.ms += ms;
			own.runs += 1;
		}
	}
	for (let child of suite.suites ?? []) visit(child, [...titles, child.title]);
}
for (let suite of report.suites) visit(suite, []);

for (let [file, entry] of Object.entries(files)) {
	if (entry.ms < CASES_FROM_MS) continue;
	entry.cases = Object.fromEntries(
		Object.entries(cases[file]!)
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([key, own]) => [key, Math.round(own.ms / own.runs)]),
	);
}

let sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
await writeFile(target, JSON.stringify(sorted, null, "\t") + "\n");
console.log(`${Object.keys(sorted).length} files written to ${target}`);
