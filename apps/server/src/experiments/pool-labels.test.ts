import { describe, expect, it } from "bun:test";

import { limitsInForce } from "@chopin/protocol/connector";

import { madeAt, poolImage, poolLabels, poolLimits } from "./pool-labels";

describe("what a pool machine is, by its labels", () => {
	it("is its one OS and its one size on that OS's ladder", () => {
		expect(poolLabels(["os:linux", "arch:x64", "size:2"])).toEqual({
			ok: true,
			labels: { os: "linux", cores: 2 },
		});
		expect(poolLabels(["size:32", "os:windows", "tool:cuda"])).toEqual({
			ok: true,
			labels: { os: "windows", cores: 32 },
		});
	});

	it("is nothing, saying why, without one OS a pool runs or one size on its ladder", () => {
		let problem = (labels: string[] | undefined) => {
			let found = poolLabels(labels);
			return found.ok ? undefined : found.problem;
		};
		expect(problem(undefined)).toBe(
			"A pool machine says its OS once, as os:linux or os:windows; it said none.",
		);
		expect(problem(["os:linux", "os:windows", "size:8"])).toBe(
			"A pool machine says its OS once, as os:linux or os:windows; it said os:linux and os:windows.",
		);
		expect(problem(["os:mac", "size:8"])).toBe(
			"A pool runs Linux and Windows machines, not os:mac.",
		);
		expect(problem(["os:linux"])).toBe(
			"A pool machine says once the size it was made at, as size:<cores> (2, 4, 8, 16, 32 for Linux); it said none.",
		);
		expect(problem(["os:windows", "size:4", "size:8"])).toBe(
			"A pool machine says once the size it was made at, as size:<cores> (4, 8, 16, 32 for Windows); it said size:4 and size:8.",
		);
		expect(problem(["os:windows", "size:2"])).toBe(
			"size:2 isn't a size a Windows pool machine is made at: 4, 8, 16, 32.",
		);
		expect(problem(["os:linux", "size:6"])).toBe(
			"size:6 isn't a size a Linux pool machine is made at: 2, 4, 8, 16, 32.",
		);
		// Only as the scheduler matches it.
		for (let size of ["size:08", "size:8.0", "size:0x8", "size: 8", "size:8e0"]) {
			expect(problem(["os:linux", size]), size).toBe(
				`${size} isn't a size a Linux pool machine is made at: 2, 4, 8, 16, 32.`,
			);
		}
	});

	it("is made at a size only when it is that OS and that size", () => {
		expect(madeAt(["os:linux", "size:8"], "linux", 8)).toBe(true);
		expect(madeAt(["os:linux", "size:8"], "linux", 16)).toBe(false);
		expect(madeAt(["os:linux", "size:8"], "windows", 8)).toBe(false);
		expect(madeAt(["os:linux"], "linux", 8)).toBe(false);
		expect(madeAt(["os:linux", "os:windows", "size:8"], "linux", 8)).toBe(false);
	});

	it("runs a pool machine's agents under its size's limits, the same whatever host it landed on", () => {
		// 8 cores at 4 GB each, less what the machine keeps for itself.
		expect(poolLimits(["os:linux", "arch:x64", "size:8"])).toEqual({ cpus: 8, memoryMib: 28_672 });
		expect(poolLimits(["os:windows", "size:4"])).toEqual({ cpus: 4, memoryMib: 13_312 });
		// A D8 VM of 32 GB and an E8 of 64 GB, as the instance mix lands one: the same limits.
		let limits = poolLimits(["os:linux", "size:8"])!;
		let d8 = limitsInForce(limits, { processors: 8, memoryMib: 32_093 });
		let e8 = limitsInForce(limits, { processors: 8, memoryMib: 64_301 });
		expect(d8).toEqual({ cpus: 8, memoryMib: 28_672 });
		expect(e8).toEqual(d8);
		// Held to a host smaller than its size, as any saved limits are.
		expect(limitsInForce(limits, { processors: 4, memoryMib: 16_000 })).toEqual({
			cpus: 4,
			memoryMib: 15_360,
		});
		// None where its labels don't say its size.
		expect(poolLimits(["os:linux"])).toBeUndefined();
	});
});

describe("the pool image a pool machine was made from", () => {
	it("is its one image label, and none where it says none or more than one", () => {
		expect(poolImage(["os:linux", "size:8", "image:2026.1205.1345"])).toBe("2026.1205.1345");
		expect(poolImage(["os:linux", "size:8"])).toBeUndefined();
		expect(poolImage(undefined)).toBeUndefined();
		expect(poolImage(["image:2026.1205.1345", "image:2026.1206.0900"])).toBeUndefined();
	});
});
