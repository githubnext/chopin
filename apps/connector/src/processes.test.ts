import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { linuxPlatform } from "./guest-launcher";
import { stopBackend } from "./planner";
import { signalProcessGroup } from "./processes";

/** Valid POSIX process group ids distinct from this test worker's own PID. */
const SAFE_PGID = process.pid === 9_999_999 ? 9_999_997 : 9_999_999;
const SECOND_SAFE_PGID = process.pid === 9_999_998 ? 9_999_996 : 9_999_998;

let restores: Array<() => void> = [];
afterEach(() => {
	for (let restore of restores.splice(0)) restore();
});

function spyKill(
	handler: (pid: number, signal?: string | number) => true = () => true,
) {
	let calls: Array<[number, string | number | undefined]> = [];
	let spy = spyOn(process, "kill").mockImplementation((pid, signal) => {
		calls.push([pid, signal]);
		return handler(pid, signal);
	});
	restores.push(() => spy.mockRestore());
	return calls;
}

function errno(code: string) {
	return Object.assign(new Error(code), { code });
}

const INVALID_PGIDS: Array<[string, number | undefined]> = [
	["undefined", undefined],
	["null", null as unknown as number],
	["0", 0],
	["-0", -0],
	["1", 1],
	["-1", -1],
	["-2", -2],
	["-42", -42],
	["0.5", 0.5],
	["1.5", 1.5],
	["2.5", 2.5],
	["-1.5", -1.5],
	["NaN", Number.NaN],
	["Infinity", Number.POSITIVE_INFINITY],
	["-Infinity", Number.NEGATIVE_INFINITY],
	["INT32_MAX + 1 (0x80000000)", 0x8000_0000],
	["2^32 (wraps to 0 in int32)", 0x1_0000_0000],
	["2^32 + 1 (wraps to -1 in int32)", 0x1_0000_0001],
	["MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER],
	["process.pid", process.pid],
	["numeric string", "42" as unknown as number],
];

describe("signalProcessGroup", () => {
	test("refuses every non-positive, <=1, fractional, out-of-int32, self, or missing pgid without calling process.kill", () => {
		let calls = spyKill();
		for (let [label, pgid] of INVALID_PGIDS) {
			for (let signal of ["SIGTERM", "SIGKILL", 0] as const) {
				expect(signalProcessGroup(pgid, signal), `${label} (${signal})`).toBe(false);
			}
		}
		expect(calls).toEqual([]);
	});

	test("signals -pgid for valid positive 32-bit process group ids", () => {
		let calls = spyKill();
		let lowValid = process.pid === 2 ? 3 : 2;
		let maxValid = process.pid === 0x7fff_ffff ? 0x7fff_fffe : 0x7fff_ffff;

		expect(signalProcessGroup(lowValid, "SIGTERM")).toBe(true);
		expect(signalProcessGroup(SAFE_PGID, "SIGKILL")).toBe(true);
		expect(signalProcessGroup(maxValid, 0)).toBe(true);
		expect(calls).toEqual([
			[-lowValid, "SIGTERM"],
			[-SAFE_PGID, "SIGKILL"],
			[-maxValid, 0],
		]);
	});

	test("returns false on ESRCH and rethrows other errors such as EPERM", () => {
		spyKill((_pid, signal) => {
			if (signal === "SIGTERM") throw errno("ESRCH");
			throw errno("EPERM");
		});
		expect(signalProcessGroup(SAFE_PGID, "SIGTERM")).toBe(false);
		expect(() => signalProcessGroup(SAFE_PGID, "SIGKILL")).toThrow("EPERM");
	});
});

const CALLER_INVALID_PGIDS: Array<[string, number]> = [
	["-42", -42],
	["-9999999", -9_999_999],
	["2.5", 2.5],
	["NaN", Number.NaN],
	["Infinity", Number.POSITIVE_INFINITY],
	["INT32_MAX + 1 (0x80000000)", 0x8000_0000],
	["MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER],
	["process.pid", process.pid],
	["numeric string", "42" as unknown as number],
];

describe("connector process-group callers", () => {
	test("stopBackend never calls process.kill or child.kill for invalid numeric pids on POSIX", async () => {
		let calls = spyKill();
		let run = mock(async (_command: string[]) => 0);

		for (let [label, pid] of CALLER_INVALID_PGIDS) {
			let kill = mock((_signal?: NodeJS.Signals) => true);
			await stopBackend({ pid, kill }, { platform: "linux", run, graceMs: 20 });
			expect(kill, `${label} must not fall through to child.kill`).not.toHaveBeenCalled();
		}
		expect(calls).toEqual([]);
		expect(run).not.toHaveBeenCalled();
	});

	test("stopBackend still uses child.kill when pid is undefined (launch without a host process)", async () => {
		let calls = spyKill();
		let kill = mock((_signal?: NodeJS.Signals) => true);
		await stopBackend(
			{ pid: undefined, kill },
			{ platform: "linux", run: async () => 0, graceMs: 20 },
		);
		expect(calls).toEqual([]);
		expect(kill.mock.calls).toEqual([["SIGTERM"]]);
	});

	test("stopBackend guards every stage even when child.pid mutates to an invalid pid between SIGTERM, probe, and SIGKILL", async () => {
		for (let mutated of [-42, -9_999_999, 2.5, Number.NaN, 0x8000_0000, process.pid]) {
			// Stage 1 -> probe 0 mutation (graceMs > 0 enters gone()).
			let probeCalls = spyKill();
			let backend: { pid?: number; kill: ReturnType<typeof mock> } = {
				pid: SAFE_PGID,
				kill: mock((_signal?: NodeJS.Signals) => true),
			};
			let stopping = stopBackend(backend, { platform: "linux", run: async () => 0, graceMs: 120 });
			// Mutate child.pid immediately after synchronous initial SIGTERM, before the first 50ms probe.
			backend.pid = mutated;
			await stopping;
			expect(probeCalls, `probe mutation to ${mutated}`).toEqual([[-SAFE_PGID, "SIGTERM"]]);
			expect(backend.kill).not.toHaveBeenCalled();

			// Stage 1 -> force SIGKILL mutation (graceMs = 0 skips the first gone() loop).
			let forceCalls = spyKill();
			let backendForce: { pid?: number; kill: ReturnType<typeof mock> } = {
				pid: SAFE_PGID,
				kill: mock((_signal?: NodeJS.Signals) => true),
			};
			// Read valid SAFE_PGID on initial SIGTERM, then return mutated pid on the SIGKILL re-read.
			let reads = 0;
			let dynamicBackend = {
				get pid() {
					return ++reads === 1 ? SAFE_PGID : mutated;
				},
				kill: backendForce.kill,
			};
			await stopBackend(dynamicBackend, { platform: "linux", run: async () => 0, graceMs: 0 });
			expect(forceCalls, `SIGKILL mutation to ${mutated}`).toEqual([[-SAFE_PGID, "SIGTERM"]]);
			expect(backendForce.kill).not.toHaveBeenCalled();
		}
	});

	test("stopBackend signals valid process groups through SIGTERM, probe, and SIGKILL and treats EPERM as alive", async () => {
		let step = 0;
		let calls = spyKill((_pid, signal) => {
			step++;
			if (signal === "SIGTERM") throw errno("EPERM");
			if (signal === 0 && step === 2) return true;
			if (signal === "SIGKILL") return true;
			throw errno("ESRCH");
		});
		let reads = 0;
		let backend = {
			get pid() {
				// First read (SIGTERM) sees SAFE_PGID; later reads see restarted SECOND_SAFE_PGID.
				return ++reads === 1 ? SAFE_PGID : SECOND_SAFE_PGID;
			},
			kill: mock((_signal?: NodeJS.Signals) => true),
		};
		await stopBackend(backend, { platform: "linux", run: async () => 0, graceMs: 70 });
		expect(calls[0]).toEqual([-SAFE_PGID, "SIGTERM"]);
		expect(calls).toContainEqual([-SECOND_SAFE_PGID, 0]);
		expect(calls).toContainEqual([-SECOND_SAFE_PGID, "SIGKILL"]);
		expect(backend.kill).not.toHaveBeenCalled();
	});

	test("linuxPlatform.signal refuses invalid pids without calling process.kill, ignores ESRCH, and rethrows EPERM", () => {
		let calls = spyKill((_pid, signal) => {
			if (signal === "SIGTERM") throw errno("ESRCH");
			if (signal === "SIGINT") throw errno("EPERM");
			return true;
		});
		for (
			let [label, pid] of [
				["undefined", undefined] as const,
				["null", null as unknown as number] as const,
				...CALLER_INVALID_PGIDS,
			]
		) {
			expect(
				() => linuxPlatform.signal("launch-1", { pid } as ChildProcess, "SIGTERM"),
				label,
			).not.toThrow();
		}
		expect(calls).toEqual([]);

		expect(() => linuxPlatform.signal("launch-1", { pid: SAFE_PGID } as ChildProcess, "SIGKILL"))
			.not.toThrow();
		expect(() => linuxPlatform.signal("launch-1", { pid: SAFE_PGID } as ChildProcess, "SIGTERM"))
			.not.toThrow();
		expect(() => linuxPlatform.signal("launch-1", { pid: SAFE_PGID } as ChildProcess, "SIGINT"))
			.toThrow("EPERM");
		expect(calls).toEqual([
			[-SAFE_PGID, "SIGKILL"],
			[-SAFE_PGID, "SIGTERM"],
			[-SAFE_PGID, "SIGINT"],
		]);
	});
});

function connectorSources(folder: string): string[] {
	return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
		let path = join(folder, entry.name);
		if (entry.isDirectory()) return connectorSources(path);
		return entry.name.endsWith(".ts") ? [path] : [];
	});
}

test("every process-group process.kill(-...) call in apps/connector/src goes through signalProcessGroup", () => {
	let directNegativeKill = new RegExp("\\bprocess\\s*\\.\\s*kill\\s*\\(\\s*-");
	let offenders = connectorSources(import.meta.dir).flatMap(path => {
		if (basename(path) === "processes.ts") return [];
		let source = readFileSync(path, "utf8");
		return directNegativeKill.test(source) ? [relative(import.meta.dir, path)] : [];
	});
	expect(offenders).toEqual([]);
});

test("no test fixture in apps/connector/src sets a fake child pid of 0 or 1", () => {
	let fakeReservedPid = new RegExp("\\bpid\\s*:\\s*[01](?![0-9.])");
	let offenders = connectorSources(import.meta.dir).flatMap(path => {
		if (!path.endsWith(".test.ts")) return [];
		let source = readFileSync(path, "utf8");
		return fakeReservedPid.test(source) ? [relative(import.meta.dir, path)] : [];
	});
	expect(offenders).toEqual([]);
});
