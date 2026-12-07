import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, test } from "bun:test";

import { isSafeProcessGroupId, MAX_PROCESS_GROUP_ID, signalProcessGroup } from "./process-group";

const ROOT = join(import.meta.dir, "..");

function walkCodeFiles(directory: string): string[] {
	let files: string[] = [];
	for (let entry of readdirSync(directory, { withFileTypes: true })) {
		let full = join(directory, entry.name);
		if (entry.isDirectory()) {
			files.push(...walkCodeFiles(full));
		} else if (
			entry.isFile()
			&& (entry.name.endsWith(".ts")
				|| entry.name.endsWith(".tsx")
				|| entry.name.endsWith(".mjs")
				|| entry.name.endsWith(".js"))
		) {
			files.push(full);
		}
	}
	return files;
}

describe("isSafeProcessGroupId", () => {
	const selfPid = 12_345;

	test("refuses undefined, non-integers, values <= 1, values > 0x7fff_ffff, and selfPid", () => {
		let unsafe: Array<number | undefined> = [
			undefined,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			-100,
			-2,
			-1,
			-0,
			0,
			1,
			1.5,
			2.5,
			selfPid,
			MAX_PROCESS_GROUP_ID + 1,
			0x1_0000_0000,
			Number.MAX_SAFE_INTEGER,
		];
		for (let candidate of unsafe) {
			expect(isSafeProcessGroupId(candidate, selfPid)).toBe(false);
		}
		expect(isSafeProcessGroupId(process.pid)).toBe(false);
	});

	test("accepts integers in [2, 0x7fff_ffff] distinct from selfPid", () => {
		let safe = [2, 3, selfPid - 1, selfPid + 1, 42_424, MAX_PROCESS_GROUP_ID];
		for (let candidate of safe) {
			expect(isSafeProcessGroupId(candidate, selfPid)).toBe(true);
		}
	});
});

describe("signalProcessGroup", () => {
	const selfPid = 12_345;

	test("never calls kill for any unsafe pgid", () => {
		let calls: Array<[number, NodeJS.Signals | number | undefined]> = [];
		let kill = (pid: number, sig?: NodeJS.Signals | number) => {
			calls.push([pid, sig]);
		};
		for (
			let candidate of [
				undefined,
				Number.NaN,
				Number.POSITIVE_INFINITY,
				-5,
				-1,
				0,
				1,
				1.5,
				selfPid,
				MAX_PROCESS_GROUP_ID + 1,
			]
		) {
			expect(signalProcessGroup(candidate, "SIGTERM", { kill, selfPid })).toBe(false);
			expect(signalProcessGroup(candidate, 0, { kill, selfPid })).toBe(false);
		}
		expect(calls).toEqual([]);
	});

	test("signals -pgid for valid pgids and returns true", () => {
		let calls: Array<[number, NodeJS.Signals | number | undefined]> = [];
		let kill = (pid: number, sig?: NodeJS.Signals | number) => {
			calls.push([pid, sig]);
		};
		expect(signalProcessGroup(42_424, "SIGTERM", { kill, selfPid })).toBe(true);
		expect(signalProcessGroup(42_424, "SIGKILL", { kill, selfPid })).toBe(true);
		expect(signalProcessGroup(42_424, 0, { kill, selfPid })).toBe(true);
		expect(calls).toEqual([
			[-42_424, "SIGTERM"],
			[-42_424, "SIGKILL"],
			[-42_424, 0],
		]);
	});

	test("returns false on ESRCH and rethrows other errors", () => {
		let esrch = Object.assign(new Error("no such process"), { code: "ESRCH" });
		expect(
			signalProcessGroup(42_424, "SIGTERM", {
				kill: () => {
					throw esrch;
				},
				selfPid,
			}),
		).toBe(false);

		let eperm = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		expect(() =>
			signalProcessGroup(42_424, "SIGTERM", {
				kill: () => {
					throw eperm;
				},
				selfPid,
			})
		).toThrow("operation not permitted");
	});
});

describe("repository process-group guard coverage outside apps/connector", () => {
	test("no script or e2e file outside scripts/process-group.ts calls process.kill with a negative pid directly", () => {
		let directNegativeKill = /\bprocess\.kill\(\s*-/;
		let violations: string[] = [];
		for (let folder of ["scripts", "e2e"]) {
			for (let file of walkCodeFiles(join(ROOT, folder))) {
				let rel = relative(ROOT, file);
				if (rel === "scripts/process-group.ts" || rel === "scripts/process-group.test.ts") {
					continue;
				}
				let lines = readFileSync(file, "utf8").split("\n");
				for (let index = 0; index < lines.length; index++) {
					let line = lines[index]!;
					if (directNegativeKill.test(line)) {
						violations.push(`${rel}:${index + 1}: ${line.trim()}`);
					}
				}
			}
		}
		expect(violations).toEqual([]);
	});
});
