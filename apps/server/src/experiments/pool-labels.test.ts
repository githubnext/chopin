import { describe, expect, it } from "bun:test";

import { madeAt, poolLabels } from "./pool-labels";

describe("what a pool machine is, by its labels", () => {
	it("is its one OS and its one size on that OS's ladder", () => {
		expect(poolLabels(["os:linux", "arch:x64", "size:2"])).toEqual({
			ok: true,
			labels: { os: "linux", cores: 2 },
		});
		expect(poolLabels(["size:32", "os:windows", "tool:verus"])).toEqual({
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
});
